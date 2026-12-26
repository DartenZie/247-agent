# Task field reference

Condensed from `docs/reference/task.md`, `docs/tasks/` and the zod schema in
`packages/core/src/config/schema.ts`. The schema is strict: unknown keys are rejected.

## Tasks file

<!-- check: skip -->
```yaml
tasks:
  - name: fetch_email                 # [a-z][a-z0-9_]*, unique across all tasks files
    display_name: Mail check          # optional, what people call it: a chat assistant and its confirm question say this, not the name; 80 chars, unique
    description: Fetches new mail.    # optional, up to 500 chars; oa tasks ls, the API, a chat's list_tasks
    trigger: { ... }                  # exactly one, see below
    action: { ... }                   # exactly one, see below
    concurrency: 1                    # runs of this task at once (default 1)
    timeout: 15m                      # per attempt of active work; `waiting` does not count
    retry: { attempts: 3, backoff: exponential, base: 30s, max: 1h }
    state_updates: { email.last_uid: "${result.last_uid}" }   # after success only
    emit: [ ... ]                     # routing, see below
    budget: { max_usd: 0.5 }          # per run, every model call of every step; on a single model action set the action's budget instead
    chat: false                       # never started or resumed by anything a chat conversation set off (default true)
events:                               # optional: what people call event types, whoever publishes them
  - { type: email.received, display_name: New mail }   # concrete types, each once across all tasks files
```

Defaults for `timeout` and `retry` come from `defaults:` in `agent.yaml`
(`15m` and one attempt unless configured).

## Triggers

| kind | fields | behaviour |
|---|---|---|
| `cron` | `schedule` (cron with 5, 6 or 7 fields: optional seconds first, optional year last; 6 and 7 fields fire on seconds), `tz` (IANA name, optional), `overlap: skip\|allow` (default `skip`), `missed: skip\|run_once` (default `skip`) | Each tick publishes `cron.tick` with `payload: {task, scheduled_at}` and `dedup_key: cron:<task>:<scheduled_at>`. One run per tick; skipped while a run is queued/running/waiting unless `overlap: allow`. Ticks missed while the daemon was down publish one `cron.missed` `{task, missed, first_missed, last_missed, run}` at startup; with `missed: run_once` the task also gets one `cron.tick` for `last_missed` with `catch_up: true`. |
| `event` | `type`: one pattern or a list `[...]`; optional `filter` (JMESPath over the whole event) | One run per matching event. `*` in a type pattern matches exactly one dot-separated segment. A filter that throws counts as no match and is logged. |
| `manual` | optional `params`: a map from name to `{type, required, default, enum, description}`; `type` is `string` (default), `number`, `integer`, `boolean`, `object` or `array` | Only `oa run <task>`. With `params`, the daemon refuses a run whose payload misses a required param, has a wrong type or value, or has an undeclared key; it fills defaults and converts strings (`oa run t -p age=36`). |

Any task, whatever its trigger, can be started with `oa run <task>`; that publishes a
`manual.run` event and bypasses filters and cron overlap.

The event a task sees:

```json
{ "id": "evt_…", "type": "email.received", "source": "email",
  "ts": "2026-09-19T10:00:00Z", "correlation_id": "cor_…",
  "parent_id": "evt_…", "dedup_key": "email:<msg-id>", "depth": 0,
  "origin": null, "payload": { ... } }
```

`origin` is `chat:<task>` when the causal chain began in that `chat` task, else `null`;
it is inherited from the parent and only the daemon sets it. A run that a chat-origin
event resumed from a `wait` publishes with that origin from then on. A task with `chat: false`
starts no run from an event with an origin, `oa run` from a chat tool included, and such
an event does not end one of its waits; the daemon publishes `chat.refused` (`source:
core`, a child of the refused event, payload `{task, event_id, event_type, origin,
run_id}`) instead. A mail that is answered, a state key another task reads, `oa emit`
from a shell step, `loop.detected` and `budget.exceeded` carry no origin, so give the
task at the end of such a path `chat: false` too. The veto stops events, not the steps
of a run chat resumed: a task whose steps after a `wait` act needs `chat: false` itself.

`source` is a connector name, `scheduler`, `manual`, or `task:<name>`. Events deeper
than `limits.max_event_depth` (default 32) in a causal chain, or in a chain that already
started `limits.max_runs_per_chain` runs (default 1000, `each` items included), start no
run (they still end a matching `wait`); the first such drop publishes `loop.detected`
(`source: core`, payload `{reason, limit, root_event_id, correlation_id, event_id,
event_type, depth}`) once per chain. `oa validate` warns about trigger/emit cycles
between tasks.

## Actions

### `shell`

