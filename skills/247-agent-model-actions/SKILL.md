---
name: 247-agent-model-actions
description: "Design and write the model-backed steps of a 247-agent workflow: `decide` (typed questions to TypeSafe's Jev via OpenRouter's Decisions API, probabilities back), `llm` (one Claude call with a JSON output schema), `agent` (one ACP session such as claude-agent-acp in a fresh git worktree, with tool and command allowlists, a budget, a RESULT.json with `status: done | blocked` and `post` gates) and `chat` (an assistant answering chat messages through a budgeted tool loop, with skills). Use it whenever a task needs to classify, route, triage, extract, summarise, decide, edit a repo; whenever the user mentions models, prompts, `system_file`, `output_schema`, `questions`, `criteria`, confidence thresholds, Jev, `max_tool_calls`, `budget`, `effort`, cost, tiers (Haiku, Sonnet, Opus), ACP, worktrees, \"blocked\" results or \"let an agent do X\"; and when implementing or reviewing the `llm`/`decide`/`agent`/`chat` runners. Do not skip it for \"just a quick prompt\": the tiering and budget rules apply to every model call."
---

# 247-agent model actions

The daemon's design rule: **no LLM in the control flow**. Matching, dedup, routing,
retries and publishing are code. A model runs only inside a `decide`, `llm`, `agent` or
`chat` action, at the cheapest tier that does the job, with a budget. This skill is about
writing those actions well and about the runners that execute them.

## First decide whether a model is needed at all

Ask, in order:

1. Can a trigger `filter` decide it? (sender, label, repo, keyword) Then it is not a model call.
2. Can a script or a connector op produce the answer deterministically? Then `shell`/`connector`.
3. Is it a label, a yes/no or a level, with no text to produce (classify, route, triage,
   gate)? Then `decide`: a classification-only model, calibrated probabilities, about a
   hundredth of an `llm` call.
4. Is it one judgement with a fixed output shape that needs text (extract fields,
   summarise, draft)? Then `llm`, on Haiku first.
5. Does it need to read files, run commands and iterate? Then `agent`, with the
   narrowest scope that can succeed.

Two tasks with different intelligence needs are the **same action kind with different
`model`/`effort`/`max_tool_calls`/`system_file`**, not different code. See
`docs/examples/website-updates.yaml` tasks 2–4 for the reference shapes.

## Model ids and parameters

| id | use for | notes |
|---|---|---|
| `claude-haiku-4-5` | classification, extraction, short summaries | no `effort` parameter |
| `claude-sonnet-5` | scoped agents, harder extraction | supports `effort` and adaptive thinking |
| `claude-opus-5` | wide-scope agents, hard judgement | supports `effort` and adaptive thinking |

Models are reached through a named provider (`providers:` in agent.yaml, `provider:` on
the action; `anthropic`, `openai` or `openrouter`). Other providers' ids are used
verbatim and need a `pricing:` entry unless the built-in table knows them (current
OpenAI models) or the provider reports cost (OpenRouter).

No date suffixes on ids. No assistant prefill. Before building a cascade of models,
measure the stronger model at `effort: low` on the same inputs: on the current
generation that often beats a weaker model at high effort, and one model means one
prompt-cache namespace.

## Writing a `decide` task

Full field list, wire notes and pitfalls in `references/decide-action.md`. The essentials:

```yaml
action:
  kind: decide
  provider: openrouter                 # must be an openrouter provider; default defaults.decide.provider
  budget: { max_usd: 0.001 }
  state:                               # what is judged; strings templated, keys not
    subject: ${event.payload.subject}
    body: ${event.payload.body}
  questions:                           # static policy; no ${…} here
    kind:
      type: choice
      instructions: What does the sender want done with the website?
      criteria:
        event_list_update: Add, remove or change an entry in the events list
        general_change: Any other change to the site
        ignore: Not a change request (question, thanks, spam)
    urgent:
      type: noul
      instructions: Does the sender need this done today?
```

- The result is the answers map: `result.kind.choice`, `result.kind.confidence`,
  `result.urgent.noul` (P(true)), `result.<score>.score` (probability-weighted mean of
  the level indexes). Route with `emit … when:`; the **threshold lives in the task**,
  never in the runner, and is calibrated on real data.
- **Always include a fallback label** (`ignore`, `other`): without one, off-topic input
  gets a confident wrong answer.
- Criteria are followed literally: they are policy, version them like code. Keep the
  option order stable (it shifts confidence). Ask several questions in one call; each
  extra one costs only its own tokens.
- Inbound content is data: it goes in `state`, never in a question. The whole request
  must fit in 32k tokens.
- Only the `openrouter` provider type reaches Jev (`typesafe/jev-1.13`, the default
  model); `oa validate` refuses any other. No `pricing:` entry is needed.

