# Configuration

How the three configuration sources are read, validated, cross-checked, compared and
reloaded, and the seam every setting must pass through. Open this when touching
`packages/core/src/config/`, `oa validate`, `oa diff`, or anything that reads a value from
`agent.yaml`. The user-facing key tables are `docs/reference/agent-yaml.md`,
`docs/reference/task.md` and `docs/reference/manifest.md`.

## Three sources, one tree

| Source | Schema | Where it is named |
|---|---|---|
| `agent.yaml` | `AgentFile` in `config/agent.ts` (strict at every level; an empty file parses as `{}`) | `--config`, default `/etc/247-agent/agent.yaml` |
| tasks files | `TasksFile` in `config/schema.ts`: `tasks: [Task…]`, at least one | `tasks:` in `agent.yaml`, default `tasks.yaml`; a file, a directory, or a list of both |
| connector manifests | `ConnectorManifest` in `config/connector.ts` | `connectors:` in `agent.yaml`: files, directories, or inline manifest objects; default `[]` |

`config/load.ts` expands a directory to its `*.yaml`/`*.yml` files in name order, merges
tasks files in file order and refuses a task name defined twice (`duplicate task name
"<n>" (also defined in <file>)`, on the later file) and a connector name defined twice
(inline manifests first). At least one tasks file must be found (`no tasks files
found`). Pollers are checked against their target connector here too (unknown, serves
no ops, op not in `ops`). Every configuration file (`agent.yaml`, a tasks file, a
manifest) is read by `readConfigText` (`config/read-file.ts`): opened without blocking
and refused unread when it is not a regular file (`not a regular file (a FIFO): not
read`), so a FIFO or a device named as configuration cannot hang a start, a reload or
`oa validate`.

Relative paths resolve against the directory of `agent.yaml`: `db`, `socket`, every
`tasks` and string `connectors` entry, `defaults.agent.work_dir`, `secrets.path` and
`secrets.dir`, and every `system_file` and `output_schema` file of an action. A manifest's
`cwd` resolves against the manifest file. `work_dir` unset means `work/` next to the
database (`parseAgent`); set, it resolves against the `agent.yaml` directory, not the
database's.

Every Unix socket path is at most `MAX_SOCKET_PATH` bytes (`api/socket-path.ts`): 107 on
Linux and 103 on macOS, `sun_path` less the NUL that curl and Python need. Node 22 binds
and dials a longer path truncated to `sun_path`, so the socket lands under another name.
`parseAgent` refuses a longer resolved `socket`, and `parseManifest` refuses a longer
socket of a `managed_by: systemd` stdio connector (`unitSocket`, so a long `name` counts
too). Each issue names the byte count and the excess. `ApiServer.listen()` and
`247-agent-connector-host --socket` refuse such a path as well. The limit is that of the
platform `oa validate` runs on: a Mac judges a Linux server's config by 103 bytes.