```yaml
action:
  kind: shell
  cmd: ["lftp", "-e", "mirror -R --delete dist/ /public_html; quit", "sftp://ftp.example.com"]
  cwd: /var/lib/247-agent/repos/site      # optional, templated
  env: { LFTP_PASSWORD: "${secrets.ftp_pass}" }   # values must render to strings
  stdin: ${event.payload}                 # optional; non-strings sent as JSON
  result: text_stdout                     # default | json_stdout | exit_code
  sandbox: bwrap                          # none (default) | bwrap | { backend: bwrap, ro_binds, rw_binds, extra_args }
```

- `cmd` is argv. No shell unless you spell out `["bash", "-c", "…"]`.
- `text_stdout`: stdout as a string; non-zero exit fails the run (stderr tail in the error).
- `json_stdout`: stdout parsed as JSON (invalid JSON fails the run).
- `exit_code`: the exit code as a number; a non-zero exit is a result, not a failure.
- Runs as the service user; `user:` is not supported.
- `sandbox: bwrap` runs the command in bubblewrap: own pid namespace, OS and install
  read-only, private `/tmp`, `cwd` the only writable path (none: runs in `/tmp`), env
  cleared to the action's `env` + `PATH`/`HOME`/`LANG`, no core socket, no database or
  config directory, no other process's environment.
  `ro_binds`/`rw_binds` add host paths at the same location, `extra_args` raw bwrap flags
  (`--unshare-net`). Default from `defaults.sandbox` in `agent.yaml`; `none` opts out.
  Use it for steps that run untrusted code (builds, tests, anything an agent produced);
  leave publishing steps that hold secrets and need the network unsandboxed.

### `connector`

```yaml
action:
  kind: connector
  connector: email            # manifest name, [a-z][a-z0-9_-]*
  op: fetch_new               # an MCP tool the manifest's `ops` allows ([] = any)
  args: { folder: INBOX, since_uid: "${state.email.last_uid}" }
  timeout: 60s                # default 60s
```

Result: the tool's `structuredContent`, else its text parsed as JSON when it is JSON.
An op outside the allowlist or an `isError` result fails without retry; a connector
that is down fails with retry; one that is still starting is waited for within `timeout`, 30 s at most.

### `wait`

```yaml
action:
  kind: wait
  for:
    type: chat.reply                                     # type pattern, `*` = one segment
    filter: "payload.correlation_id == '${event.correlation_id}'"
  timeout: 24h
  on_timeout: fail            # default | succeed → result {timed_out: true}
```

`for.filter` is rendered as a template first (so `${event…}` is the waiting run's own
trigger event), then evaluated as JMESPath over every incoming event. Each value lands
in the expression as data, so a quote or JMESPath in it cannot break or widen the
filter. `secrets` are refused in `for.filter`. Events that
arrived between the trigger and the wait being armed are checked too. The run sits in
`waiting`, survives restarts, and its result is the matched event. A wait timeout fails
without retry.

### `sequence`

```yaml
action:
  kind: sequence
  steps:
    - { kind: connector, connector: chat, op: ask, args: { text: "Approve?", correlation_id: "${event.correlation_id}" } }
    - { kind: wait, for: { type: chat.reply, filter: "payload.correlation_id == '${event.correlation_id}'" }, timeout: 24h }
    - { kind: shell, when: "steps[1].payload.approved == `true`", cmd: [git, push, origin, "HEAD:main"] }
```

Steps are `shell`, `connector`, `wait`, `llm`, `decide` or `agent` (at most one
`agent`), each with an optional `when` (bare JMESPath over the scope). A model step is
budgeted against the whole run: the task's `budget.max_usd` binds every step, a step's
own binds only that step's calls but counts what earlier steps spent. `steps[i]` is the result of step i (`null` if skipped) for later
templates and `when`s. The run result is `{steps: [...]}`. A `wait` step checkpoints
the sequence; after a restart or retry it resumes there. Use a sequence only for
tightly coupled steps; anything another workflow might observe should be its own task
and event.

### `llm`, `decide` and `agent`

`llm` (one model call, JSON out) and `decide` (typed questions to a classification-only
model, probabilities back) run through the budgeted `ctx.llm` port; `agent` opens one
session on an ACP agent connector in a fresh workspace and ends in a `RESULT.json`
(`status: done | blocked`). A `decide` result is the answers map
(`result.<question>.choice`, `.confidence`, `.noul`, `.score`), so `emit.when` is where
the threshold lives. Full shapes and design rules in the `247-agent-model-actions`
skill.

### `chat`