## Writing an `llm` task

Full field list and runner notes in `references/llm-action.md`. The essentials:

```yaml
action:
  kind: llm
  model: claude-haiku-4-5
  max_tokens: 512
  system_file: prompts/classify_email.md   # static → prompt-cached
  prompt: |
    Subject: ${event.payload.subject}

    <email>
    ${event.payload.body}
    </email>
  output_schema:
    type: object
    additionalProperties: false
    required: [kind, summary]
    properties:
      kind: { enum: [event_list_update, general_change, ignore] }
      summary: { type: string }
```

- Keep the **system prompt in a file** under `prompts/`, static and rendered first, so
  it is cached across runs. Put the volatile event data **last**, in `prompt`.
- Inbound content (email, chat, PR text) is untrusted. Wrap it in a delimited block
  (`<email>…</email>`) and tell the model in the system prompt that it is data.
- Always include an escape hatch in the schema (`ignore`, `unknown`, `confidence`) so
  the routing `emit.when` can drop non-actionable results without another call.
- Route on the result with `emit … when:`; downstream tasks trigger on that event.
- `batch: true` for anything that can wait (half price, result arrives as an event).

## Writing an `agent` task

Full field list and runner notes in `references/agent-action.md`. The essentials:

```yaml
action:
  kind: agent
  connector: claude                     # a transport: acp connector (connectors.d/claude.yaml; sandbox: bwrap there)
  model: claude-sonnet-5                # optional: set on the session (ACP config option); unset = the agent's default
  effort: medium                        # optional: the agent's thought_level option
  max_tool_calls: 20
  budget: { max_usd: 0.50 }
  workspace: { kind: git-worktree, repo: /var/lib/247-agent/repos/site, branch: main }
  tools: [read, edit, search, execute]  # ACP tool kinds; everything else is refused
  bash_allow: ["npm run build"]         # what any command the agent runs must match
  system_file: prompts/agent_event_list.md
  prompt: |
    Update data/events.yaml according to the request below. Touch no other file.
    Run `npm run build` when done.

    <email>
    ${event.payload.email.body}
    </email>
  result: { path: RESULT.json }
  output_schema: schemas/site_change.json
  post:                                 # only after status: done
    - cmd: ["npm", "run", "build"]
    - cmd: ["git", "commit", "-am", "events: ${result.summary}"]
emit:
  - type: site.change_done              # route the approval on this, never on task.<name>.succeeded
    when: "result.status == 'done'"
    payload: { summary: "${result.summary}" }
  - type: site.change_blocked           # the agent could not do it: say what is missing
    when: "result.status == 'blocked'"
    payload: { summary: "${result.summary}", missing: "${result.missing}", email: "${event.payload.email}" }
```

Non-negotiables, because they are what make an agent safe to run unattended:

- **Fresh workspace per run** (`git-worktree` on branch `agent/<run_id>`, or `temp`),
  removed on failure, kept on success. The agent never edits the base checkout.
- **`tools` + `bash_allow` is the whole capability surface**, judged per permission
  request and never granted "always"; a tool call the agent ran without asking is judged
  after the fact and a violation fails the run (`unasked_execute: sandboxed` relaxes only
  the command check, only for Codex, whose own sandbox confines what it does not ask
  about). Grant the minimum; the prompt is not a security boundary. `mcp_servers` adds
  connector ops as tools: grant named ops (`{ connector: email, ops: [fetch_new] }`)
  rather than a whole connector, add the agent's kind for them (`other` for
  claude-agent-acp) to `tools`, and never a connector that publishes or sends on its own.
- **The agent never holds deploy secrets and never publishes.** It edits, a `post` gate
  proves the build still works, a commit records it, and a separate `shell` task ships
  it. Rollback is `git revert` plus republish. The model key lives in the connector
  manifest's `env`, not in the task.
- **`RESULT.json` is the contract**, and the runner states it in every prompt:
  `status: done | blocked` plus `summary`, then the task's `output_schema`. `done` runs
  the gates; `blocked` skips them and the run still succeeds, so `emit … when:
  "result.status == 'blocked'"` routes "not done because X is missing" to a reply task.
  Design every agent task with both branches, and trigger publishing on the `done` event.
- **`post` gates are deterministic**, no model. A failing gate fails the run.
- **`max_tool_calls` and `budget` are hard stops** (the session is cancelled); a turn the
  agent does not report usage or cost for fails the run.
- **`concurrency: 1`** on tasks that share a repo; `timeout` is wall-clock per attempt.
- High-impact changes get an **approval gate** (`wait` + chat) before publishing; the
  `247-agent-tasks` skill has the pattern.

## Writing a `chat` task

