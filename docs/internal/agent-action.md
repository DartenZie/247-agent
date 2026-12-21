# The `agent` action

One ACP session per run in a fresh workspace, under a permission policy, a tool-call
cap and a budget, ending in a `RESULT.json` that routing reads. Open it when touching
`packages/core/src/actions/agent*.ts`, `connectors/acp.ts`, `connectors/acp-types.ts`
or `connectors/mcp-bridge.ts`. The user-facing page is
[`../tasks/agent.md`](../tasks/agent.md); the agent program as a connector is in
[`connectors.md`](connectors.md); the sandbox around it in [`security.md`](security.md).

## Module map

| File | Owns |
|---|---|
| `actions/agent.ts` | the runner: workspace, session, the turn loop, limits, result, gates |
| `actions/agent-config.ts` | the action schema and `defaults.agent` (`max_tool_calls` 40, `budget`, `connector`, `work_dir`) |
| `actions/agent-policy.ts` | `decidePermission()`, the after-the-fact judgement and `policyInstructions()`, pure functions |
| `actions/agent-workspace.ts` | create, remove and sweep workspaces |
| `actions/agent-result.ts` | the result contract text and reading/validating `RESULT.json` (zod's `fromJSONSchema` for `output_schema`) |
| `actions/agent-session-config.ts` | `model` and `effort` as ACP config options |
| `actions/agent-transcript.ts` | the transcript writer |
| `connectors/acp.ts` | the ACP client, the only file importing `@agentclientprotocol/sdk` |
| `connectors/acp-types.ts` | the runner-facing session types and normalised updates |
| `connectors/acp-meta.ts` | `session.without`: the `_meta` merge and the conflict check |
| `connectors/mcp-bridge.ts` | connector ops as agent tools |
| `connectors/supervisor.ts` | supervises the agent program, opens sessions (`AgentClients`), opens a bridge per session |
| `connectors/launchers/acp.ts` | spawns the agent program, in bwrap when the manifest says so |

## The session

The supervisor spawns the agent program once, like any connector, and calls
`initialize` (protocol version 1, a 30 s deadline; the core declares no fs or terminal
client capabilities, so file edits and commands are the agent's own and arrive as
tool calls). Per run the runner:

1. `ctx.llm.checkBudget({maxUsd})` once per attempt, before anything is created, and
   again before the nudge turn.
2. Creates the workspace (below) and opens a session with the workspace as `cwd`,
   plus the tool bridge when `mcp_servers` is set, and the `_meta` of the tool kinds
   the task does not grant (below).
3. Applies `model` then `effort` (below).
4. Sends one `session/prompt`: `system_file` text, the rendered `prompt`, the
   previous attempt's failure when `run.attempt > 1`, the policy statement
   (`policyInstructions`) and the result contract, joined by blank lines in that order.
5. Consumes `session/update` notifications as normalised updates (`acp-types.ts`:
   `text`, `thought`, `tool_call`, `tool_call_update`, `usage`, `other`) and answers
   `session/request_permission` from the policy.
6. Reads `RESULT.json`, runs the gates, keeps or removes the workspace.

`session/cancel` is the hard stop. After it the runner waits 15 s for the agent's turn
to end. A turn still running then may still be calling the model, so the runner restarts
the connector (`AgentClients.restart`): sessions of other runs on the same agent fail
with it. The turn fails with the error of the cancel's reason, which ends in "the agent
did not stop within 15000ms of cancel, so it was restarted".
Once `ctx.signal` aborts (timeout, daemon stop), pending permission requests are
answered `cancelled`. A request or turn that fails because the connection to the agent
program closed (it exited, or was stopped) throws `AgentGoneError` (`connectors/acp.ts`),
which keeps the message of the error it wraps and carries `processLost`: during a stop the
executor gives the attempt back instead of failing it, as for a killed `post` gate
([`architecture.md`](architecture.md)). An error the agent answers `session/new`,
`session/set_config_option` or `session/prompt` with has every secret its manifest names
and every value of its environment replaced, from the list built at its spawn
(`goneOr`, [`connectors.md`](connectors.md)), before it becomes the turn's error and
`run.error` (#375). The agent runs the model with its own key from the manifest's
`env`; the core never talks to a provider for an `agent` action.

## Tools the task does not grant

The runner passes the task's `tools` to `AgentClients.open` as `granted`; the supervisor
takes the current manifest's `session.without` and `withoutMeta` (`acp-meta.ts`) merges
the entry of every kind not granted, in `TOOL_KINDS` order: objects key by key, arrays
concatenated without the items already there (compared as JSON), an equal scalar kept,
anything else a conflict, which `oa validate` refuses up front (`withoutConflict` merges
all entries at once, so no subset can conflict). The result is the `_meta` of
`session/new`; no applicable entry sends no `_meta`. `agent.session_opened` logs the
kinds taken away as `without` (`null` when none), kinds only, so the line stays bounded.
The core names no agent program: what a key does is the program's. claude-agent-acp
(checked in 0.80.0 and 0.118.1, `acp-agent.js` / `v1/acp-agent.js`) spreads
`_meta.claudeCode.options` into the Claude Agent SDK options and concatenates its
`disallowedTools` with its own, and the SDK removes those tools from the model's context;
its `execute` tools are `Bash` (and `PowerShell` on Windows), with `Monitor` running a
command in the background (reported as `other`), its `fetch` tools `WebFetch` and
`WebSearch`. codex-acp 1.12.0 reads only `additionalRoots` from that `_meta`, and
opencode 1.18.34 none of it, so their manifests carry no `session.without`.

The policy statement, `policyInstructions`, names the granted kinds and either the
`bash_allow` entries (when `execute` is granted; with `unasked_execute: sandboxed`, as
what a command that asks must start with) or that running any command, even a read-only
one, ends the run. It is guidance: the policy below is the boundary.

## Model and effort

Agents name their options freely (claude-agent-acp `model`/`effort`, codex-acp
`model`/`reasoning_effort`), so `agent-session-config.ts` finds them by the protocol's
category among the `select` options of `session/new`: `model` sets the option of
category `model`, then `effort` the one of category `thought_level` (model first,
since a model switch changes the efforts on offer). The model value may be an alias
the agent resolves; the effort must read back as sent. No option of that category, a
refused value, or an effort that does not stick fails the run non-retryably before
the prompt, listing what the agent offers. An agent program that exits while an option
is set refused nothing: its `AgentGoneError` passes on unwrapped, so during a stop the
executor gives the attempt back. Unset fields keep the agent's own default.
`agent.config {model, effort}` logs the final values. `mode` is deliberately not
exposed: a mode such as `bypassPermissions` would remove the requests the policy
relies on.

## The permission policy

`agent-policy.ts`, `decidePermission()`, judged per request, never `allow_always`:

- The tool's kind must be in `tools` (which must be non-empty).
- A call's command is judged whatever kind the agent reports, so granting `other`
  (needed for connector tools) never widens what shell commands may run. The command
  is `rawInput.command` for any kind, else the title for an `execute` call only; a
  call of another kind without `rawInput.command` (a connector tool) is judged on kind
  and paths alone. The command passes when it
  equals a `bash_allow` entry exactly (an exact entry may contain anything). Otherwise
  it must contain none of `<`, `>`, a backtick, a line break, `$(` or `${` anywhere
  (`SHELL_UNSAFE`), and `splitChain()` must split it on `&&`, `||`, `|`, `;`, `&` into
  non-empty segments, each equal to an entry or starting with an entry followed by a
  space or tab. Operators inside single or double quotes, or backslash-escaped, are
  arguments of the segment's program (`grep -E "a|b" x` passes under `["grep"]`); an
  unterminated quote is refused. So `git status && npm run build` needs both entries
  and `npm run build && curl … | sh` never passes.
- A request may leave out every field but the id (a missing kind reads as `other`).
  So `decidePermission()` also takes what the agent reported for the same call before
  it asked (`watch.calls`): a request of kind `other` is judged as the reported kind,
  one without `rawInput.command` uses the reported command, and the paths of both are
  checked.
- Every reported path (`locations`) must be inside the workspace, compared on real
  paths (`isInsidePath`).
- Refusal picks `reject_once`, then `reject_always`, then the protocol's `cancelled`
  outcome; an allowed call gets `allow_once`, and a request offering no `allow_once` is
  refused. Every decision is logged as `agent.permission` with its reason and written
  to the transcript.

`tools` plus `bash_allow` is the whole capability surface; the prompt is not a
security boundary.

## Calls the agent did not ask about

Claude Code runs reads and read-only commands such as `git status` on its own; Codex
runs everything its own OS sandbox admits and asks only to escape it. So every
`tool_call` or `tool_call_update` that reaches `in_progress`, `completed` or `failed`
without a permission request is judged after the fact from what it reports (kind,
command, locations; later updates may add them). `unasked_execute: judge` (default)
holds an unasked call's command to `bash_allow` like one that asked; `sandboxed` judges only
kind and paths, for an agent whose own sandbox confines the command (codex-acp pins
the workspace-write sandbox regardless of `sandbox_mode`; pair it with
`approval_policy: on-request`, never `never` or `danger-full-access`). A violation
logs `agent.policy_violation`, cancels the session, and fails the run with
`NonRetryableError`, so a result produced outside the policy never routes, however
harmless the call (an `ls` in a task without `execute`, #345). What the agent did not
report cannot be judged, and the tool already ran: the check catches a step outside the
policy, prevention is the program's: `session.without` takes away the tools of the kinds
the task does not grant (above), and the sandbox confines the rest.

## Connector ops as tools: the bridge

`mcp_servers` entries name a `stdio` connector (every op its manifest allows, except the
ops the connector lists with `_meta["oa/explicit_grant"]: true`, `EXPLICIT_GRANT_META_KEY`,
which only a grant naming them gets; `oa validate` warns about such a grant for the
bundled connectors' marked ops, `EXPLICIT_GRANT_OPS`) or `{connector, ops}`; a connector listed twice is refused, and `oa validate` checks each
op is in the manifest. At session open the supervisor first waits for the agent and
every granted connector that is still starting, as when a run resumes at a daemon start
(up to `CONNECTOR_UP_MS`, 30 s, or the run's abort; [`connectors.md`](connectors.md)),
then checks the agent (not up → `ConnectorDownError`) and each grant with `opsClient`:
unknown or non-`stdio` → `NonRetryableError`, not up → `ConnectorDownError`. Then `mcp-bridge.ts` listens on `<work_dir>/.mcp/<6 random bytes
hex>.sock` (directory 0700, socket 0600, inside `work_dir` so a sandboxed agent sees it;
a path over `MAX_SOCKET_PATH`, 107 bytes on Linux and 103 on macOS, is refused) and `session/new` offers one stdio MCP server per
grant, named after the connector, whose command is the daemon's own Node running an
inline proxy with exactly `OA_MCP_SOCKET`, `OA_MCP_TOKEN` (24 random bytes) and
`OA_MCP_SERVER` in its environment. The proxy pipes stdio to the socket after a
one-line hello (10 s, 4 KiB); a wrong token or server name is `agent.mcp_refused` and
the connection is destroyed. The bridge lists only the granted tools (filtered again
by the manifest's `ops`, with the connector's own schemas), forwards each call through
`supervisor.callTool` (so the op metrics count it), returns a call outside the grant
or a connector failure as an `isError` tool result the agent can react to (a failure's
text with the connector's values replaced, and so the text of a connector's own
`isError` result, since the agent can quote it into the transcript, which masks only the
run's secrets; a result that is not an error passes unchanged,
[`connectors.md`](connectors.md)), logs every
call as `agent.mcp_call {connector, op, ok, duration_ms}`, aborts calls with the run
and removes the socket when the session closes. The agent reports these as ordinary
tool calls (claude-agent-acp: kind `other`, titled `mcp__<connector>__<op>`; codex-acp:
`execute`), so they count toward `max_tool_calls` and must pass `tools` by kind. The
agent never holds the connector's secrets, only a per-run socket and token.

## Limits and money

- `max_tool_calls` (action, else `defaults.agent.max_tool_calls`, 40): counted once per
  tool-call id across both turns, from the first `tool_call`, `tool_call_update` or
  permission request that names it, so an agent that skips the announcement is still
  counted; past it, `cancel('tool_calls')` and `NonRetryableError`. A permission request
  that arrives past the cap, during any cancel or between turns is answered `cancelled`
  without a policy check. An unannounced `tool_call_update` that reports a kind is
  judged like an announced call.
- The cost cap is the smaller of `task.budget.max_usd` and the action's
  (`action.budget.max_usd ?? defaults.agent.budget.max_usd`), either may be absent: the
  action's replaces the default, the task's does not ([run
  budgets](model-actions.md#run-budgets)).
  During the turn every `usage_update.cost` asks `ctx.llm.overBudget({maxUsd,
  pendingUsd})`, `pendingUsd` being the cumulative cost less what earlier turns
  ledgered. It breaks the daily cap once today's spend plus `pendingUsd` reaches it
  (whether or not `maxUsd` is set) and the run cap once the run's spend, earlier
  attempts included, plus `pendingUsd` passes it; either is `cancel('budget')` and a
  `BudgetExceededError` of that scope. The turn's `record` then gets no `maxUsd`, so its overrun check does not
  replace that error. An agent that reports tokens but no cost is priced only by `record`
  after the turn, so `checkBudget` before the nudge is its only stop between turns.
- After every turn `ctx.llm.record({provider: <connector name>, model, maxUsd,
  usage})` writes one ledger row: `model` = `action.model`, else the name the agent
  reported, else the connector; the increase of the cumulative cost since the last turn
  is `reportedUsd` (`priced_by: provider`), else tokens at the table price of `model`
  (`priced_by: table`), else `unpriced` and the run fails. `normaliseUsage` in
  `acp.ts` keeps the turn's input, output, cache-read and cache-write tokens and adds
  `thoughtTokens` to output, as ACP lists the classes apart. Two totals say the agent
  nested them: `totalTokens` equal to the four classes means thought is inside output,
  and equal to input plus output means cache is inside input too (OpenAI's
  convention), so the cache moves out of `input`. A `usage_update.cost` is `costUsd`
  only in `USD`. Another currency gives no cost: neither the mid-turn check nor
  `reportedUsd` sees it, and the runner logs `agent.cost_currency` once per turn. A
  turn that then ends without a stop writes a row with no tokens (`table` at $0, or
  `unpriced`, whose `UnpricedModelError` is only logged as `agent.record_failed`), and
  the turn's error becomes a `NonRetryableError`: the spend is unknown, so a retry could
  not be budgeted. That holds during a stop too: the `AgentGoneError` it wraps does not
  make the executor give the attempt back (`processLost` stops at a non-retryable error,
  [`architecture.md`](architecture.md)). A task `timeout` is the exception: the executor retries every attempt
  it aborted, so that retry starts without the spend. Consequence: without
  `action.model`, an agent that reports tokens but no cost fails `UnpricedModelError`
  unless `pricing:` names what it reports. A turn reporting neither usage nor cost
  fails non-retryably, the row already written. A turn that ends without a stop (the
  agent process dies, or the turn ignores a cancel) still writes its row, with the cost
  reported so far and no tokens, before the run fails. If the agent reported no cost in
  any currency before such an end, there is nothing to record and no row is written.
- Wall clock: the task `timeout` aborts `ctx.signal`, which cancels the session.
- Stop reasons: `refusal` and `cancelled` fail non-retryably; `max_tokens` and
  `max_turn_requests` are not special, the run proceeds to read `RESULT.json`.

## The result contract

`agent-result.ts` appends to every prompt: leave `result.path` (default
`RESULT.json`, relative, no `..`) in the workspace, a JSON object with at least
`status: "done" | "blocked"` and `summary`, plus the task's `output_schema` (inline, or a
file read relative to `agent.yaml` and kept under it, `actions/output-schema.ts`) as JSON; and "do not publish, push or
deploy anything". After turn 1 the runner reads it. Only a **missing** file
(`ENOENT`/`ENOTDIR`, including a missing parent directory) gets one nudge turn in the
same session ("You have not written RESULT.json. Write it now and do nothing else."
plus the contract); a file that exists but is not JSON, lacks `status` or `summary`, or
fails the schema fails the attempt at once. The JSON parse error gives only the line
and column, never the text (`parseJsonText`, [`security.md`](security.md#secrets)). A
path that is not a regular file with one link, or whose real directory is not inside
the real workspace, also fails the attempt. The reader
opens it with `O_NOFOLLOW | O_NONBLOCK`, checks `fstat`, then resolves the directory
again and requires the same `dev`/`ino` there, so a planted symlink, hard link, FIFO or
a directory swapped during the open is refused before any content is read. A file
above `MAX_RESULT_BYTES` (1 MiB) fails the attempt too; the reader stops one byte past
the limit. Still missing or invalid after the nudge fails the attempt. Both failures
are plain `Error`, so `retry` repeats the run in a fresh workspace with the error in
the prompt.

`done`: the `post` gates run in order, each a `cmd` argv (as in a `shell` action) in the workspace with the
scope gaining `result`, skipped when its `when` is falsy (`agent.post_gate`); a
non-zero exit is rethrown as `post[i] (<cmd>) failed: exit code N: <stderr tail>`,
retryable. Before the first gate, `WorkspaceHandle.assertIntact()` fails the run
non-retryably when a `git-worktree` workspace's `.git` is no longer the pointer file
the worktree was created with (the agent replaced it with a repository of its own).
Every gate's `env` starts from `gitNoProgramsEnv()`, `GIT_CONFIG_*` entries that set
`core.hooksPath=/dev/null` and `core.fsmonitor=false`, so git in a gate runs no hook or
program from the base repository's config or the workspace. The gate's own
`post[i].env` is merged over these entries and a key there wins, so a gate that sets
`GIT_CONFIG_*` itself replaces them. `blocked`: the gates are skipped and the run
**succeeds** with the document as its result, so `emit … when: "result.status == 'blocked'"` routes it. The run result
is the `RESULT.json` document in both cases.

## Retries

On `run.attempt > 1` with a non-empty `run.error`, the prompt gains, between the task's
prompt and the contract: "This is attempt N. The previous attempt failed with this
error:" plus the first 2000 characters, "Its changes were discarded: you are starting
again from a fresh working directory. Avoid what caused that failure." The executor
hands each attempt the previous one's error as `run.error`, read back from the store
after a restart. The workspace of the failed attempt is removed first.

## The workspace

`agent-workspace.ts`: `<defaults.agent.work_dir>/<run_id>` (`work_dir` defaults to
`work/` next to the database; the runner uses its real path for policy comparisons),
exposed as `${run.workspace}`. `git-worktree` runs `git -C <repo> worktree add -B
agent/<run_id> <path> <branch>` (`branch` default `main`); `temp` is an empty directory.
A leftover from an earlier attempt is removed first. The workspace is kept only after
the result was read and the gates passed (`blocked` included), for the gates, a later
publishing task and inspection; otherwise `worktree remove --force`, `rmSync`,
`worktree prune` and `branch -D agent/<run_id>` (`agent.workspace_removed`); the prune
frees the branch when `remove` refused a directory that was no longer a worktree.
Retention sweeps kept workspaces `retention.workspaces` after the run finished, except a
worktree with a commit not pushed yet ([`store.md`](store.md)), with `removeWorkspaceDir`,
which trusts the `.git` pointer only to find a git directory to tidy (and
`unpushedCommits` to count commits in). Every git the module runs carries
`-c core.hooksPath=/dev/null -c core.fsmonitor=false`: the agent can write the
workspace's `.git`, point it at a git directory of its own, or (with `execute`) change
the base repository's config, and none of that may choose a program the daemon runs.

## The transcript

`agent-transcript.ts` writes rows `(run_id, ts, turn, kind, text, data)` to the
`transcripts` table through `ctx.transcripts` (nothing is written without a store
sink): the `prompt` (turn 1; the nudge is turn 2), `text` and `thought` chunks
coalesced per contiguous run of the same kind (flushed when the kind changes or any
structured row is written, not by message id), each `tool_call` and
`tool_call_update` (id, title, kind, status, command, locations; tool output is not
stored), every `permission` decision with `allowed`, `option_id` and the reason, each
`usage` report, the `stop`, a `cancel` by the core (`budget`, `tool_calls`, `policy`,
abort) and the `result`. A permission row can precede the `tool_call` it answers.
Before a row is written, every secret value resolved for the run that is 4 characters
or longer (`REDACT_MIN`) is replaced by `[secret:<name>]`, longest first; a text past
64 000 characters (`TRANSCRIPT_TEXT_MAX`) is split across rows. A throwing sink logs
`agent.transcript_failed` once and later rows of that run are dropped; the run
continues. `GET /v1/runs/{id}/transcript` and `oa runs logs <id>` read it back; the
rows go with the run when retention deletes it.

## Tests

`actions/agent*.test.ts` and `integration.agent.test.ts` run against
`packages/core/test/fixtures/fake-acp.ts`, a real ACP agent process scripted by
markers in the prompt, never a model; `integration.agent-without.test.ts` runs the
#345 scenario on it (the fake honours `_meta.claudeCode.options.disallowedTools` as
claude-agent-acp does); `test/smoke/acp/` runs the same action against real agents
([`testing.md`](testing.md)).

## Invariants a change must keep

- Every permission request is judged against `tools`, `bash_allow` and the workspace,
  per call; `allow_always` is never granted; `mode` is never exposed.
- Every reported tool call is judged after the fact; a violation cancels and fails
  non-retryably, whatever `session.without` took away.
- `session.without` and the policy statement only take away or describe; neither grants
  anything the policy would refuse.
- Every turn is ledgered through `ctx.llm.record`; a turn with nothing to price fails.
- The agent gets a workspace, a bridge socket and a token, never the daemon's socket,
  a connector's secrets or a deploy credential.
- `blocked` succeeds, `done` runs the gates, and nothing leaves the workspace unless a
  separate task takes it.
- No git the daemon runs for a workspace, its own or a gate's, runs a hook or a program
  named in git config; a gate never starts in a worktree whose `.git` the agent replaced.
