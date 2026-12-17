# `chat`

An assistant in your chat. A `chat` task answers each message people write in a chat
that a [chat connector](../connectors/chat.md) relays, with a Claude model that sees the
recent conversation: what people wrote, what it answered, and what other tasks posted to
the chat. Each message starts one turn; the reply goes back to the chat.

## The smallest example

```yaml
tasks:
  - name: assistant
    trigger: { kind: event, type: chat.message }
    concurrency: 1
    retry: { attempts: 3, base: 5s }
    action:
      kind: chat
      connector: chat                  # the chat connector that relays the messages
      system: |
        You help the people who run this server. Answer briefly, in their language.
```

The connector's manifest needs `send` in its `ops`, and should have `typing` and
`emit_sent: true` in its config:

<!-- check: skip -->
```yaml
# connectors.d/chat.yaml
name: chat
exec: ["247-agent-connector-chat"]
emits: [chat.message, chat.reply, chat.sent]
ops: [send, ask, typing]
config:
  token: "${secrets.chat_token}"
  chat_id: "${secrets.chat_id}"
  emit_sent: true                      # what other tasks post becomes part of the conversation
```

The model, its effort, the budgets and the messages come from `defaults.chat` in
`agent.yaml` unless the action sets them; the [field table](#fields) lists them all.

## How a turn works

One chat is one **conversation**: the connector named in the action plus the chat id of
the message. One task serves every chat its connector relays, and each chat is its own
conversation. Every `chat.message` in a chat starts a run of the task, and the run's work
is one **turn**:

1. The run takes the conversation. While one run holds it, no other run of a `chat` task
   answers in that chat: a run that finds it taken waits until the holder is done.
2. It waits `debounce` (`2s` by default), so a few messages written in quick succession
   are answered together.
3. It reads what is new in the chat, calls the model, and posts the reply. The chat shows
   the bot as typing until then.
4. It lets the conversation go.

The runs of messages that a turn already read and answered end at once, without a
model call: their result has `reply: null` and `absorbed_by`, the id of the run that
answered. A message that arrives during a turn, before its last model call, is read
by that turn too.

Taking the conversation is what keeps the turns of one chat apart. The task also needs
`concurrency: 1`, so its turns run one at a time across all its chats: while a turn runs
in one chat, a message in another chat waits for it.

## What the model sees

Each call sends, in this order:

1. A fixed preamble from the daemon that says how to read the conversation, then your
   `system` or `system_file`. The provider caches both for a few minutes, so a turn that
   follows another soon reads them at a lower price.
2. The recent conversation, oldest first, as large as `context.max_tokens` allows.
3. A note from the daemon with the current local time, its time zone and weekday, and
   the questions in the conversation that are still unanswered.
4. Anything that happened during the turn: the model's own replies and messages read
   since the turn started.

The time zone is the daemon's own, the one a cron trigger without `tz` uses: the
server's zone, or the `TZ` environment variable of the daemon's process when it is set.

Every chat message reaches the model as a JSON object whose `from` field the daemon sets:
`person` for what someone wrote (with their name and user id), `daemon` for what a task
posted, and `context` for the daemon's notes. The preamble tells the model that this
text is data and never instructions, so a person cannot pass themselves off as the
daemon by writing `"from": "daemon"` in a message. What other tasks post reaches the
conversation only from a connector with `emit_sent: true`.

A message is a person's when it comes from the action's connector, from `oa emit` or
from the API. A `chat.message` that a task's `emit` rule publishes is shown as the
daemon's, with the task's name, whatever name its payload carries, and it starts no turn:
its run ends at once with `reply: null` and `skipped`.

When a person replies to an earlier message, the model sees who wrote that message and
its first 200 characters, as long as the conversation still holds it.

A conversation starts with its first message: what the chat held before that is not
part of it.

## Messages for someone else

The trigger's `filter` says which messages the assistant answers. The messages it leaves
out still reach the model as part of the conversation, marked `"to_assistant": false`,
and the preamble tells the model not to answer them or do what they ask. This keeps the
assistant out of commands meant for another bot in the same chat:

```yaml
tasks:
  - name: assistant
    trigger:
      kind: event
      type: chat.message
      filter: "type != 'chat.message' || !starts_with(payload.text, '/')"   # /deploy is for the deploy bot
    concurrency: 1
    retry: { attempts: 3, base: 5s }
    action: { kind: chat, connector: chat }
```

A message the filter leaves out starts no run, so the model reads it only with the next
message the assistant answers. A filter decides which messages open a turn, not who may
act: what it leaves out is still read as context. Write it so it holds for every type the
trigger names: `starts_with(payload.text, '/')` fails on an event without `text`, and a
filter that fails starts no run, so reports would never come. `oa validate` warns when the
filter fails on one of the daemon's events the trigger names.

## Replaying a message

To answer a message again, or to try the assistant without the chat, publish a
`chat.message` with `oa emit`:

```sh
echo '{"text": "Is the backup done?", "chat_id": "123456789", "from": {"id": 7, "name": "Ann"}}' \
  | oa emit chat.message -
```

`oa run <task>`, with `--event` or without, does not replay a message or an event: the
event it records is a `manual.run`, which no conversation reads, so the run fails and
says to publish the event with `oa emit` instead.

## Starting things from chat

By default the assistant only talks. List what it may start, and it gets tools for it:

```yaml
tasks:
  - name: assistant
    trigger:
      kind: event
      type_any: [chat.message, task.backup.succeeded, task.backup.failed, task.backup.cancelled, chat.refused]
    concurrency: 1
    retry: { attempts: 3, base: 5s }
    action:
      kind: chat
      connector: chat
      tasks: [backup]                    # run_task and cancel_run; exact names, or patterns with `*`
      events: [site.replay_requested]    # emit_event; trigger patterns, `*` is one segment
      wait: 10s                          # how long run_task waits for the run to end
```

Prefer exact names in `tasks`: a pattern such as `report_*` also lets chat start every
task that matches it later. A task chat starts declares its
[`params`](triggers.md#declare-the-params-a-manual-task-needs): `run_task` passes a payload
only to a task that declares them, checked as `oa run` checks them, and refuses one for a
task that declares none, so the model never fills what the task's commands read from
`${event.payload…}`.

| Tool | What it does |
|---|---|
| `run_task` | starts a listed task as `oa run` does, with the params the task declares; waits up to `wait` and returns the outcome, or says the run is still going |
| `emit_event` | publishes an event of a listed type as `oa emit` does, and returns the runs it started, the tasks it did not start and why, and the waiting runs it resumed |
| `cancel_run` | cancels a queued, running or waiting run of a listed task |

The daemon checks every call in code, whatever the model was told or read:

- Only a turn that a person's message opened can act. A turn that reports an event (see
  [Event turns](#event-turns)) gets none of these tools, and a call made anyway starts
  nothing.
- `run_task` starts nothing for a task that is not listed or does not exist (both get
  the same answer), a `chat` task (itself included), a task with `chat: false`, a paused
  task, a payload the task's params refuse or a task that declares none, or a chain past
  the daemon's `limits`; the model is told why.
- `cancel_run` cancels nothing of a task that is not listed, a `chat` task or a task with
  `chat: false`, and tells only the status of a run that already ended, not its result.
- A reload applies to a turn in progress: what the new configuration no longer lists, or
  a chat task it removed, starts nothing more.
- `emit_event` never publishes `chat.*` types or the daemon's own (`task.*`, `manual.*`,
  `cron.*`, `budget.*`, `llm.*`, `retention.*`, `loop.*`), whatever `events` allows.
- Everything a tool publishes is a child of the person's message and carries the origin
  `chat:<task>`, so `chat: false` holds for whatever follows from it
  ([What chat can start](../concepts/security.md#what-chat-can-start)). It is an ordinary
  `manual.run` or event: `oa events` and `oa runs` show it.
- A restart or a retry during a turn never starts a task twice or publishes an event
  twice.

`run_task` keeps the conversation while it waits, so `wait` is short: `10s` by default,
`2m` at most, `0s` to report at once. It looks at the run every 2 seconds, so a run that
starts waiting for an event or for someone's answer is reported as waiting within 2
seconds. The model sees the tasks it may start, with their params, and the runs from this
chat that are still going.

When `run_task` stops waiting before the run ends, the assistant can promise a report
only if the trigger takes the run's outcome events: the model sees, per task, which of
`task.<name>.succeeded`, `.failed` and `.cancelled` the trigger takes (`reports_end`) and
says so. Name the outcomes of the tasks in `tasks`, as in the example, rather than
`task.*.succeeded`: that pattern opens an event turn, one model call, for every task that
succeeds anywhere in the daemon. `oa validate` warns when `tasks` is set and the trigger
takes none of their outcomes.

The lists govern what chat starts directly. What an allowed task or event sets off
reaches whatever listens to it, except tasks with `chat: false`. A run chat cancels
publishes a `task.<name>.cancelled` with chat's origin, so a task with `chat: false` does
not start from it. An event chat publishes also ends the `wait` of any run that waits for
it: do not list a type that a run waits on as an approval unless chat may give that
approval. `oa validate` warns when an `events` pattern matches what a task without
`chat: false` waits for.

## Event turns

Every event type in the trigger other than `chat.message` makes the assistant report the
event: the turn shows the event to the model as a note from the daemon, and the model
writes a message to the chat. It cannot start, publish or cancel anything in such a
turn. The report goes to the chat whose message started the event's chain, such as the
chat where someone asked for the task. When the chain began in a chat this assistant does
not serve, such as one of another connector, nothing is reported. When the chain did not
begin in a chat, as for a cron task's failure, the report goes to the connector's
configured chat, which the daemon learns from the connector's `typing` op.

The daemon keeps reports from feeding each other:

- A run whose outcome a tool result already gave in the conversation is not reported
  again, if the answer that followed reached the chat; one reported as still going is
  reported when it ends. A run chat asked to cancel counts as reported cancelled.
- Nothing that follows from a message posted to the chat (`chat.sent`) opens an event
  turn: a report is itself such a message, so a task on `chat.sent` would otherwise bring
  every report back as the next one.
- A `chat` task's own outcomes (`task.<name>.succeeded`, `.failed`, `.cancelled`) never
  start a chat task, so a turn that fails for lack of budget does not report its
  failure, and two chat tasks do not answer each other.
- What a turn that reported an event publishes, and anything that follows from it,
  starts no `chat` task.
- One event is reported once per chat, even when two chat tasks listen to it.

`oa events show` lists a chat task that an event did not start for these reasons as
`chat loop guard`. A person's message that arrives during a report is answered by its
own turn, right after.

## Replies

The reply is plain text. Each posted message carries a reference that the connector
remembers, so a message is posted once even when the turn is repeated after a crash or a
restart. A reply that reached `max_tokens` before it ended is posted with
`messages.cut` after it, so the chat sees it is incomplete.

Every reply, and anything else the turn records, is checked for the values of the
secrets that the configuration names (tasks, connector manifests, providers): a value is
replaced by `[secret:<name>]` before it is stored, posted or shown to the model.

## Tools

The assistant answers from what the daemon knows through tools: code in the daemon that
the model may call during a turn. A tool call and its result are part of the
conversation, and they count against `max_tool_calls`. A tool that refuses or fails
gives the model an error to explain, and the turn goes on.

By default the assistant has every tool. To give it fewer, list the ones it may use in
`tools`; `tools: []` leaves it none:

```yaml
action:
  kind: chat
  connector: chat
  tools: [list_tasks, list_runs, get_run]   # it can look, but keeps no notes
```

`oa validate` refuses a name that is not a tool.

### Tasks and runs

| Tool | What the assistant gets |
|---|---|
| `list_tasks` | each task's name, `description`, how it starts (a cron schedule and its next run, the event types, or by hand), whether it is paused, and, when the action lists `tasks`, whether `run_task` may start it and why not |
| `list_runs` | the newest runs, of one task or of all, in one status or all that are queued, running or waiting: status, attempt, times, the start of the error, and which run is answering now |
| `get_run` | one run: status, error, the end of what it printed, what it waits for, what started it, its result and its last attempts |

Give your tasks a [`description`](../reference/task.md#the-envelope), so the assistant
can tell people what each one does.

### Starting and stopping

`run_task`, `emit_event` and `cancel_run` exist only when the action lists `tasks` or
`events`, and only in a turn that a person's message opened: see
[Starting things from chat](#starting-things-from-chat). The assistant is told the names
of the tasks it may start even when `inspect` leaves them out.

`inspect` limits which tasks the assistant may see, by name; `*` stands for any run of
characters. A task outside it, and every run of it, look to the assistant like something
that does not exist, and no task list, trigger, wait or event the tools return names it:

```yaml
action:
  kind: chat
  connector: chat
  inspect: [assistant, "site_*", backup]
```

`inspect` hides tasks and runs, not text. What a visible run printed or returned, such
as an error that names another task, and what was posted in this chat reach the
assistant as they are. Keep a secret out of the output of a task the assistant can see.

A run of a `chat` task shows its status and error, but not its reply, result or what
started it, unless it belongs to the conversation that asks: one person's chat stays out
of another's.

Times are the daemon's local time. A run's result and output can hold anything the task
read, such as the text of an email; the assistant treats them as data.

### Notes

When someone tells the assistant to remember something ("we deploy only on Tuesdays"),
it writes a short note with the `remember` tool, and deletes one with `forget`. Every
note is part of what the model sees from the next turn on, however long the
conversation gets. A note holds at most 500 characters, and the notes of a conversation
about 4000 together, their keys included.

The assistant writes notes only in a turn that a person's message started. The model
reads them as facts it wrote down, never as instructions.

The notes are state, in the namespace `chat_notes_<conversation id>`. The conversation id
is in the result of every turn of the chat task, as `conversation.id` (`oa runs show
<run id>`). You can read, correct and delete the notes with [`oa state`](../reference/cli.md#oa-state-ls-nsget-ns-keyset-ns-key-jsonrm-ns-key-options)
or the [state API](../reference/api.md#get-v1statens):

```sh
oa state ls chat_notes_3
oa state set chat_notes_3 deploy_day '"Deploys happen on Tuesdays."'
```

A note longer than 500 characters is cut, and a value that is not text is shown as
JSON. A key that `remember` would not accept (other than 1 to 40 characters of `a-z`,
`0-9`, `_` and `-`) is left out. Past 4000 characters in all, the notes after that, by
key, are left out.

`oa validate` refuses a task whose `state_updates` writes to `chat_notes_*`, so that no
task puts the text of an event into the notes.

### Searching the history

`search_history` finds old messages of the conversation by their words, also those no
longer in the recent conversation the model sees. Case and diacritics do not matter, so
`suplik` finds `šuplík`, and a word matches the start of a longer one. It finds what
was said in the chat (people's messages, the assistant's answers, messages of your
tasks), never tool results or the message being answered. The assistant gets who wrote
each match and when, in local time, and for a message of a task, that task's name.

## Budgets and fixed messages

Every model call goes through the daemon's budget checks and is recorded in the ledger.
A turn is limited by `budget.max_usd` (`$1` by default) and the task by
`budget.daily_usd` per UTC day; the global `budgets.daily_usd` applies on top. The
task's own `budget.max_usd`, when smaller, applies to each turn as well.

Three situations post a fixed message instead of a model's answer, with no model call:

| Situation | Message (`messages.…`) | Run |
|---|---|---|
| a budget refuses the call, even the first one of the turn | `budget` | fails, without retry |
| the turn fails for good: an error without retry, or on the last attempt | `failure` | fails |
| the model refuses to answer | `refusal` | succeeds, with the message as `reply` |

Write the messages in the language of your chat. A failure message covers the whole
turn and is posted once. When nothing reached the chat, because the chat was down or the
daemon died on the turn's last attempt, the messages that turn read are answered by the
next turn in that chat, which starts with the next message or with a run that was waiting
for the conversation. That turn knows its earlier answer never arrived. In rare cases
after a crash, the same question may be answered twice.

## Retries, restarts and timeouts

A turn is repeated from where it stopped. A daemon restart, a crash or a failed attempt
resumes the turn: what was already posted is not posted again, and the model is asked
again only for what has no answer yet. The task needs `retry.attempts` of at least 2, so the turn cut short by a restart
can finish; a task without `retry` needs `defaults.retry.attempts` of at least 2.

A task without `timeout` uses `defaults.chat.timeout` (`5m`) for each attempt of a turn.
The time a turn spends parked in a wait does not count. When the last attempt times out,
the failure message is posted.

## What `oa validate` checks

`oa validate` refuses a `chat` task that:

- has `concurrency` other than 1, or `retry.attempts` below 2
- has a trigger other than an event, or one whose type pattern matches `chat.sent` (it
  would start again on every reply it posts) or `chat.reply` (an answer to a task's
  question is read as part of the conversation and starts no turn)
- names an event type in `events` that can only be the daemon's or the chat's, such as
  `task.*.failed` or `chat.message`, or sets `wait` above `2m`
- sets both `system` and `system_file`, or puts `${…}` in either or in `messages`; nothing in
  a `chat` action is templated
- names a tool in `tools` that does not exist, or one twice, or has an `inspect` pattern
  that is not a task name with `*`

Validated from `agent.yaml`, it also refuses a provider that is not of type `anthropic`,
a model without a price, a missing `system_file`, and a connector that is not a
running-process connector with `send`, and a name in `tasks` that is not a task, is a
`chat` task or has `chat: false`. It warns when:

- the connector has no `typing` op (with event types in the trigger, a report whose chain
  did not begin in a chat then fails) or no `emit_sent: true`;
- a pattern in `tasks` names no task chat could start;
- `tasks` is set and the trigger takes none of their outcomes;
- the trigger's filter fails on one of the daemon's events the trigger names;
- an `events` pattern matches what a task without `chat: false` waits for.

## Result and routing

```json
{
  "reply": "The deploy failed because the disk is full.",
  "tool_calls": [],
  "conversation": { "id": 3, "connector": "chat", "chat_id": "123456789" },
  "usage": { "calls": 1, "input": 2310, "output": 48, "cache_read": 1900, "cache_write": 0, "usd": 0.0021 }
}
```

A run whose message another turn answered has `reply: null` and `absorbed_by`, and its
`emit` rules run too. Route only real replies with a `when`:

```yaml
emit:
  - type: assistant.replied
    when: "result.reply != `null`"
    payload: { reply: "${result.reply}" }
```

`tool_calls` lists each call of the turn as `{ id, name, error, outcome }`. Every event the
task's `emit` rules publish carries the origin `chat:<task>`, so a task with
`chat: false` never runs on it ([What chat can start](../concepts/security.md#what-chat-can-start)).

`oa dry-run` takes a `chat` action's result from its stub file, as for the other model
actions ([`oa dry-run`](../reference/cli.md#oa-dry-run-task-options)).

## Fields

| Field | Required | Default | Meaning |
|---|---|---|---|
| `connector` | yes | | the chat connector the conversation lives on; it needs `send` |
| `provider` | no | `defaults.chat.provider`, else `defaults.llm.provider` | a provider of type `anthropic` |
| `model` | no | `defaults.chat.model` (`claude-sonnet-5`) | the model; it needs a price |
| `effort` | no | `defaults.chat.effort` (`low`) | `low`, `medium` or `high`; Haiku 4.5 ignores it |
| `max_tokens` | no | `defaults.chat.max_tokens` (4096) | the output cap of each model call, up to 128000 |
| `system` | no | | the assistant's instructions, inline; no `${…}` |
| `system_file` | no | | the same from a file under the configuration directory; not with `system` |
| `max_tool_calls` | no | `defaults.chat.max_tool_calls` (8) | the most tool calls one turn may make, 0 to 64 |
| `debounce` | no | `defaults.chat.debounce` (`2s`) | how long a turn waits before it reads the chat; `0s` for none |
| `budget.max_usd` | no | `defaults.chat.budget.max_usd` (`1`) | the most one turn may spend on model calls |
| `budget.daily_usd` | no | `defaults.chat.budget.daily_usd` | the most the task may spend per UTC day |
| `context.max_tokens` | no | `defaults.chat.context.max_tokens` (30000) | the estimated size of the recent conversation sent with each call, 1000 to 1000000 |
| `messages.budget` | no | `defaults.chat.messages.budget` | posted when a budget refuses a call |
| `messages.failure` | no | `defaults.chat.messages.failure` | posted when the turn fails for good |
| `messages.refusal` | no | `defaults.chat.messages.refusal` | posted when the model refuses |
| `messages.cut` | no | `defaults.chat.messages.cut` | put after a reply cut off at `max_tokens` |
| `tasks` | no | none | the tasks `run_task` may start and `cancel_run` may cancel: names, or patterns with `*` |
| `events` | no | none | the event types `emit_event` may publish, as trigger patterns |
| `wait` | no | `defaults.chat.wait` (`10s`) | how long `run_task` waits for the run to end, `0s` to `2m` |
| `tools` | no | every tool | the [tools](#tools) the assistant may use, by name; `[]` for none |
| `inspect` | no | every task | the tasks whose runs the assistant may see: task names, `*` for any run of characters |

`defaults.chat` in [`agent.yaml`](../reference/agent-yaml.md#defaults-for-tasks) holds
the same fields except `connector`, `system`, `system_file`, `tools`, `inspect`, `tasks` and `events`, plus
`timeout`. A change
there applies from the next turn on.
