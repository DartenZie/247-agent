# Task

The envelope every task shares, the grammars the fields use, and what `oa validate`
checks on a tasks file. The fields of each action are on the action's page under
[Tasks](../tasks/index.md).

## The envelope

A tasks file is a `tasks` list and, optionally, an [`events`](#display-names) list.
Unknown keys are rejected.

```yaml
tasks:
  - name: fetch_email                 # [a-z][a-z0-9_]*, unique across every tasks file
    display_name: Mail check
    description: Fetches new mail every two minutes.
    trigger: { kind: cron, schedule: "*/2 * * * *" }
    action: { kind: connector, connector: email, op: fetch_new }
    concurrency: 1
    timeout: 15m
    retry: { attempts: 3, backoff: exponential, base: 30s, max: 1h }
    budget: { max_usd: 0.5 }
    state_updates: { email.last_uid: "${result.last_uid}" }
    emit:
      - type: email.received
        each: ${result.emails}
        dedup_key: "email:${item.message_id}"
        payload: ${item}
```

| Field | Meaning | Default |
|---|---|---|
| `name` | The task's name: `[a-z][a-z0-9_]*`, unique across all tasks files. It appears in the automatic `task.<name>.succeeded` and `task.<name>.failed` events, in run records and in logs. | required |
| `display_name` | What people call the task: see [Display names](#display-names). | none |
| `description` | What the task does, in a sentence or two, up to 500 characters. `oa tasks ls` and `GET /v1/tasks` show it, and a [`chat`](../tasks/chat.md) assistant reads it when it lists the tasks. | none |
| `trigger` | `{ kind: cron }`, `{ kind: event }` or `{ kind: manual }`. See [Triggers](../tasks/triggers.md). | required |
| `action` | One of [`shell`](../tasks/shell.md), [`connector`](../tasks/connector.md), [`wait`](../tasks/wait.md), [`sequence`](../tasks/sequence.md), [`llm`](../tasks/llm.md), [`decide`](../tasks/decide.md), [`agent`](../tasks/agent.md) or [`chat`](../tasks/chat.md). Templates in the action may use `secrets.<name>`. | required |
| `concurrency` | Runs of this task executing at the same time. The daemon's `workers` cap applies on top. | `1` |
| `timeout` | Wall-clock limit per attempt of active work. Time spent `waiting` does not count. When it expires the attempt is aborted and retried if `retry` allows. | `defaults.timeout`, normally `15m`; for a `chat` task `defaults.chat.timeout`, normally `5m` |
| `retry.attempts` | Attempts a run may make, 1 to 100. Attempts belong to one run; `task.<name>.failed` is published once, after the last. | `1` |
| `retry.backoff` | `fixed` waits `base` between attempts; `exponential` doubles `base` on each attempt, capped at `max`. A run that waits between attempts counts toward `concurrency` but leaves its worker free for other tasks. | `exponential` |
| `retry.base` | The first wait between attempts. | `30s` |
| `retry.max` | The longest wait between attempts. | `1h` |
| `budget.max_usd` | The most a run may spend on models, summed over all its attempts. | none |
| `emit` | Rules turning the result into events. See [Routing](../tasks/routing.md). Templates here may not use `secrets`. | none |
| `state_updates` | `<namespace>.<key>: value`, each part `[a-z0-9_-]+`. Values are templates over the result. Written after a successful run, in the same transaction as the emitted events. Templates here may not use `secrets`. | none |
| `chat` | `false`: an event whose causal chain began in a `chat` task never starts a run of this task, a `manual.run` included, and never ends one of its waits. See [What chat can start](../concepts/security.md#what-chat-can-start). | `true` |

A task without `retry` uses `defaults.retry` from `agent.yaml`. A task with `retry`
replaces `defaults.retry` as a whole: each field the task leaves out takes the built-in
default in the table above, not the value in `agent.yaml`. For example,
`retry: { attempts: 5 }` waits `30s` before the second attempt, even when
`defaults.retry.base` is `1m`.

### Display names

A task's `name` and an event's type are ids: other parts of the configuration refer to
them. Give them a display name for people to read:

```yaml
tasks:
  - name: publish_site
    display_name: Website publishing
    trigger: { kind: event, type: website.update_requested }
    action: { kind: shell, cmd: [make, publish] }
events:
  - type: website.update_requested
    display_name: Website change request
```

A [`chat`](../tasks/chat.md#names-in-the-chat) assistant writes display names instead of
ids, and the question that [confirms a start](../tasks/chat.md#confirming-with-a-tap) shows
the task's. `oa tasks ls` and `GET /v1/tasks` show a task's display name beside its name.
Triggers, `emit`, commands and logs keep using the ids, so you can change a display name at
any time.

- A display name is one line of up to 80 characters, without control or invisible
  characters.
- A task's display name must differ from every other task's name and display name, in all
  tasks files, whatever the case.
- `events` names concrete event types, no patterns, each once in all tasks files. The
  type may come from anywhere: an `emit` rule, a connector, `oa emit`. An entry changes
  nothing about which events are published or accepted.

| Field of an `events` entry | Meaning | Default |
|---|---|---|
| `type` | the event type | required |
| `display_name` | what people call it | required |

### How budgets combine

Every per-run cap is checked against the run's total spend so far, all attempts and all
earlier steps included. The caps differ in which calls they bind:

| Cap | Binds | Use it for |
|---|---|---|
| the task's `budget.max_usd` | every model call of the run, in every step | a `sequence` as a whole |
| the action's `budget.max_usd` (`llm`, `decide`, `agent`, `chat`) | the calls of that action only; on `agent` and `chat` it replaces `defaults.agent.budget.max_usd` or `defaults.chat.budget.max_usd` | a single action, or one step of a `sequence` |
| `budgets.daily_usd` in `agent.yaml` | every model call of the day, across tasks | the daemon as a whole |

When a call is bound by the task's cap and the action's, the smaller applies. An `agent`
or `chat` action without a `budget.max_usd` of its own takes the default from
`agent.yaml` as its cap, and the smaller of that and the task's applies. On a task whose
action is not a `sequence` both caps bind every call, so set one: `oa validate` warns
when a task sets both, and the action's is the one to keep.

In a `sequence`, a step's `budget.max_usd` binds only that step's calls. What earlier
steps spent counts toward it, and later steps are not bound by it. With a task budget of
`$1.00` and an `llm` step capped at `$0.10`, that step is refused once the run has spent
`$0.10`, and the steps after it may spend up to `$1.00` in total. A `chat` action's
`budget.daily_usd` is a cap per UTC day of the task, not per run.

## Grammars

| What | Grammar | Examples |
|---|---|---|
| Duration | an integer and a unit: `ms`, `s`, `m`, `h`, `d`. The task `timeout`, `retry.base`, `retry.max` and a `connector` action's `timeout` are at most `24d`. The task `timeout` and a `connector` action's `timeout` are at least `1ms`. | `500ms`, `30s`, `15m`, `24h`, `7d` |
| Task name, provider name, `decide` question id | `[a-z][a-z0-9_]*` | `fetch_email`, `anthropic`, `kind` |
| Connector name | `[a-z][a-z0-9_-]*` | `email`, `github-prs` |
| State key | `<namespace>.<key>`, each part `[a-z0-9_-]+` | `email.last_uid` |
| Event type | dot-separated segments, each `[a-z0-9_-]+`, at most 8 | `email.received`, `task.publish_site.succeeded` |
| Event type pattern (triggers, `wait.for.type`) | an event type where a whole segment may be `*`, matching exactly one segment | `task.*.failed`, `email.*` |
| Secret name | `[a-zA-Z][a-zA-Z0-9_]*` | `ftp_pass`, `anthropic_api_key` |
| Cron schedule | 5, 6 or 7 space-separated fields (optional seconds first, optional year last), or a nickname such as `@hourly` | `*/2 * * * *`, `0 8 * * 1-5` |

An emitted event type, a manifest's `emits` entry and a poller's `event` take no
wildcard. Templates are `${ <JMESPath> }`; see [Templates](../tasks/templates.md).

## What `oa validate` checks on a tasks file

`oa validate <file>` needs no running daemon. On a tasks file alone it checks:

- The file parses as YAML and `tasks` is a non-empty list. No unknown key anywhere.
- A task has no `on_failure` key. To react to a failure, trigger another task on the
  `task.<name>.failed` event.
- Every name matches its grammar and is unique in the file. Validated from
  `agent.yaml`, names are also unique across all tasks files.
- Every display name follows the rules under [Display names](#display-names).
- Every duration, number and enumerated value is in range.
- A cron schedule parses, its time zone is known, and it fires at least once.
- An event trigger has `type`, every pattern is well-formed, and `filter` is valid JMESPath.
- A task does not trigger on its own `task.<name>.succeeded`, `task.<name>.failed` or
  `task.<name>.cancelled`.
- Every `${…}` template compiles. `secrets` appears only inside `action`, never in a
  `wait`'s `for.filter`, and only as `secrets.<name>`, never as a whole.
- Every `emit` type is concrete, `when` is valid JMESPath, and `each` is a single
  whole `${…}` template.
- Every `state_updates` key follows the grammar, and none is in a `chat_notes_*`
  namespace, which holds a [`chat`](../tasks/chat.md#notes) assistant's notes.
- A `sequence` has only `shell`, `connector`, `wait`, `llm`, `decide` and `agent`
  steps, at most one of them `agent`, each with valid `when`. The checks below for an
  `llm`, `decide` or `agent` action apply to such a step too.
- An `llm` action has `system` or `system_file` but not both, and no `${` in either.
- A `decide` action has at least one question, question ids follow the grammar, no
  question contains `${`, a `choice` has 2 to 255 labels, a `score` 2 to 10 levels.
- An `agent` action lists at least one tool kind, its `result.path` is relative and
  stays inside the workspace, `system_file` contains no `${`, and no connector appears
  twice in `mcp_servers`.
- A `chat` task has `concurrency: 1`, no `retry.attempts` below 2, and an event trigger
  that matches `chat.message` but not `chat.sent`; its action has `system` or
  `system_file` but not both, and no `${` anywhere; its `tools` names only tools the
  assistant has, each once; its `inspect` holds task name patterns. A `chat` action is
  not a `sequence` step.

Validated from `agent.yaml`, which follows every tasks file and manifest it names,
these checks are added:

- An `llm` or `decide` action has a provider and a model, through its own fields or
  `defaults`; the provider exists in `providers`.
- A `decide` action's provider is of type `openrouter`.
- `batch: true` is only on an `anthropic` provider.
- A `chat` action has a provider of type `anthropic`, through its own field,
  `defaults.chat` or `defaults.llm`; its connector is a running-process connector with
  `transport: stdio` whose manifest lists `send` when it has `ops`; a `chat` task without
  `retry` needs `defaults.retry.attempts` of at least 2.
- Every model has a price: in the built-in table, in `pricing`, or by being on an
  `openrouter` provider. An `agent` action's `model`, when set, has a price.
- `system_file` and an `output_schema` given as a path exist under the directory of
  `agent.yaml`, an `output_schema` file holds a JSON Schema object (with
  `type: object` on an `llm` action), and these files are
  not one of the daemon's own files: the database, the socket, `agent.yaml`, the
  secrets file, a tasks file or manifest, or a file in `work_dir` or the credentials
  directory.
- Every `connector` action and `connector` step of a `sequence` names a
  running-process connector with `transport: stdio`, and an op its manifest lists when
  the manifest has `ops`.
- Every `mcp_servers` entry names a running-process connector with `transport: stdio`
  that lists the granted ops.
- A sandboxed `shell` action's `cwd` and binds do not expose the database, the socket,
  `agent.yaml` or the secrets file.
- An `agent` task whose workspace is a worktree of a repository names one its
  sandboxed agent program can see.

Issues are printed one per line as `<file>:<line>: <path>: task "<name>": <message>`,
with the line of the offending key and the name of the task that holds it, for example
`tasks.d/x.yaml:41: tasks[3].action.cmd: task "needs_secret": …`. The path indexes the
tasks of that file, not the merged list. The command exits 1 when any check failed and
2 when it was given no file.

Some expressions are valid but almost certainly wrong. `oa validate` prints these as
`<file>:<line>: <path>: warning: task "<name>": <message>` and still exits 0; the daemon
logs the same warnings as `core.config_warning` when it starts and on every reload.
Warnings cover every `filter` and `when` (a post gate's too) and the expression inside
every `${…}` template, wherever a task holds one. They flag a comparison that:

- uses a bare `true`, `false` or `null`. JMESPath reads the bare word as a field name,
  so `payload.approved == true` is true when `approved` is missing and false when it is
  `true`. Write `` payload.approved == `true` ``.
- uses `"true"`, `"false"`, `"null"` or a number in double quotes. Double quotes make a
  field name too. Write `'true'` for the string, or `` `true` `` for the boolean.
- orders against a quoted number, as in `payload.amount > '100'`. JMESPath orders only
  numbers. Write `` payload.amount > `100` ``.

A name that does not exist where it stands gets a warning too, because it reads as
null and the task misbehaves silently. Examples are a typo such as `${evnt.payload.x}`
or `${reslt.kind}`, `steps[0]` in `emit` or `state_updates` (write `result.steps[0]`),
`result` in an action other than an `agent`'s `post` gates, `item` outside an `emit` rule with `each`, and
`event.payload` in a trigger `filter`, which sees the event itself (write `payload`),
and `payload` in `emit` `when`, which sees the run (write `event.payload` or `result`).
The warning names the root and suggests the name you probably meant.
[What each field reads](../tasks/templates.md#what-each-field-reads) lists what each field's
expression is evaluated over.

A `wait`'s `for.filter` gets one more warning. `oa validate` parses the filter with
each template replaced by a value. If the filter is not valid JMESPath even then, the
wait would never match.

A comparison such as `payload.zip == '01234'` gets no warning: equality with a quoted
string is right when the field holds a string. A bare number such as
`payload.amount > 100` is an error, not a warning; the message suggests the backticks,
as in `` `100` ``.

Given `agent.yaml`, `oa validate` also warns about an `mcp_servers` entry that lists no
`ops` and names a connector whose manifest has `ops: []`. The empty list means every
tool the connector exposes, including ones that send, create or delete, so the agent can
call all of them. The warning names the task and the connector. To clear it, list the
ops in the manifest or in the entry, as in `{ connector: email, ops: [fetch_new] }`.
The daemon logs it too.

It also warns about an event trigger whose wildcard pattern, such as `chat.*`, matches
`chat.sent` while a connector's config has `emit_sent: true`. If the task posts to the
chat, every message it sends starts it again, and no chain limit stops that. Name the
types the task needs instead of the wildcard; a trigger `filter` does not clear the
warning. See [the chat connector](../connectors/chat.md#chatsent).

Each use of an [older field name](#older-field-names) gets a warning that names the
field to write instead.

A `chat` task gets a warning when its connector's manifest lists `ops` without `typing`
(the chat shows no typing indicator during a turn), or its config lacks
`emit_sent: true` (what other tasks post is not part of the conversation). See
[`chat`](../tasks/chat.md).

## Older field names

Some fields had another name. The daemon still reads each older name as the field in the
**Name** column, with the same behaviour. `oa validate` prints a warning for each use,
with the file, the path and the name to write, and the daemon logs the same warning as
`core.config_warning` when it starts and on every reload. Both names in the same place,
such as `type` and `type_any` in one trigger, is an error. `oa diff` shows no change
when only the name changed.

| Older name | Name | Where |
|---|---|---|
| `type_any` | `type`, which takes a list | an event [trigger](../tasks/triggers.md) |
| `shell` | `cmd` | a [`post` gate](../tasks/agent.md) of an `agent` action |
| `input` | `prompt` | an [`llm`](../tasks/llm.md) action |
| `result.schema` | `output_schema` | an [`agent`](../tasks/agent.md) action |