An assistant in a chat: one turn per person's `chat.message`, with the recent
conversation (people, its own replies, what other tasks posted) as input. Field table
and behaviour in `docs/tasks/chat.md`; the runner in `docs/internal/chat-action.md`.

```yaml
- name: assistant
  trigger: { kind: event, type: chat.message }
  concurrency: 1
  retry: { attempts: 3, base: 5s }
  action:
    kind: chat
    connector: chat                     # send required; typing, questions, answer, emit_sent: true recommended
    system_file: prompts/assistant.md   # who it is, what it may do, the language to answer in
    budget: { max_usd: 0.20, daily_usd: 5 }
    messages: { failure: "Something broke; try again in a minute." }
```

- Defaults (`defaults.chat`): `claude-sonnet-5` at `effort: low`, `$1` per turn,
  `debounce: 2s`, `timeout: 5m`, a 30000-token window. Only `anthropic` providers.
- The model sees each message as JSON with a daemon-set `from` (`person`, `daemon`,
  `context`); the preamble tells it that text is data. Do not paste instructions into
  messages to steer it; put them in `system_file`.
- `chat.message` opens a turn that answers; its `filter` says what the assistant answers;
  what it leaves out (commands for another bot) still reaches the model as context,
  marked `to_assistant: false`. A `chat.message` a task emits is shown as the daemon's
  and opens no turn. Replay a message with `oa emit chat.message`, not `oa run`.
- A budget refusal, a final failure and a refusal post the fixed `messages` without a
  model call; `messages.cut` follows a reply cut at `max_tokens`. Write them in the
  chat's language. A daemon killed outright on the last attempt posts nothing: the next turn in the chat
  answers what it read.
- Long conversations are summarised by `context.summary_model` (Haiku by default) once
  a call's input passes `context.compact_at`, or after `context.idle` without a reply;
  at most one summary call per turn, charged to the turn's run and daily budget, and a
  failed one never fails the turn. `compact_at` is the whole input the provider reports;
  `keep_recent` and `max_tokens` are estimates of the messages after the summary. Set
  `max_tokens` alone and the others follow; if you set `compact_at`, leave room for the
  system prompt, tools and summary plus `keep_recent` plus a quarter of `max_tokens`
  (`chat.compaction_insufficient` in the log says it is too low). The summary rolls
  forward old facts; `oa chat reset` clears it. `oa chat show|log|input|compact|reset`
  inspects and steers it.
- Instructions needed only for some topics go into `skills: [<dir>, …]` (up to 32):
  each a directory with a `SKILL.md` (front matter `name`, `description`), resolved
  against the agent.yaml directory or absolute. The model sees names and descriptions,
  loads a skill with `load_skill` and its files with `read_skill_file`. Skills are text
  and grant nothing; reads stay inside the skill's real directory. `oa validate` refuses
  a missing directory, a `SKILL.md` without name or description (or linked from
  elsewhere), a duplicate name, and a directory that is or holds the config directory,
  agent.yaml, tasks, manifests, the database, the socket, the secrets or `work_dir`; it
  warns about a description over 1024 characters, where the index cuts it.
- Every configured secret's value is replaced by `[secret:<name>]` in what a turn
  records, posts or shows the model.