Every schema is `z.strictObject`: an unknown key is an error, which is what keeps a typo
from silently becoming a default. The exceptions are `config` and `env` of a manifest
(free-form, the connector's own) and an inline `output_schema` of an `llm` or `agent`
action.

## Each action kind validates itself

`config/schema.ts` composes `Action` as a discriminated union on `kind` from the schemas
each runner exports (`ShellAction` from `actions/shell.ts`, `LlmAction` from
`actions/llm.ts`, and so on). The runner file owns its fields, their defaults and their
refinements; the schema file owns the task envelope (`name`, `trigger`, `concurrency`,
`timeout`, `retry`, `budget`, `emit`, `state_updates`) and the checks that span fields.
`on_failure` is accepted as `z.unknown()` only so that the task refinement can reject it
with a pointer to `task.<name>.failed`: failure handling is a task triggered on that
event, not a policy on the failing task.

## What `oa validate` checks

`packages/cli/src/commands/validate.ts` runs `checkConfigFile` (`config/check.ts`) on
every argument and prints `ok <file> (<summary>)` or one `formatIssue` line
(`config/format.ts`) per issue, `<file>[:<line>]: [<path>: ][task "<name>": ]<message>`;
exit 1 when any file failed. The daemon does not need to run. File kind: a
top-level `tasks` list of objects is a tasks file; `name` plus `exec` or `builtin` is a
manifest; anything else is an `agent.yaml`, whose tasks files and manifests are then
checked as well.

Every issue on a tasks file carries `task` (the entry's `name`, when it is a string) and
`line` (1-based) when the file holds its path (`ConfigIssue`, #63). `locateIssues`
(`config/locate.ts`) walks the path through the YAML document of the file's text: the
line is that of the deepest key the text holds, or of the list item for an index, so a
missing key points at the task entry that lacks it. `parseTasks` locates the schema
issues; an ok `LoadResult` keeps `locate` for what is found after the load (duplicate
names in `loadTasks`, the cross-checks in `check.ts` and the core's `crossCheck`, the
lint), each issue on its own file's index. `oa reload`, `ConfigLoadError` and
`logConfigIssues` (`task`, `line` fields) use the same issues. Issues on `agent.yaml`
and manifests carry neither.

Checks, by where they live. The message texts are literal in the code; the user page
`docs/reference/task.md` lists them in user terms.

**Schema refinements** (`config/schema.ts`, `connector.ts`, `agent.ts`, `llm/config.ts`,
`retention.ts`, each runner's action schema): strict keys, enums, name regexes
(`[a-z][a-z0-9_]*` for tasks, providers and question ids; `[a-z][a-z0-9_-]*` for
connectors; `<ns>.<key>` for state keys), durations (`\d+(ms|s|m|h|d)`; one that arms a timer goes through `timerDuration`, at most
24d to stay under Node's 2^31 - 1 ms, and a timeout at least 1 ms), cron
schedules through croner (5, 6 or 7 fields) and `tz` through `Intl`, event types and
patterns (`expr/glob.ts`: at most 8 segments of `[a-z0-9_-]+`, `*` one whole segment,
no wildcard where a concrete type is emitted), JMESPath compilation of `filter` and
`when`, template compilation everywhere a template may appear, `secrets` only as
`secrets.<name>` and only inside `action`, the self-trigger rule (`a task never triggers
on its own "<pattern>" event`), `on_failure` rejected in favour of a task on
`task.<name>.failed`, `each` as a single whole template, exactly one of
`type` present, both names of an aliased field refused (`config/aliases.ts`), exactly one of `exec`/`builtin`, the manifest refinements per
transport (`health` only on an effective `stdio` process; `sandbox` other than `none`
only on `acp`; `acp` with empty `ops`/`emits` and no `config`; `managed_by: systemd`
not on a built-in or an `acp`; `socket` only with `managed_by: systemd` and `stdio`),
`api_key` exactly one secret reference, `headers` and manifest `config`/`env` using
only `${secrets.<name>}` and `${env.<VAR>}`, `batches.poll` within 1s..1h, `retention`
durations with `runs` and `ledger` at least 1d and `ledger` not outliving `runs`,
`pricing` entries for unknown models carrying `input` and `output`, `network.allow` and
`network.allow_private` entries as `host[:port]` (no IP address under `allow_private`),
`network` needing `backend: bwrap` and no `--share-net`.

**Load** (`config/load.ts`): unreadable file or directory, YAML syntax, no tasks file, duplicate
task or connector names across files, a poller's target connector and op.

**Cross-checks** (`config/crosscheck.ts`; also run at daemon start and on every reload):

- `checkLlmTasks`: every `llm`/`decide` task has a provider (its own or the default) that
  exists in `providers:`; a `decide` provider is of type `openrouter`; `batch: true`
  needs an `anthropic` provider; the model has a price unless the provider is
  `openrouter`; `system_file` and an `output_schema` file resolve under the config
  directory, exist and are none of `skillProtectedPaths` (`protectedFileProblemSync`); an
  `output_schema` file holds a JSON object, with `"type": "object"` for an `llm`
  (`parseSchemaText`, `actions/output-schema.ts`); an `agent` task's `model`, when set, has
  a price.
- `checkAgentTools`: every `mcp_servers` entry names a process `stdio` connector and
  only ops its manifest lists.
- `checkChatTasks`: a `chat` task's provider (its own, `defaults.chat.provider`, else
  `defaults.llm.provider`) exists and is of type `anthropic`, the only adapter with
  `converse`; its model has a price; `system_file` exists under the config directory and is none
  of `skillProtectedPaths`;
  each `skills` entry is a directory with a `SKILL.md` that has a name and a
  description, no two share a name, and none holds a path of `skillProtectedPaths`
  (`checkSkillDirs`, `skills/skills.ts`); a task without `retry` has
  `defaults.retry.attempts` of at least 2; its connector is a process `stdio` connector
  whose `ops`, when listed, include `send`, and `ask` when the action sets `confirm`. The connector part is skipped when a
  manifest failed to load. The task-local rules (`concurrency: 1`, `retry.attempts` ≥ 2,
  an event trigger whose pattern matches neither `chat.sent` nor `chat.reply`, `events`
  patterns that are valid and not only core or chat types, `wait` at most `2m`,
  `confirm` patterns that are task names with `*`, `confirm_timeout` from `10s` to `30m`) are
  schema refinements (`checkChatTask` in `schema.ts`, `ChatAction` in `actions/chat.ts`).
- `checkChatGroup` (`connectors/chat-group.ts`): each name in `chat.connectors` is a chat
  connector, and no connector is itself named `chat`. The checks of `connector: chat` then
  judge every member of the group; `chatGroupWarnings` flags an `ask` whose members do not
  all allow `close` ([`chat-group.md`](chat-group.md)).
- `chatSkillWarnings` (a warning): a skill's description is longer than the
  1024 characters the index shows.
- `checkChatAllowlists`: every exact name in a `chat` action's `tasks` is a task, is no
  `chat` task and has no `chat: false`; it compares the files together, as `oa validate`
  does. `chatAllowlistWarnings` flags a pattern that names no task chat could start, and
  a `confirm` entry that matches no task chat may start (by `tasks`, or an `events`
  pattern overlapping its trigger; no chat task, no `chat: false`).
  `chatConfirmWarnings` flags an `events` pattern that overlaps the trigger of a task
  under `confirm` (`emit_event` refuses those events), and a task chat may start without
  a tap whose `emit` types or outcomes a confirmed task's trigger takes, by types only.
- `checkConnectorActions`: every `connector` action and sequence step names a process
  `stdio` connector and, when its manifest has `ops`, an op in them. `oa validate` skips
  it and `checkAgentTools` when a manifest failed to load, which is reported under its
  own file. The core's
  `core.unknown_connector` warning in `activate()` remains for a core built without
  agent settings, where no cross-check runs.
- `checkSandboxes`: no `defaults.sandbox` bind, sandboxed `shell` `cwd` or bind, acp
  manifest bind, or `work_dir` exposes a protected path (the database, the socket, the
  `<socket>.net` proxy directory, `agent.yaml`, a `file` backend's secrets file); a
  sandboxed acp manifest's `cwd` is visible inside the sandbox; every `git-worktree`
  `repo` of an `agent` task on a sandboxed connector is inside that sandbox's binds.
  Paths are compared with symlinks resolved on both sides. A network allowlist with an
  entry in `allow` or `allow_private` also needs the longest proxy socket
  (`netProxySocket` in `<socket>.net`) to fit `MAX_SOCKET_PATH`, or the issue asks for a
  shorter `socket`.

**`check.ts`**: `pricing` is resolved and reported at `pricing.<model>`; the summary
lines name the tasks files and manifests an `agent.yaml` pulls in.

**Warnings** (`config/lint.ts`, `lintTasks`): valid but almost certainly wrong, never
failing a file or a load. `oa validate` carries them in `FileCheck.warnings` of every
parsed tasks file and prints them with `formatWarnings` as
`<file>:<line>: <path>: warning: task "<name>": <message>` without changing the exit code; the
core runs the same lint in `activate()` (`core.ts`), so at start and on every reload,
and logs each as `core.config_warning` (`task`, `file`, `path`, `line`, `warning`).
Each use of an older field name is such a warning too ([Older field names](#older-field-names)).
One more warning needs the manifests: `agentToolWarnings` (`crosscheck.ts`) flags an
`agent` grant in `mcp_servers` that has no `ops` of its own on a stdio connector whose
manifest `ops` is empty, so every tool the server lists is reachable. Grants that
`checkAgentTools` refuses get no warning. `oa validate agent.yaml` adds it to
`FileCheck.warnings` and, like `checkAgentTools`, skips it when a manifest failed to
load. `activate()` logs it as `core.config_warning` with the active manifests.
`sentEventWarnings` (`crosscheck.ts`) works the same way: while a manifest's `config`
has `emit_sent: true`, it flags an event trigger whose wildcard pattern matches
`chat.sent`, since that event has no parent and a task that posts would start itself
with no chain limit to stop it. An exact `chat.sent` trigger is taken as intended; a
trigger `filter` does not clear it, since the check cannot evaluate one.
`chatTaskWarnings` (`crosscheck.ts`), the same way: a `chat` task whose connector's
manifest lists `ops` without `typing`, or whose `config` has no `emit_sent: true`.

What is linted, both for suspect comparisons and for roots the position does not
provide: every trigger `filter`, `emit` `when`, sequence step `when` and post gate
`when`; the expression inside every `${…}` template of `action`, `emit` and
`state_updates` (the strings the schema checks as templates, found with
`forEachTemplate`, path down to the string); and each `wait` `for.filter` as a whole,
with every template replaced by an identifier placeholder (`lintWaitFilter`). The wait
runner renders each template as a value in place (`expr/filter-template.ts`), so a
placeholder is never itself suspect. A filter that does not parse even with
placeholders is reported, since the dispatcher could not compile it (`wait.invalid`) and
the wait would never match. `taskActions` (`config/walk.ts`) is the one walker over a
task's action and its sequence steps; the lint, `checkLlmTasks`, `checkAgentTools`,
`agentToolWarnings`, `checkSandboxes`, `checkConnectorActions`, the bwrap probe, `oa
dry-run` and the core's connector-reference and `core.unknown_agent` warnings use it.

Event cycles (`eventCycles`): edges go from a task to every other task whose event
trigger's `type` matches a type it produces (its `emit` types and its
three lifecycle events); filters are ignored, since only the author can tell whether
one ends the cycle. Each strongly connected group is reported once, at
`tasks[<i>].trigger` of its first task in config order, with the shortest cycle through
that task; other cycles of the group are not named. Cycles span files, so
`lintTasks(tasks, all)` takes the whole config: `oa validate agent.yaml` and the core's
`activate()` pass every loaded task, while `oa validate tasks.yaml` sees one file.

A run cap set twice (`lintBudgets`): a task whose action is not a `sequence` and that
sets both its own `budget.max_usd` and the action's (`llm`, `decide`, `agent`, `chat`;
a `chat` action's `daily_usd` does not count) is reported at `tasks[<i>].budget`. Both
bind the same calls and the smaller applies, so one is redundant; the message gives the
cap that applies and says to keep the action's. A sequence is left alone: there the
task's binds every step and a step's only its own calls
([run budgets](model-actions.md#run-budgets)).

Roots (`lintRoots`): each linted expression's roots (`expressionRoots` in
`expr/template.ts`: the identifiers read from the scope itself, not those after a `.`, a
`|`, a projection, a filter's condition or inside `&expr`) are compared with what its
position provides, and one outside it is reported, since it reads as null at run time.
A trigger filter and the bare part of a `wait` filter see the event's fields; an
action's templates `{event, state, secrets, env, run}`, plus `steps` in a sequence's
steps (their `when` too) and `result` in an `agent`'s `post` gates; `emit` and
`state_updates` `{event, result, state, env, run}`, plus `item` in `dedup_key` and
`payload` of a rule with `each`. In an action only the fields its runner renders are
checked (`RENDERED`: an `llm`'s `output_schema` is sent as written). `expressionRoots`
skips `&expr`, which reads each element; `collectRefs` still collects `secrets` there,
since `map(&secrets.x, [@])` reads the scope. A leading `@.` is dropped (`@.event.id` has the root `event`); any other
`@`, and the implicit scope of a top-level `*`, `[*]` or `[0]`, outside `&expr` and filters lands in `wholeScope`, which `wait` refuses. These are the scopes the executor, `sequence.ts` and
`agent.ts` build (`withScope`); a new scope key or position changes the tables at the
top of `lint.ts`. The hint names the nearest known name (exact, or within an edit distance
of a third of the root's length, at most 2) and where that name exists: `steps` in `emit`
points at `result.steps[0]`, `event` in a filter at `payload`, `payload` in a template
at `event.payload`, and where `result` is in scope too (`emit`, `state_updates`, a post
gate) at `event.payload.x` or `result.x`. The user page's table of what each field is
evaluated over is [`../tasks/templates.md`](../tasks/templates.md#what-each-field-reads);
a new position or scope key changes it with the tables in `lint.ts`. Fields named like a literal (`true`, `"1"`) are left to
`lintJmespath`.

`lintJmespath` (`expr/jmespath.ts`) walks the jmespath.js AST (every node that holds a
sub-expression, `KeyValuePair.value` included) for a comparison with a bare
`true`/`false`/`null` (a `Field`, which reads as null), a double-quoted `"true"`/
`"false"`/`"null"`/number (a `Field` too; the message offers the string), and an ordering
comparison with a quoted number (the spec orders numbers only; jmespath.js 0.16 coerces,
so it works by accident until the field is a string). Equality with a quoted number is
not flagged: it is right for a string field. Operands are echoed as written: the lexer's
tokens are lined up with the AST so each field and literal keeps its source text.

`parseJmespath` caches each expression's parse (AST or message), so the schema's
`validateJmespath`, the template compiler, `compileFilter` and the lint parse it once.
Its message appends a backtick hint to the parser's `Invalid token (Number)` error,
quoting the number from the source (the lexer keeps only the integer part of `100.5`).

What validation cannot see: a secret's existence (resolved at run time; a missing one
fails the run non-retryably), a connector's own `config` schema (the connector validates
it at start and exits 1), whether a `transport: acp` connector really speaks ACP.

## Display names

`display_name` on a task and the top-level `events: [{type, display_name}]` of a tasks file
(`config/display-name.ts`, `EventName` in `schema.ts`) are labels: nothing matches, routes,
dedups or is stored by them. Event types are named in their own list because no `emit` rule
owns a type: connectors, chat and `oa emit` publish them too. `loadTasks` merges the lists;
`CompiledConfig.eventNames` carries them.

A task's display name must differ from every other task's name and display name after NFKC
and lower-casing (`nameClashes()`, in the file and across files), and holds no
`unsafeCodePoint`: the chat's confirmation question shows it alone, so it must name exactly
one task. Readers: `bus/pause.ts` (`TaskEntry`), `ctx.inspect`, `chatControl.startable()`
and the confirmation question
([`chat-action.md`](chat-action.md#display-names)).

## Older field names

`config/aliases.ts` holds every older name of a task field, one table per position
(`TRIGGER_ALIASES`, `ACTION_ALIASES` by action kind, `POST_GATE_ALIASES`). An older name
is read until 1.0 as exactly its new name; the user page mirrors this table in
[`../reference/task.md`](../reference/task.md#older-field-names).

| Older name | Name | Where |
|---|---|---|
| `type_any` | `type` (a string or a non-empty list) | an event trigger |
| `shell` | `cmd` | an `agent` action's `post` gate |
| `input` | `prompt` | an `llm` action |
| `result.schema` | `output_schema` (a path, or an inline object) | an `agent` action |

- **Parsing.** `Task` is a `z.preprocess` of `normaliseTask` over `TaskShape`: each older
  name is moved to its new name before the schema sees it, so the schema, the runners and
  the rest of the core know only the new names. Both names in one place is an issue at the
  older one (`aliasConflict`). An event trigger's `type` comes out of the schema as a list
  whatever was written (`EventTrigger`'s `transform`), and `typePath` gives the issue path
  of a pattern as written (`type` when it is the only one).
- **Idempotent.** A normalised value passes the normalisers unchanged, so parsing what the
  schema returned yields it again. The executor runs what a run pinned (`runs.config`)
  through `pinnedTask`, and each runner parses its action through `currentAction`, so a run
  pinned by an older build under older names still runs.
- **Warnings.** `parseTasks` lists each use in the raw document (`tasksFileAliases`) as
  `LoadResult.aliases`, located like any issue; `oa validate` adds them to the file's
  warnings and `activate()` logs them as `core.config_warning`, once per load or reload.
  A schema issue inside a value given under an older name is reported at the older name
  (`asWritten` in `load.ts`), so its path and line match the text.
- **Comparing.** `oa diff` compares the parsed trees, so an older name and its new name
  are no change.

A new older name is one row in its table here, in `aliases.ts` and on the user page.

## Comparing two configurations

`oa diff <old> <new>` (`packages/cli/src/commands/diff.ts`) prints what changed between
two configuration trees for a person who approves a change an agent may have written; the
user-facing contract (output, levels, exit codes) is in
[`../reference/cli.md`](../reference/cli.md#oa-diff-old-new-options). Both trees are
untrusted input. The failure to fear is a widened permission that the output leaves out
or makes look harmless; every rule below serves that.

- **Loading** (`loadConfigTree`, `config/compare-tree.ts`). A tree is the directory of
  its `agent.yaml`. Before `checkConfigFile` runs, every path the validator would parse
  (`agent.yaml`, each `tasks` and `connectors` entry, then each file they expand to) must
  lie inside the tree by its real path and must not be the tree's `file` secrets file or
  lie in its `systemd-credentials` directory; otherwise the side fails with
  `<path>: leads out of <root>: not followed` or `the secrets of this configuration: not
  read`, before anything reads it. The listed paths are checked before they are expanded,
  so a directory that leads out is not even listed. Then `checkConfigFile` validates the
  whole tree, and a failing check fails the side with its `formatCheck` lines (exit 1).
  The one read outside the tree left is a chat skill directory written as an outside
  path, which the validator reads by the daemon's own skill rules.
- **Inventory** (`inventoryTree`). Every entry under the real root by `lstat`: a symlink
  is recorded with its target and whether it resolves outside, never followed; a regular
  file is opened with `O_NOFOLLOW | O_NONBLOCK`, checked to be a regular file, hashed
  whole as a stream (SHA-256) and recorded with its executable bit; a directory that
  cannot be listed is `unreadable`; anything else is `other`. `.git` and each tree's own
  runtime paths (`runtimePaths`: the database with its journals, the socket,
  `<socket>.net`, `work_dir`, the secrets file, the credentials directory) are skipped in
  that tree only and listed in `not_compared` with the tree that has them. At most 20000
  entries per tree; past that a `tree.limit` change says the rest is not compared.
- **Matching** (`compareConfigTrees`, `config/compare.ts`). Tasks and connectors are
  matched by name, so a moved tasks file, an inline manifest moved to a file and a
  changed comment are not changes. Every string of both configurations passes
  `normalizer`, which replaces the tree's own directory (as written and as its real path)
  with `<tree>`, so two copies in different directories compare equal. `agent.yaml` is
  compared as the schema returns it (`AgentFile`), paths as written.
- **Tasks by capability** (`config/compare-facts.ts`). `profileTask` turns each step of a
  task, with `defaults` applied, into a `StepProfile`: its effective fields, its facts and
  the secrets it sends with their destination. Facts say what a step allows: per `shell`
  step the sandbox backend, writable and read-only binds (the `cwd` included), network
  and extra arguments (`--unshare-*` are guards); per `agent` step its connector, tool
  kinds, `bash_allow` entries, `unasked_execute`, each `mcp_servers` op expanded through
  the manifest (an op of `EXPLICIT_GRANT_OPS` only when the grant names it), the worktree
  and each `post` gate; each connector op; each `ask` without `tap_only`; each wait; each
  file a model reads. The trigger's facts are the task's: its event types and whether a
  filter guards it. `compareTask` pairs the steps (`pairSteps`: equal steps first, then
  by kind, position and connector), so a step that only moved is silent and a power that
  moves to another step shows on that step. `compareFacts` reports uncovered new grants
  as widened, lost grants as narrowed, guards the other way round, and settings paired by
  slot as changed and needing reading. A fact may be covered by a broader one in the
  other tree (`coveredBy`): a `bash_allow` entry through `commandAllowed`, an event type
  through the daemon's pattern matching, a sandbox fact by `sandbox: none`. A `post` gate
  added, changed or removed is widened: it runs unsandboxed over what the agent wrote,
  and a removed one is a lost check. An agent step moved to another connector is one
  line, widened when `compareSandbox` of the two manifests widens. In `compareSandbox` an
  entry added to `network.allow` or `network.allow_private` widens and a removed one
  narrows; an entry moved from `allow` to `allow_private` widens (its name now reaches
  private addresses) and one moved back only narrows. New or looser
  `trigger.params` of a task chat can start are widened. Limits and the task's budget,
  timeout and retries are caps. A new task or step is shown in full.
- **The floor** (`diffLeaves`, `floorLines`). After the lines above, every changed leaf of
  a task, a manifest or `agent.yaml` that no line claims gets a line of its own with the
  old and new value, masked, marked `needs_reading`. A line claims a leaf through its
  internal `shows` paths; a fact that a broader one covers claims nothing. So a field
  this build does not judge still shows its value. `no change in what it can do` is left
  only for a task whose steps are equal as a whole and only reordered.
  `compare-leaves.test.ts` changes each leaf of a tree that uses every action kind and
  manifest field (`docs/examples` plus `packages/core/test/fixtures/compare-coverage`) and
  requires its new value in the output; a second test fails when the task or manifest
  schema has a field that tree does not use.
- **What a change may carry.** Values pass `compare-mask.ts` before they are shown, best
  effort: URL user info, query values and tokens in a URL path, the values of flags,
  variables and headers whose names look like a credential, the password flags of known
  commands (also inside a `sh -c` string), `--setenv` values and well-known token shapes
  become `***`. Only the literal runs of a text are masked: `$(…)`, backticks, `$VAR` and
  redirections stay, so masking never hides what a command does. A `${…}` template stays.
  A secret is reported by name and by each destination that references it: a step of a
  task with its position, a `post` gate, a connector, a provider (`secretRefs`).
  `${env.X}` with the secrets prefix counts as a secret. A reference that goes away is
  changed, never narrowed.
- **What cannot be ordered.** A connector `exec`, any `extra_args` but `--unshare-*`, the
  `secrets` section, a provider `base_url` host, `approvers` and `allowed_chat_ids`
  changes, the webhook's listen address beyond loopback and a route's weaker `verify`,
  more `emits`, a reference outside the tree or into a runtime path, an `acp`
  connector that lost its sandbox, and a tool kind an `acp` manifest's
  `session.without` no longer names are widened: the policy still refuses that kind,
  but a call of it the agent makes without asking has run before the check fails the
  run (`compareSessionWithout`; a kind it now names is narrowed, a changed entry is left
  to the floor). A changed filter, command, prompt, `emit`
  or `state_updates` is changed with `needs_reading`, which sorts first among the changed
  lines.
- **Files** (`compareFiles`). Every file the configuration names (prompt, schema, skill,
  a script or file a `shell` command names, also inside a `sh -c` string, a program a
  manifest `exec` runs) is compared by the
  content the daemon would read, following links inside the tree, by the path as
  written. A new link is reported, an unreadable file is `not compared`, never equal,
  and a runtime path of the new tree that now covers a configured file is widened; one
  the old tree referred to as well is only listed as `not compared`.
- **Chat** (`config/compare-chat.ts`). `CHAT_PERMISSIONS` holds one row per effect, each
  naming the action fields it covers: `tasks` (the set `chatStartVerdict` admits over the
  tree's tasks, so a new task an old pattern matches is widened), `events` (a pattern no
  old one covers), the reach (`chatReach`: tasks whose trigger an event of chat origin
  can match, hop by hop through what each reached run publishes, and tasks whose waits it
  can end; never past `chat: false` or into a `chat` task; filters not judged),
  `inspect`, `tools` (absent: `CHAT_TOOL_NAMES`) and `confirm` (tasks `run_task` starts
  without a tap; a task under `confirm` is reached only through events the routing
  publishes, since `emit_event` refuses one that would start it). `CHAT_SETTINGS` has one row per setting, with its default from
  `defaults.chat` (`confirm_timeout`: `CONFIRM_TIMEOUT`); `system` needs reading. A new
  permission field gets one more row; a new setting joins `CHAT_SETTINGS`. A field in
  neither is reported as `chat.field`, changed and not classified, with its old and new
  value, so a field this build does not know is never left out.
- **Output.** Every name, path or value from a tree goes through `quote`
  (`config/compare-format.ts`): double quotes, never cut, and every control, line-separator, bidi or other format character escaped
  (`escapeText` in `text-escape.ts`), so no tree content can start a line or pass for the
  command's words. `--json` goes through `escapeJson`, which writes the same characters
  as `\u` escapes. Validator lines on stderr pass `escapeText` without quoting. Nothing
  is cut: no value, list or command, so a change at the end of a long value cannot fall
  off. A pair with a side longer than `LONG_CHARS` goes through `showPair`: a Myers diff over
  code points (`diffChars`) shows each differing stretch with 40 characters of context
  and counts the equal text between as `… N equal characters …`, outside the quotes;
  past 2000 edits both values are shown whole. A new task or step is printed whole after
  `in full:`, and a step text over 200 characters before it becomes a pointer. The one
  limit on length is `--max-chars`.
  `sortChanges` orders by level (widened, changed, narrowed), `needs_reading`, section,
  subject and `KIND_ORDER`, and fixes the key order of each change, so the same trees
  give the same output. `--max-chars` keeps the summary and whole lines in that order
  and ends with a line that counts, by level, what it left out.

Tests: `packages/cli/src/commands/diff.test.ts` (two temporary trees per case, one case
per kind of change, and a list of mutations of one tree, none of which may print `no
changes`), `packages/core/src/config/compare-chat.test.ts` (fields the schema does not
know yet, `confirm`, the reach, quoting), `compare-mask.test.ts` and
`compare-leaves.test.ts` (the floor, above, and each free-text leaf changed at both ends
of a value over 2000 characters).

## Reload

`daemon.reload()` (`daemon.ts`), on SIGHUP or `POST /v1/reload`, re-reads `agent.yaml`,
the manifests and the tasks files and applies them together or not at all. `main.ts`
listens for SIGHUP before `startDaemon`, so a SIGHUP during startup does not end the
process: `listenForReload` (`reload-signal.ts`) remembers it and reloads once when the
daemon is up.

1. `agent.yaml` invalid: `ok: false`, that file listed, nothing changes
   (`daemon.reload_invalid`, one error line per issue with `file`, `path`, `issue`, so a
   SIGHUP reload explains itself in the journal: `logConfigIssues` in `core.ts`).
2. `db`, `socket` or `secrets` changed (`FIXED_KEYS`): reported in `restart_required`
   and logged `daemon.reload_needs_restart`; the running values stay.
3. Manifests invalid: `ok: false` with every file listed, nothing changes
   (`daemon.reload_invalid`, per issue).
4. `core.reload()` loads and cross-checks the tasks files; invalid → `core.config_invalid`
   per issue and nothing changes; valid → the executor is held (`Executor.hold()`, no run
   starts and no retry takes a worker), the steps that wait on processes run first
   (`supervisor.configure`, `supervisor.apply`, the pollers), then every other seam and
   the tasks and cron jobs switch in one synchronous step (`switchTo`), and the hold is
   released before the bwrap probe (`core.config_reloaded`). Runs queued meanwhile start
   under the new config; the hold lasts as long as `apply` waits for kills and spawns
   (up to the ACP `initialize` timeout or the MCP connect timeout for one that hangs).
   A connector that fails to spawn does not throw (the supervisor marks it `down` and
   retries), so the reload applies. A throw in the process steps puts the previous agent defaults, connectors and pollers
   back (`core.reload_undo_failed` if that throws too), logs `core.reload_failed`,
   counts `result="failed"` and returns `ok: false` with `error`; nothing else was
   touched (#77). After a reload that applied, the log level is re-applied (`--log-level` keeps
   winning over the file), the metrics endpoint is moved to `metrics.listen` and
   `daemon.reloaded` logged.

A run in flight finishes under the task definition it started with, also across waits,
retries and restarts (`runs.config`); the executor's defaults (`timeout`, `retry`,
`sandbox`) apply whenever it next starts or resumes. Reloads are serialised.
The report (`ReloadReport`) is what `POST /v1/reload` returns, always with status 200.

The `configure()` seams, and what each one takes:

| Component | Seam | Settings |
|---|---|---|
| `LlmService` (`llm/service.ts`) | `configure` | `providers`, `pricing`, `defaults.llm`, `defaults.decide`, `defaults.chat` (read by the `chat` runner as `ctx.llm.chatDefaults` and by the executor for a chat task's timeout), `defaults.agent.budget`, `budgets.daily_usd` |
| `BatchPoller` (`llm/batches.ts`) | `configure` | `batches.poll` (rearms the timer) |
| `Executor` (`executor/executor.ts`) | `configure` | `workers`, `defaults.timeout`, `defaults.retry`, `defaults.sandbox`, `shutdown.grace` |
| `Dispatcher` (`bus/dispatcher.ts`) | `configure` | `limits.max_event_depth`, `limits.max_runs_per_chain` |
| `ConnectorSupervisor` (`connectors/supervisor.ts`) | `configure`, `apply` | `defaults.agent` (`work_dir` changed restarts every sandboxed acp connector); `apply` adds, removes and respawns connectors by manifest key, and logs `connector.unit_restart_needed` for a changed `managed_by: systemd` manifest without ops |
| pollers (`core.ts`) | swapped | every `builtin: poller` manifest is rebuilt |
| `Retention` (`retention.ts`) | `configure` | the six durations and `work_dir`; the timer is rearmed only when the interval changed |
| scheduler (`scheduler/cron.ts`) | rearmed | every cron task from scratch |
| logger (`daemon.ts`, `Daemon.log`) | `setLevel` | `log.level`; `main.ts` writes its signal lines through `Daemon.log` and hands the systemd notifier a logger that forwards to it once the daemon is up, so no second logger keeps the start level |
| `MetricsServer` (`api/metrics-server.ts`) | `configure` | `metrics.listen`: the same address keeps the listener; a new one is bound before the old closes, except when the old listener holds the same port and the new host is refused for it (`EADDRINUSE`, on Linux), where the old one closes first and comes back on its port if the bind still fails (`metrics.restore_failed` if it cannot); after `close()` (daemon stop) a late reload opens nothing; a failed bind rejects and keeps the old one, which `daemon.reload()` logs as `metrics.listen_failed` without failing the reload (at start it fails the start) |

Invariant: a setting from `agent.yaml` is read through one of these seams, never copied
into a constructor and forgotten. Adding a key means adding it to a seam and to the
reload tests. `core.reload.test.ts` starts the core with one value, reloads with another
and shows the component behaving by the new one. It also shows that a reload failing
after validation leaves the old value in place. It covers `workers`, the two `limits`,
`defaults.llm` and `retention.events`; the other keys have no test there yet. A key that
genuinely cannot change at run time joins `FIXED_KEYS` and is documented as restart-only.

## Where the schemas feed other things

The same zod objects validate configuration and build the structured-output format of
an `llm` action (`output_schema`, inline or read from its file, is handed to the
adapters as JSON Schema), the `output_schema` of an `agent` action is read as JSON Schema
into zod with `fromJSONSchema` (`actions/agent-result.ts`), and the manifest schema's effective
`transport` and `emits` are filled in by `parseManifest` so the rest of the core never
sees an unset transport.
