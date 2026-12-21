# Actions and the executor

The contracts the deterministic runners keep (`shell`, `connector`, `wait`, `sequence`),
the routing of a result (`emit`, `state_updates`), the `${…}` templating they share, and
the executor around them: attempts, retries, timeouts, recovery. Open it when touching
`packages/core/src/actions/{shell,connector,wait,sequence}.ts`, `expr/`,
`executor/executor.ts`, or the emit and template rules in `config/schema.ts`. The
model-backed runners are in [`model-actions.md`](model-actions.md) and
[`agent-action.md`](agent-action.md); what the user sees is under
[`../tasks/`](../tasks/index.md).

## The action context

Every runner is `(action, ctx) => Promise<JsonValue>` (`actions/types.ts`,
`ActionRunner`), one runner per kind in its own file, registered by kind. The runner
narrows `action` with its own zod schema, does the work, and returns the JSON result
the executor stores and routes. A thrown error fails the attempt with its message.

`ActionContext` carries: `run` (the run record, so `run.attempt` and `run.error` are
visible to a runner), `attempts` (the run's `retry.attempts`, so `run.attempt >=
attempts` is the last attempt, whose failure ends the run), `event` (the trigger event as the action should see it), `task`,
`signal` (aborted on timeout or daemon stop; a runner must stop what it started),
`log` (already tagged with `run_id`, `task`, `correlation_id`), `state` (a snapshot at
run start), `secrets` (only the names the task's templates reference, resolved for
this run), `scope` and `render`/`renderText`, and the optional ports: `connectors`,
`llm`, `agents`, `transcripts`, `conversations` (the `chat` action's conversations, bound to the run; [`store.md`](store.md)), `inspect` and `notes` (a `chat` run's read tools and remembered notes; [`chat-action.md`](chat-action.md#read-tools)), `output` (the attempt's output tail: a runner whose
child processes print hands their stdout and stderr to it), `sandbox` (`defaults.sandbox`), `sandboxHost`,
`suspend`/`resume` for waits. A port is absent when the core runs without the matching
component; a runner that needs one throws `NonRetryableError`.

`contextEvent()` (`executor/executor.ts`) decides what `event` is: for a `manual.run`
trigger with `payload.event`, the inner event's `type` and `payload` under the
`manual.run` event's own `id`, `correlation_id`, `parent_id`, `depth`, `origin` and `ts`;
otherwise the trigger itself. So `oa run --event` replays a payload without changing
the chain it belongs to.

## Templates and expressions

`expr/template.ts` renders `${ <JMESPath> }` against the scope `{event, result, state,
secrets, env, run, item, steps}`:

- `result` exists only in `emit`, `state_updates` and an `agent`'s `post` gates
  (`agent.ts` adds it with `withScope()`); `item` inside an `emit[].each` fan-out;
  `steps` inside a `sequence` only (`withScope()` adds it; `emit` and `state_updates`
  read `result.steps`); `run` is `{id, task, attempt, event_id, correlation_id,
  workspace}`, `workspace` being `<work_dir>/<run_id>` or `null` without an agent
  supervisor.
- `env` is the daemon's environment minus what the secrets backend reads through
  (`secrets/secrets.ts`, `SecretsBackend.scrub()`). For the `env` backend that is every
  variable with its prefix. For `systemd-credentials` without a `dir` it is
  `CREDENTIALS_DIRECTORY`. The `file` backend, and `systemd-credentials` with a `dir`,
  remove nothing. The same set is `ctx.childEnv`, the environment an unsandboxed `shell`
  step, a `post` gate and the workspace git start from; the executor builds it from the
  backend when the core is given none.
- A string that is exactly one `${…}` renders to the expression's raw value
  (`renderValue`); text around or between templates makes a string, with non-strings
  JSON-encoded and `null` rendered empty (`stringifyValue`).
- `$${` is the escape for a literal `${` (`parseTemplate`): it becomes text and the
  scanner continues after it, so later templates in the string still render. Only a `$`
  directly before `${` is consumed; `$$` and `$1` stay as written. A `$` before a value
  is `${'$'}${x}`. A parse error whose text reads as a shell expansion (`1:-0`,
  `#TOKEN`, `VAR:-x`) ends with the escape hint. The lint adds the hint to an unknown
  root that is the whole expression (`${HOME}`), and warns about an escape followed by
  an expression over the position's roots (`$${event.x}`, `escapedExprs`), which before
  the escape existed meant a `$` before the value. Static fields (`system`,
  `system_file`, `decide` questions) refuse any `${`, escaped or not, because they are
  never rendered.
- `secrets` may appear only inside `action`, and only as `secrets.<name>`:
  `config/schema.ts` runs `checkTemplates(action, {secrets: true})` and the same with
  `{secrets: false}` on `emit` and `state_updates` ("secrets cannot be used here: they
  would be written to the store or an event"); `${secrets}` as a whole is refused
  everywhere.
- `trigger.filter`, `emit[].when`, a sequence step's `when` and a post gate's `when`
  are bare JMESPath (`expr/jmespath.ts`), evaluated with JMESPath truthiness; a filter
  that throws counts as no match and is logged. Event type patterns (`expr/glob.ts`)
  let `*` match exactly one dot-separated segment.

`oa validate` checks the syntax of every template and expression, except a `wait`'s
`for.filter` as a whole, which only exists once rendered (`expr/filter-template.ts`);
the lint warns when it cannot parse even with each template standing for a value, and
about a root a position does not provide ([`config.md`](config.md)).
Rendering happens at run time against the run's scope; a template that fails to render
fails the attempt.

## `shell`

`actions/shell.ts`. `cmd` is argv, run with `execa` and no shell; `cwd`, `env` values
and `cmd` render to strings; `stdin` is sent verbatim when a string, else as JSON.
`result` selects the outcome: `text_stdout` (default; one trailing newline stripped),
`json_stdout` (parsed with `parseJsonText`: a parse failure fails the attempt with the
line, column and kind, never a quote of stdout), `exit_code` (the number, never a
failure for a non-zero exit). In the first two modes a non-zero exit is `ShellError`
with the last 1024 characters of stderr; the executor replaces the run's secret values
in every failure message before it stores one. A spawn failure or a signal fails in every
mode, and so does a sandbox that did not start the command (below). A signal the daemon did not send (its own kills follow `ctx.signal` and throw the
abort's reason) is kept on the error as `ShellError.signal`. When it is SIGTERM or SIGINT,
a signal that also stops the daemon, `processLost` is set: during a stop the executor
then gives the attempt back instead of failing it ([`architecture.md`](architecture.md)).
Any other signal (SIGKILL from the OOM killer, SIGSEGV) is the child's own end and fails
the attempt, during a stop as at any other time. Each of stdout and stderr is kept up to 8 MiB. Whatever the outcome (success, a
failed exit, an abort), the runner hands both to `ctx.output` before it returns or
throws; the executor keeps the last 4096 characters of each on the attempt's
`run_attempts` row, secrets redacted as `[secret:<name>]` (docs/internal/store.md). Inside a `sequence` every
`shell` step writes to the same tail, in order. The child runs in a session and process
group of its own (`detached`); an abort sends SIGTERM to the group, then SIGKILL to it after 5 s,
so grandchildren that hold stdout open do not keep the attempt running. Unsandboxed, the child starts from `ctx.childEnv` plus the action's
`env`; the context always carries one, there is no fallback to `process.env`.
The child never gets the daemon's own environment, which with the `env` secrets
backend holds every secret. bwrap is spawned from the same scrubbed set. `user:` is
not supported.

`sandbox` is the action's own, else `ctx.sandbox` (`defaults.sandbox`); `none` opts
out. The `post` gates of an `agent` action run through this runner with no `sandbox` of
their own, so the default applies to them.

### A sandbox that does not start

bwrap exits 1 with its message on stderr both when it cannot set the sandbox up (a mount
the unit forbids, a refused user namespace) and when the command inside exits 1, and a
command can print `bwrap: …` itself. So the runner never reads stderr to tell them
apart: it opens a fourth pipe and passes `--json-status-fd 3` (`SANDBOX_STATUS_FD`).
bwrap writes `{"exit-code": n}` there only when its setup completed and the `execvp` of
the command succeeded; the `{"child-pid": …}` line it writes first comes before the
setup and proves nothing (bubblewrap's `bubblewrap.c`, `report_child_exit_status`). It
closes the descriptor inside the sandbox, so the command cannot forge a record.
`sandboxExitCode()` (`actions/sandbox.ts`) reads the record. When bwrap exited without
one, the runner throws `SandboxStartError`, a `NonRetryableError`, with bwrap's exit
code and the tail of stderr (bwrap's alone, the command never ran), in every `result`
mode, after it has handed stdout and stderr to `ctx.output`. A bwrap that cannot be
spawned at all (not installed, not executable) is a `SandboxStartError` too: in a sandbox
the runner's spawn is bwrap's alone, since `cwd` travels as `--chdir`. An abort and a
signal that killed bwrap itself are checked first and keep their own errors. A `post` gate wraps it
with the gate's label and keeps it non-retryable: another agent turn cannot fix the host.
Every path through `runShell` is covered: a `shell` action, a `sequence` step, a `post`
gate and `oa dry-run`. The option exists since bubblewrap 0.3.2; Debian 13 ships
0.12.0. The agent program of an `acp` connector is spawned without
the channel: its start fails on `initialize`, with the program's last stderr lines in the
error ([`connectors.md`](connectors.md)).

### The bwrap argv

`actions/sandbox.ts`, `buildSandboxArgv()`, builds one bubblewrap command line:

- `--unshare-pid --unshare-ipc --die-with-parent --new-session`, and
  `--json-status-fd <fd>` when the spawner opens one (`statusFd`; a `shell` step and
  the probe do); the host's network
  stays shared (`--unshare-net` only through `extra_args`; the `network` allowlist
  exists on `acp` manifests only, [`security.md`](security.md)).
- `/usr`, `/lib`, `/lib64`, `/bin`, `/etc` read-only, symlinks among them recreated
  with `--symlink`; `--proc /proc --dev /dev --tmpfs /tmp`; `OA_HOME` and the daemon's
  Node prefix read-only, so `PATH` resolves the bundled tools and `node`.
- The protected set (`config/agent.ts`, `protectedPaths()`): the database, the
  socket, the `<socket>.net` directory, `agent.yaml` and a `file` backend's secrets file.
  Their directories become `--tmpfs` masks; a mask that would cover an OS directory or
  the install is skipped and the file itself is bound to `/dev/null` instead, so it
  never shows through a read-only mount.
- `--bind cwd cwd` is the only writable path; `ro_binds`/`rw_binds` add host paths at
  the same location; `--chdir <cwd or /tmp> --clearenv`, then `PATH` (the host's, or
  `/usr/local/bin:/usr/bin:/bin`), `HOME` = cwd, `LANG` if set, the action's `env`;
  `extra_args`; `--`. Without `cwd` the command runs in the private `/tmp` with
  `HOME=/tmp` and nothing else writable.

`oa validate` refuses a `cwd` or a bind that would show a protected file
([`config.md`](config.md)). The runtime directory, the state directory and other
processes are not reachable from inside.

## `connector`

`actions/connector.ts` renders `args` with `ctx.render` (whole templates keep raw
values) and calls `ctx.connectors.call(name, op, args, {signal, timeoutMs})`, default
timeout 60 s. The supervisor (`connectors/supervisor.ts`, `callTool()`) refuses an op
outside the manifest's `ops` before any call (`ops: []` allows all), an unknown name
(`NonRetryableError`), a non-`stdio` connector (`ConnectorOpError`), and a connector
that is not up (`ConnectorDownError`, retryable: the op was never sent). A connector
that is still starting, as when a run resumes at a daemon start, is waited for first,
within `timeoutMs`, which the wait counts against, and at most `CONNECTOR_UP_MS` (30 s)
([`connectors.md`](connectors.md),
waiting for a start); it is `ConnectorDownError` only when the start fails or the
timeout passes first. A call that
was sent and got no answer (the MCP client's own `RequestTimeout` after `timeoutMs`,
an abort of `ctx.signal`, or its `ConnectionClosed` when the connector exits mid-call;
the same codes in a server's answer do not count) becomes
`ConnectorNoAnswerError`, an `OutcomeUnknownError` (`actions/types.ts`): the op may
have run or may still be running, so it is never retried. A stop is the exception, which
gives the attempt back so that the next start runs it again: an op the stop's abort cuts
off after `shutdown.grace`, and, while the stop is under way, an op whose connector exits
under it (the `ConnectionClosed` case sets `processLost`) or a connector already gone
(`ConnectorDownError` carries `processLost` too). The stop's signal may have killed the
connector ([`architecture.md`](architecture.md)); a timeout or an `isError` answer during
a stop still fails. The MCP client sends
`notifications/cancelled` on a timeout or abort; a handler that ignores it keeps
running. A signal already aborted before the call throws its own reason, so the
executor's attempt-timeout rule applies. The MCP result maps through
`toolResultToJson()`: `isError` → `ConnectorOpError` (message = the text, the values of
the connector's secrets and environment replaced, [`connectors.md`](connectors.md); retryable only
with the result's `_meta["oa/transient"] === true`, [`connectors.md`](connectors.md));
else `structuredContent`; else one text block parsed as JSON when it parses, the
string otherwise; several texts → an array; none → `null`. Every call counts in
`oa_connector_ops_total{connector,op,result}` and the duration histogram.

## `wait`

`actions/wait.ts`. `for.type` is a type pattern. `for.filter` is rendered first with
`renderFilter` (`expr/filter-template.ts`) and stored on the wait record. The
dispatcher (`bus/dispatcher.ts`) evaluates it as JMESPath over each incoming event
(minus `seq`), a throwing filter logging `wait.filter_error` and not matching.
`renderFilter` keeps the invariant behind GHSA-6xm2-r635-x33f: a `${…}` value lands in
the expression as data, never as syntax. `${event.correlation_id}` is the waiting run's
own. A value inside `'…'` is that string. When the value holds a quote or a backslash,
the literal is rewritten as a backtick JSON string, because jmespath.js unescapes only
the first `\'`. A value inside backticks is JSON. A value inside `"…"` is a field name.
A bare value is a backtick JSON literal. A backtick in a value becomes `\u0060`. The
schema refuses `secrets` in the filter, because the rendered text is written to the
store. At the top of a template `@` is the scope, secrets included: `${@.secrets.x}`
counts as `secrets.x`. Any other read of the whole scope there is refused too: an `@`
(`${@}`, `${[@][0].secrets.x}`) or a top-level projection (`${*.x | [0]}`). Arming happens inside the suspend transaction, which also checks events
published after the run's trigger up to the dispatch cursor, so a reply that raced the
asking step re-queues the run on the spot. That check skips the wait's `consumed`
events, the ones that ended the run's earlier waits. One event therefore never ends two
waits of a run, even when their filters are the same, and an event that arrived while
an earlier wait was armed can still end a later one. The result is the matched event (minus
`seq`); on timeout `on_timeout: succeed` returns `{timed_out: true}`, else
`WaitTimeoutError` (non-retryable). An event ends the wait when it was stored before the
deadline, even if the dispatcher reaches it later. A wait without `timeout` waits forever. The
attempt timer is cleared on suspend and set again on resume, so waiting time never
counts against the task `timeout`. An event the dispatcher drops (past
`limits.max_event_depth` or `limits.max_runs_per_chain`) starts no run but still ends a
wait.

## `sequence`

`actions/sequence.ts`. Steps are `shell`, `connector`, `wait`, `llm`, `decide` or
`agent`, each with an optional `when`; `steps[i]` is the result of step i (`null` when skipped) for later templates
and `when`s; the run result is `{steps: [...]}`. A `wait` step suspends with
`{step, steps}`; on resume the runner restarts at that index with the earlier results
and takes the wait's outcome without waiting again. After each step, skipped or not,
the runner saves `{step: i + 1, steps}` with `ctx.saveProgress`, which writes
`runs.progress`; the next attempt of the run (a retry, or a recovery after a restart)
gets it as `ctx.progress` and starts after the last finished step. A retry therefore
never repeats a step that finished, which matters for connector ops that are not
idempotent (`send`, `sync`). The executor reads the wait record once and hands every
attempt of the run the same `ctx.resume`; the runner takes whichever of `ctx.resume`
and `ctx.progress` is further along, and on a tie the wait's outcome. The runner copies
the checkpoint's `steps` and never mutates `ctx.resume`, which every attempt shares. A
retry of an attempt that finished no step starts at step 0. A step that finished but
whose progress was not yet saved when the daemon died runs again. Every attempt and
resume runs under the steps the run started with (`runs.config`, see
[`architecture.md`](architecture.md)), so a reload cannot shift a saved index.

Model steps run through the same runners as the actions on their own, so each call goes
through `ctx.llm` and is ledgered under the run id. Budgets are per run: a step's
`budget.max_usd` (for an `agent` step without one, `defaults.agent.budget.max_usd`) and
the task's both cap `ledger.sumForRun`, which includes earlier steps. A step's cap binds
only its own calls, since each runner reads its own `budget`; the task's binds every
step ([`model-actions.md`](model-actions.md#run-budgets)). An agent step's
post gates see the step's scope, `steps` included, plus `result`. On a retry, an agent
step's prompt quotes `run.error` even when an earlier step caused it. A step that suspends itself (a batched `llm`) stores its own resume data; the
sequence keeps it as `data` in the checkpoint (`{step, steps, data}`) and hands the step
`{...resume, resume: data}` on resume, so the step never sees the checkpoint. A `wait`
step stores no `data`. A sequence has at most one `agent` step (schema refinement):
the workspace, its `agent/<run_id>` branch and the transcript are named after the run,
so a second agent step would collide with the first. `config/walk.ts`
`taskActions()` yields steps as well as the task's own action, so every cross-check in
`config/crosscheck.ts` (price, provider type, `system_file`, agent tools, sandbox repo
visibility) reports a step at `tasks[i].action.steps[k]`.

## Routing: `emit` and `state_updates`

`executor/executor.ts`, `finish()`. After a successful attempt the executor renders
every `emit` rule and every `state_updates` value **before** opening the transaction;
a rule that cannot be rendered turns the outcome into a non-retryable failure, so only
`task.<name>.failed` is published and nothing else is emitted. Then, in one
transaction: the run's status, the `state_updates`, `task.<name>.succeeded` (payload
`{run_id, task, result}`) and the emitted events.

- `each` must be a single `${…}` (`config/schema.ts`); it renders to an array, one
  event per `item`; `null` emits nothing; anything else fails.
- `when` is JMESPath over `{event, result, state, env, run}`; falsy skips the rule.
- Emitted events carry `source: task:<name>`, the trigger event as `parent_id`, and so
  `depth + 1`; a `dedup_key` collision is dropped and logged at debug. A rule without
  `each` inherits the trigger's `correlation_id`; each item of an `each` rule gets a new
  one (`renderEmits`). The item, not the poll that fetched it, is the happening, and a
  gate keyed on the correlation id must not resume on another item's answer. Emitted
  and lifecycle events inherit the trigger's `origin`, or carry the origin of an event
  that ended one of the run's waits when the trigger has none; a `chat` run's emits
  carry its own (`runOrigins`, [`architecture.md`](architecture.md#chat-origin-and-the-veto)).
- `task.<name>.failed` is published once, after the last attempt, with payload
  `{run_id, task, error, attempt}`.
- `bus/matcher.ts` never matches a task to an event whose `source` is its own
  `task:<name>`; the lifecycle events and every emitted event carry that source, which
  is the whole loop guard at the task level. The chain-level guards are
  `limits.max_event_depth` and `limits.max_runs_per_chain` in the dispatcher
  ([`architecture.md`](architecture.md)), and `oa validate` warns about cycles.

## Dry runs

`dry-run.ts`, behind `oa dry-run` ([CLI reference](../reference/cli.md#oa-dry-run-task-options)).
It runs one task in the CLI process with no store, no bus and no daemon, so it writes no
event, run, state or ledger row. It reuses the pieces of the daemon path that decide
what a run does:

- The trigger: an `event` trigger gets the sample event and must match it
  (`CompiledTask.explain`, so the same type patterns and filter); a `cron` task with no
  sample gets `makeTickEvent`, as the scheduler publishes it; otherwise a `manual` or
  `cron` task gets a `manual.run` that carries the sample, with `params` applied, as
  `oa run` does.
  `contextEvent` then gives the action its `event`.
- The action: `llm`, `decide`, `agent`, `connector` and `wait` steps return the result
  the stub file gives for their path (`action`, or `action.steps[<k>]` from
  `config/walk.ts`); one without a stub fails the dry run with the step's path. A
  `shell` step runs for real through `runShell` unless it has a stub. A sequence runs
  through `createSequenceRunner` with that stub lookup in place of the built-in step
  runners, so `when` and `steps[i]` behave as in a run. The context has no `llm`,
  `connectors` or `agents` port, so nothing can reach a model or a connector.
- Routing: `renderEmits` and `renderStateUpdates`, the functions `finish()` uses. The
  rendered events and updates are returned and never applied.

`state` is the stub file's `state`, `env` is the CLI's environment scrubbed with the
default secrets config (the dry run never reads `agent.yaml`, so a configured prefix,
`defaults.sandbox` and `defaults.timeout` do not apply; the timeout is the task's or
15 minutes), and each `${secrets.<name>}` renders as `<secret <name>>`. A
stub for a path the task does not have is refused, so a renamed step cannot leave a
stub that silently answers nothing.

## Attempts, retries, timeouts

The executor is a worker pool bounded by `workers` globally and `concurrency` per task
(default 1). A run is one or more attempts:

- `timeout` (task's, else `defaults.chat.timeout`, 5m, for a `chat` task, else
  `defaults.timeout`, 15m) bounds each attempt's active work; the timer aborts
  `ctx.signal` with `RunTimeoutError`. Waiting time is excluded (above).
- `retry` (task's, else `defaults.retry`: `attempts: 1`, `exponential`, `base: 30s`,
  `max: 1h`; a task's `retry` replaces `defaults.retry` whole, its omitted fields
  take these built-in values): `fixed` waits `base`; `exponential` waits
  `min(base × 2^(attempt−1), max)`. Between attempts the run stays `running` with the attempt's error in
  `run.error`, which the next attempt sees (the agent runner puts it in the prompt).
- Retryable is the default. An error is final when it carries `retryable === false`
  (`NonRetryableError` in `actions/types.ts`, `BudgetExceededError`,
  `UnpricedModelError`, `ProviderUnavailableError` in `llm/errors.ts`,
  `ConnectorOpError` unless the connector marked it transient, `WaitTimeoutError`,
  `SecretError`). An `OutcomeUnknownError`
  (`ConnectorNoAnswerError`) stays final even when the attempt timed out; any other
  error from an attempt that timed out is retried. So: an attempt timeout, a
  connector that is down, an op error marked transient, a failed `post` gate and a
  missing or invalid RESULT.json are retried; a wait timeout, a connector op that got no answer, a missing secret, an
  unknown connector, an `isError` op
  result without the transient mark, an op outside `ops`, an unrenderable emit rule, a budget or price failure, a
  `max_tokens`, `context_window` or refusal stop, an agent policy violation or tool-call cap, and a
  missing task or runner are not.
- `budget.max_usd` is checked against the ledger sum of the whole run, so retries
  share one cap ([`model-actions.md`](model-actions.md)).

Secrets are resolved per attempt from the backend, only the names in
`task.secretNames` (collected by the matcher from the action's templates); a missing
one is `SecretError`, non-retryable, at run time and not at validate time.

## Recovery

On start the executor reads runs left `running`: one whose policy allows another
attempt is re-queued (a sequence continues after its last finished step), otherwise
it is failed as `interrupted: the daemon restarted while the run was in progress`;
`run.recovered` is logged. `waiting` runs stay waiting; one whose timeout already
passed ends immediately. A daemon stop during a backoff sleep leaves the run `running`
for the next start to handle. SIGTERM lets attempts in flight finish within
`shutdown.grace`, then aborts them through `ctx.signal`; an aborted attempt, and one whose
child (by SIGTERM or SIGINT) or connector the stop's signal killed, is given back and rerun
on the next start
([`architecture.md`](architecture.md)).

## Invariants a change must keep

- A runner never touches the store, the bus or an SDK: it reads `ctx` and returns a
  value. The executor owns transactions.
- Results and emitted payloads are JSON; secrets never appear in them, and
  `state_updates` and `emit` are rendered without the `secrets` scope.
- One run per `(task, event_id)` (`UNIQUE` in the store); attempts belong to the run.
- A new error that must not be retried extends `NonRetryableError` or sets
  `retryable = false`; everything else is retried by policy.