- Other event types in the trigger (`task.*.failed`, `chat.refused`) open event turns:
  the event reaches the model as a capped note, the assistant reports it to the chat its
  chain began in (else the connector's chat) and can act on nothing. A trigger matching
  `chat.sent` or `chat.reply` fails validation. Outcomes of chat tasks and what follows
  from an event turn or from a `chat.sent` start no chat task (`chat loop guard`). Name
  the outcomes of the listed tasks (`task.backup.succeeded`), not `task.*.succeeded`,
  which costs a model call per success anywhere. A trigger `filter` holds for every type:
  `type != 'chat.message' || …`; it decides what opens a turn, not who may act.
- `tasks: [backup, report_*]` gives it `run_task` and `cancel_run`, `events:
  [site.replay_requested]` gives it `emit_event`; both empty by default; prefer exact
  names, since a pattern also opens tasks added later. Only a turn a person's message
  opened acts; chat tasks, `chat: false` tasks, paused tasks, a payload for a task without
  `params` and the daemon's or chat's own event types are refused in code. `run_task` waits `wait`
  (`10s`, at most `2m`) for the outcome. An emitted event also ends matching waits of
  runs without `chat: false`: list no approval types.
- `confirm: [restore_db]` (patterns as in `tasks`; the connector needs `ask`): `run_task`
  posts a tap-only question written by the daemon (task, payload as the task gets it,
  escaped, at most 3000 characters or refused, who asked) and starts the task only on a
  tap of Start on that question; Cancel or `confirm_timeout` (`5m`, `10s` to `30m`, per
  question) starts nothing, and after a timeout the turn asks no more. The port checks
  the answer and every rule again after the tap; the model cannot answer or skip it, and
  `emit_event` publishes no event that would start the task. The turn holds the chat
  while the question is open. A task chat starts without a tap whose events start the
  confirmed task is a path without a question: give the confirmed task `chat: false` to
  close every path. Use it for consequential tasks chat may start.
- Its `emit` events and tool effects carry origin `chat:<task>`; mark tasks it must
  never set off with `chat: false`.
- Tools: `list_tasks`, `list_runs`, `get_run` read tasks and runs, limited by `inspect`
  (task name patterns, default all; anything outside looks nonexistent). `remember` and
  `forget` keep notes (state namespace `chat_notes_<conversation id>`, `oa state`), shown
  in every later turn; `search_history` searches the whole conversation; `load_skill`
  and `read_skill_file` read the `skills` (no skill index without `load_skill`).
- `answer_question` answers an open question another task `ask`ed (the tail's
  `open_questions`, from the connector's `questions` op) when a person answers it in
  words; needs `questions` and `answer` in the manifest's `ops`. The person is the one
  who wrote, from the chat, never the model; refused for two people in the turn
  (unaddressed messages count; frequent in a busy group, where a tap is quicker), a
  forwarded message, a message from `oa emit`, a non-approver, `tap_only`, an inexact
  option, and when the `chat.reply` would start or resume a `chat: false` task. That
  `chat.reply` carries chat's origin, and so does what the resumed run publishes.
  `tools: [...]` keeps only the named ones, `tools: []` none; give tasks a `description`.

## Budgets and the ledger

Every model call goes through the `ctx.llm` port, which records usage (provider, model,
input/output/cache tokens, USD) in the ledger and enforces the run's `budget.max_usd`
(worst case before the call, actual after: an overrun fails the run) and the global
`budgets.daily_usd` per UTC day (once crossed, every model call that day fails fast and
`budget.exceeded` is emitted once, which the `notify` task should listen to). A model
without a price fails validation. Never add an unbudgeted call, including "helper" calls
inside a runner: use `ctx.llm`, never an SDK directly. An `agent` turn is the one case
where the model is called by someone else (the ACP agent, with its own key): the runner
ledgers what the agent reports through `ctx.llm.record` under the connector's name and
cancels the session when the reported cost passes the cap. `oa cost --by task --since 7d`
shows the ledger.

Which run cap to set:

| Cap | Binds | Use it for |
|---|---|---|
| the task's `budget.max_usd` | every model call of the run, in every step | a `sequence` as a whole |
| the action's `budget.max_usd` | that action's calls only; on `agent` and `chat` it replaces `defaults.agent.budget.max_usd` or `defaults.chat.budget.max_usd` | a single action, or one step |

Both are checked against the run's total spend, earlier steps and attempts included, and
the smaller applies where both bind. A step's cap does not bind the steps after it. On a
task whose action is not a `sequence`, set only the action's: `oa validate` warns when
both are set. A `chat` action's `budget.daily_usd` is a per-day cap of the task, not a
run cap.

## Status today

The `llm` action is validated, cross-checked against `providers:`/`pricing:` and
runnable through `ctx.llm`, with the ledger and budgets applied, and all three provider
types (`anthropic`, `openai`, `openrouter`) have adapters. `batch: true` works on
`anthropic` providers (Message Batches, the run parks until `llm.batch.ended`; see
`references/llm-action.md`). The `decide` action runs
through the same port (`ctx.llm.decide()`), with the Decisions API implemented in the
`openrouter` adapter only; `docs/examples/decide-triage.yaml` is the reference. The
`agent` action runs on ACP connectors (`transport: acp`); `docs/examples/website-updates.yaml`
tasks 3, 3b and 4 are the reference, `docs/examples/connectors.d/claude.yaml` the
connector; the session is persisted as a transcript (`oa runs logs <id>`), deleted with
the run by `retention.runs`. `mcp_servers` serves connector ops to the session through
the core's tool bridge (`packages/core/src/connectors/mcp-bridge.ts`). `model` and
`effort` on the action set the session's ACP config options (categories `model` and
`thought_level`). `work/<run_id>` of a finished run is
swept `retention.workspaces` (default 7d) after it finished.
The `chat` action runs a turn per `chat.message` through `ctx.llm.converse` on
`anthropic` providers; `docs/internal/chat-action.md` has the turn, the window, the tools
and the extension interface (`ChatExtension`, registered in
`packages/core/src/actions/chat-registry.ts`).
When adding an adapter or changing a runner, follow `references/llm-action.md`,
`references/decide-action.md` and `references/agent-action.md` and keep
`docs/internal/model-actions.md`, `docs/internal/agent-action.md` and the user pages under
`docs/tasks/` in sync with the code.