```yaml
- name: assistant
  trigger: { kind: event, type: [chat.message, task.backup.succeeded, task.backup.failed] }   # never chat.sent or chat.reply
  concurrency: 1                                 # required
  retry: { attempts: 3, base: 5s }               # at least 2, so a turn cut by a restart finishes
  action:
    kind: chat
    connector: chat                              # one connector, or every chat when none is named chat; needs send; typing, questions, answer and emit_sent: true recommended
    system_file: prompts/assistant.md            # static; no ${…} anywhere in the action
    tasks: [backup]                              # run_task, cancel_run; none by default; exact names preferred
    events: [site.replay_requested]              # emit_event; never task.*, chat.*, manual.*, cron.* …
    wait: 10s                                    # run_task waits this long for the outcome, at most 2m
    confirm: [backup]                            # these start only after a person taps Start; connector needs ask
    confirm_timeout: 5m                          # the question's wait for the tap, 10s..30m; nothing starts after it
    skills: [skills/backups]                     # dirs with SKILL.md (name, description), loaded on demand
```

One turn per `chat.message`: the run holds the conversation (connector + `chat_id`),
waits `debounce`, reads the chat, and answers through a budgeted tool loop. Messages a
turn already read end their own runs with `reply: null` and `absorbed_by`; a message
whose `message_id` the conversation already holds (a replay, also after `oa chat reset`)
ends its run with `reply: null` and `duplicate`, unanswered. Model,
effort, budgets (`budget.max_usd` per turn, `budget.daily_usd` per task), the window and
its summary (`context.max_tokens`, `compact_at`, `keep_recent`, `idle`, `summary_model`)
and the fixed `messages` (budget, failure, refusal, cut) default from `defaults.chat`. A
message the trigger `filter` leaves out is context marked `to_assistant: false`; a
`chat.message` a task emits is the daemon's and opens no turn. Replay with `oa emit
chat.message`; `oa run` is refused. Any other trigger type opens an event turn that
reports the event and cannot act; a chat task's own outcomes and what an event turn
causes, or what follows from a `chat.sent`, start no chat task. Only a person's message
turn may use `run_task`, `emit_event`, `cancel_run`, checked in code against
`tasks`/`events`, `chat: false`, pauses, and `params` (no payload for a task without
them); a task in `confirm` starts only after a person taps Start on the tap-only
question `run_task` posts, every check runs again after the tap, and `emit_event`
publishes no event whose trigger and filter would start it (a task chat starts without
a tap can still start it through its own events: `chat: false` closes every path); an
emitted event also ends matching waits. In such a turn `answer_question` answers an open
question for the one person who wrote, from the chat (approvers, `tap_only`, exact
option, no forward, never when the `chat.reply` would start or resume a `chat: false`
task or start one under `confirm`: it carries chat's origin), as a tap would. A `filter` must hold for every trigger
type (`type != 'chat.message' || …`). Its `emit` events and tool effects
carry origin `chat:<task>`. Not a sequence step. `tools` lists the tools it may use (default all, `[]` none; an unknown
name fails validation); `inspect` lists the task name patterns its read tools see
(default all). See `docs/tasks/chat.md`.

## Routing: `emit`

```yaml
emit:
  - type: email.received
    each: ${result.emails}              # single ${…} rendering to an array; one event per `item`
    dedup_key: "email:${item.message_id}"
    payload: ${item}
  - type: email.classified
    when: "result.kind != 'ignore'"     # JMESPath over {event, result, state, env, run}
    payload: { kind: "${result.kind}", summary: "${result.summary}", email: "${event.payload}" }
```

- Automatic events: `task.<name>.succeeded` (payload
  `{run_id, task, result}`; also after a `blocked` agent result or a skipped step) and `task.<name>.failed`
  (payload `{run_id, task, error, attempt}`, once, after the last retry attempt).
- Emitted events carry `source: task:<name>` and `parent_id` = the trigger event. A
  rule without `each` inherits the trigger's `correlation_id`; each item of an `each`
  rule gets a new one, so a gate keyed on `${event.correlation_id}` answers one item.
- Rendering happens before anything is written; a rule that cannot render fails the
  run (no retry) and nothing is emitted.
- No `secrets` in `emit` or `state_updates`.

## `state_updates`

`<namespace>.<key>: <value or template>`, written after success in the same transaction
as the emitted events. Read back as `${state.<namespace>.<key>}` (a snapshot at run
start). Connectors use the same store under their own name via the API. A namespace
`chat_notes_*` holds a chat assistant's notes: `oa validate` refuses `state_updates`
there.

## Retry semantics

`retry: { attempts, backoff: fixed|exponential, base, max }`. Attempts belong to one
run; the run stays `running` between attempts. Retried: timeouts, connector down.
Not retried: wait timeout, missing secret, unknown connector, `isError` op result,
unrenderable `emit`. After the last attempt the run is `failed` and the event is not
redelivered.
