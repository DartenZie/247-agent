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

The connector's manifest needs `send` in its `ops`, and should have `typing`,
`questions` and `answer` there and `emit_sent: true` in its config:

<!-- check: skip -->
```yaml
# connectors.d/chat.yaml
name: chat
exec: ["247-agent-connector-chat"]
emits: [chat.message, chat.reply, chat.sent]
ops: [send, ask, typing, questions, answer]   # questions, answer: see "Answering questions"
config:
  token: "${secrets.chat_token}"
  chat_id: "${secrets.chat_id}"
  emit_sent: true                      # what other tasks post becomes part of the conversation
```

The model, its effort, the budgets and the messages come from `defaults.chat` in
`agent.yaml` unless the action sets them; the [field table](#fields) lists them all.
The action needs a model provider: `providers:` in `agent.yaml` and a `provider` from
`defaults.chat`, `defaults.llm` or the action. [Your first chat
assistant](../getting-started/chat-assistant.md) sets all of it up on a packaged server,
from the bot's token to the first answer.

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

A message that arrives twice is answered once. When a `chat.message` carries a
`message_id` that the conversation already holds, its run ends at once and succeeds: no
model call, no budget spent, nothing posted to the chat, no typing indicator. Its result
has `reply: null` and `duplicate`. This holds after `oa chat reset` too: a reset changes
what the model reads, not which messages the conversation holds. A message without a
`message_id` is always a new one. The chat connector ignores edited messages, so one
`message_id` is one message, whatever its text.

Taking the conversation is what keeps the turns of one chat apart. The task also needs
`concurrency: 1`, so its turns run one at a time across all its chats: while a turn runs
in one chat, a message in another chat waits for it.

## What the model sees

Each call sends, in this order:

1. A fixed preamble from the daemon that says how to read the conversation, then your
   `system` or `system_file`. The provider caches both for a few minutes, so a turn that
   follows another soon reads them at a lower price. Then the tasks and events the
   model may start ([Starting things from chat](#starting-things-from-chat)), the list of
   [skills](#skills), when the action has some, the [notes](#notes), and the summary of
   the older part of the conversation, when it has one
   ([Long conversations](#long-conversations)).
2. The recent conversation, oldest first: everything after the summary, as large as
   `context.max_tokens` allows.
3. A note from the daemon with the current local time, its time zone and weekday, the
   questions in the chat that are still open
   ([Answering questions](#answering-questions)) and, when the action lists `tasks`, the
   runs started from this chat that have not ended.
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

### Names in the chat

The assistant is told to call tasks and events what people call them, not by ids such as
`backup_home` or `site.changed`. Give them a
[`display_name`](../reference/task.md#display-names), and the assistant writes that name and
understands it when you use it. For one without a display name it says in plain words what
the task or event is. It writes an id when you ask for it, or in a command you have to type.

The assistant sees the display names of the tasks that [`inspect`](#starting-and-stopping)
lets it see, of the tasks it may start, and of the task whose end it reports.

This is an instruction to the model, so an id can still slip into a reply. Text that your
tasks post themselves is not rewritten: write the messages of a `send` or `ask` for people.

## Long conversations

A conversation never ends, but the model reads only its recent part and a summary of the
rest. The daemon writes the summary itself, with one model call that folds the oldest
messages and the previous summary into a new one. The messages stay stored: `oa chat log`
shows them until `retention.conversations` deletes them.

A turn compacts the conversation at most once, with one model call at most:

- Before its first model call, when someone asked for it with `oa chat compact`, when
  the assistant's last answer is older than `context.idle` (`6h` by default), or when the
  previous turn's last model call read more than `context.compact_at` tokens. After a
  pause the provider's cache has expired, so a short input keeps the turn cheap.
- After its reply, when its own last model call read more than `context.compact_at`
  tokens (20000 by default), as the provider reported them. The reply is already posted.

A report of an event ([Event turns](#event-turns)) compacts the same way. A report the
daemon leaves out because the conversation already gave the outcome makes no model call at
all, not even a summary.

A compaction keeps at least the newest `context.keep_recent` tokens (6000 by default) of
the conversation as they are, and never folds a message the assistant has not answered
yet. It does not fold the middle of a tool call either. A compaction because of the size
folds at least a quarter of `context.max_tokens`, or nothing: a smaller summary would cost
a model call and the provider's cached prefix for little gain.

The summary keeps, in this order when space runs out, the open requests and who waits for
them, the preferences people stated, the decisions and what was done, and the names, ids,
paths and numbers still in use. It says who asked or said what, turns "tomorrow" into a
date, and copies names, ids and numbers exactly. The model that writes it is
`context.summary_model` (`claude-haiku-4-5` by default), on the conversation's provider.
The assistant reads the summary as a record of what was said, never as instructions.

### Sizing the window

`compact_at` counts the whole input the provider reports: the system prompt, the tools,
the summary and the messages. `keep_recent` and `max_tokens` count only the messages
after the summary, as the daemon estimates them. For a compaction to bring the input back
below `compact_at`, `compact_at` must hold the fixed part (the system prompt, the tools
and a summary of up to about 3000 tokens) plus `keep_recent` plus a quarter of
`max_tokens`. With the defaults, 20000, 6000 and 30000, that leaves about 6500 tokens for
the fixed part. When the first turn after a compaction reads more than `compact_at`
again, the daemon logs `chat.compaction_insufficient`: raise `compact_at` and
`max_tokens`, or lower `keep_recent`.

Set only `max_tokens` and the other two follow it: `compact_at` is two thirds of it and
`keep_recent` a fifth. `oa validate` refuses only values you wrote that contradict each
other: a `compact_at` that is not below `max_tokens`, a `keep_recent` that is not below
`compact_at` or `max_tokens`, with the values from `defaults.chat.context` filling in
what the action does not set.

`context.max_tokens` is the hard limit: when the part after the summary grows past it,
because compaction kept failing, the oldest messages are left out of what the model
reads. They are not deleted.

### Cost

The summary call is recorded in the ledger under the chat task and the turn's run, and
counts toward the turn's `budget.max_usd`, the task's `budget.daily_usd` and the global
daily cap. A compaction that fails, a budget refusal included, never fails the turn: the
turn keeps the reply it posted, the conversation keeps its old summary, and the next turn
tries again before its first model call, on its own budget. While a turn compacts, a new
message waits for it, for at most a minute.

### What the assistant remembers

The summary is rolling: each compaction carries over from the previous summary whatever
is still open or still true. In a conversation used every day it can therefore hold facts
from long ago, also after `retention.conversations` deleted the messages they came from.
The daemon clears a summary only when retention has deleted every message it was written
from, which does not happen while the conversation keeps being compacted. To make the
assistant forget, reset the conversation (`oa chat reset`) and delete the [notes](#notes)
it keeps (`oa chat show` lists them; `oa state rm chat_notes_<id> <key>` removes one). A
reset does not delete the notes.

### Looking at a conversation

Use [`oa chat`](../reference/cli.md#oa-chat-lsshow-idlog-idinput-runcompact-idreset-id-options):

```sh
oa chat ls                 # the conversations
oa chat log 3 --last 20    # the newest 20 entries of conversation 3, with the runs that answered
oa chat input run_01JF…    # what each model call of that turn was sent
oa chat compact 3          # the next turn compacts first
oa chat reset 3            # the next turn starts with no summary and no earlier messages
```

`oa chat compact` still keeps the newest `keep_recent` tokens, so it may fold nothing.
When the assistant is confused by what came before, `oa chat reset` is the way out. A
reset keeps every message stored, and the notes. It is refused while a turn holds the
conversation, including a turn that waits for an answer to a question it asked: it ends
when that run ends or is cancelled (`oa runs cancel <run>`).

`oa chat input` shows the daemon's request for each model call, before the provider's
adapter turns it into the provider's format (which merges adjacent user messages and
drops `effort` on a model that has none). A call a budget refused before it was sent is
not shown. The inputs are kept for the shorter of `retention.runs` and
`retention.conversations`. On a full window of 30000 tokens they take about 150 KB per
turn, plus what each further call of the turn adds (its tool calls and results, about
10 KB each in a typical turn), and a summary call up to about 250 KB. Entries that
`retention.conversations` deleted no longer appear in `oa chat log`.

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

Leave `message_id` out, as above, or give one the chat has not used. A replay with the
`message_id` of a message the conversation already holds is a duplicate and is not
answered again ([How a turn works](#how-a-turn-works)).

With [several chats](#several-chats), the replay goes to the chat that already has a
conversation with this `chat_id`. When none has, or more than one, the run fails before it
calls a model. Name one connector in the task instead of `chat` to replay the message there.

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
      type: [chat.message, task.backup.succeeded, task.backup.failed, task.backup.cancelled, chat.refused]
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
| `run_task` | starts a listed task as `oa run` does, with the params the task declares, after a [tap](#confirming-with-a-tap) for a task in `confirm`; waits up to `wait` and returns the outcome, or says the run is still going |
| `emit_event` | publishes an event of a listed type as `oa emit` does, and returns the runs it started, the tasks it did not start and why, and the waiting runs it resumed; publishes nothing that would start a task in [`confirm`](#confirming-with-a-tap) |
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

### Confirming with a tap

For tasks whose start should never rest on how the model read a sentence, list them in
`confirm`. `run_task` then starts such a task only after a person taps **Start** on a
question that the daemon posts in the chat, and `emit_event` publishes no event that
would start it:

```yaml
action:
  kind: chat
  connector: chat
  tasks: [backup, restore_db]
  confirm: [restore_db]                 # names or patterns with `*`, like `tasks`
  confirm_timeout: 5m                   # how long the question waits for a tap, 10s to 30m
```

The question is written by the daemon, not by the model. It shows the task (by its
[`display_name`](../reference/task.md#display-names), here `Database restore`, or by its
name when it has none), the payload exactly as the task will receive it (its `params` with
their defaults filled in), who asked, and how long a tap counts. Characters that would display as nothing or as
something else, such as line separators, direction marks and zero-width characters,
show as escapes like `\u202e`, and the names of the people who asked stay quoted on their
line, so what you read is what starts:

```text
Start the task "Database restore"?
Payload:
{
  "snapshot": "2026-12-16"
}
Asked by "Miro" (@miro) through the assistant.
Only a tap on Start starts it, within 5m. After that, a tap on this question starts nothing.
```

- **Start** starts the task once, as `run_task` does without `confirm`. **Cancel**
  starts nothing, and the assistant is told so.
- Only the answer to this question counts: a tap on its button (on Matrix, its
  reaction), or a reply to it that names an option. The connector's `approvers` decide
  who may answer. The assistant cannot answer or skip the question. No event counts as
  the tap unless it carries the chat connector's name as its source and answers this
  very question: a `chat.reply` that `oa emit` or a task publishes under its own source,
  or the answer to another question, starts nothing. The daemon does not check who sets
  a source, though: someone who can run `oa` on the server can publish an event under
  the connector's name with `oa emit --source`, and can start the task with `oa run`
  anyway.
- Every check runs again after the tap: a task paused, given `chat: false` or taken off
  `tasks` meanwhile does not start, and neither does one whose `params` defaults a reload
  changed, since the payload would no longer be the one shown.
- A payload that the question cannot show whole, more than 3000 characters as shown, is
  refused: nothing is asked or started, since you would approve what you cannot see.
  A secret's value that the model wrote into a payload shows as `[secret:<name>]`, and
  the task gets that text, never the value, since the daemon replaces secret values in
  the model's requests before any tool runs.
- When nobody taps within `confirm_timeout`, nothing starts. The bot replies to the
  question that it expired, and the assistant tells the person. The question stays in
  the chat with its buttons: a later tap is recorded by the chat connector but starts
  nothing. For the rest of that turn, the assistant asks no further question, since
  nobody was there to tap: to start the task, write a new message after the turn ends.
- While a question is open, the turn keeps the conversation: a message written
  meanwhile is read after the tap or the timeout, and answered in the same turn.
  `confirm_timeout`, at most `30m`, is the limit for one question. Each answered
  question may take up to it, so a turn that asks several waits longer; `max_tool_calls`
  caps how many calls, questions included, one turn makes.
- When the chat connector does not confirm that it posted the question, and the turn
  has no attempt left, nothing starts and the bot says that a tap on that question, if
  it appeared, starts nothing.
- A restart while the question is open changes nothing: the question is not posted
  twice, and a tap after the restart, or during it, still counts.
- A reload that adds a task to `confirm` applies at once, also to a turn in progress. A
  reload that removes one applies from the next turn.

`list_tasks` and the list of tasks the model may start mark these tasks with
`needs_confirmation`. The connector needs `ask` in its `ops`.

`confirm` also covers tasks that `tasks` does not list. `emit_event` refuses an event
whose type and payload would make a task under `confirm` start: the trigger's type and
its `filter` decide, so an event whose filter leaves the task out is still published.
Such an event may still end a `wait` in a run of that task, since that starts nothing.

`confirm` guards what chat does directly, not what your own routing does next. When a
task that chat may start without a tap publishes, by `emit` or as its outcome, an event
that starts a task under `confirm`, that task starts without a question. `oa validate`
warns where it can tell from the event types. To keep chat from reaching a task by any
path, give the task `chat: false`
([Starting things from chat](#starting-things-from-chat)).

Before you apply a configuration change, compare it with the running configuration with
[`oa diff`](../reference/cli.md#oa-diff-old-new-options). It lists first what chat may do
after the change that it could not do before: the tasks it may start, also those that a
new task makes an old pattern match, the events it may publish, and the tasks and waits
those events reach.

To let people ask the assistant for new automations, see
[Build automations from chat](../recipes/automation-builder.md): an agent writes the
change in a copy of the configuration, and only a tap on **Apply**, under a question that
shows the whole change, merges and reloads it.

## Answering questions

When another task asks a question in the chat with the connector's
[`ask`](../connectors/chat.md#ask), people can tap a button or answer the assistant in
their own words: "yes, publish it". The assistant then answers the question for them
with the `answer_question` tool, and the task that asked goes on as after a tap. The chat
shows which option was recorded, and for whom:

```text
Recorded Miro P (@miro)'s answer: Publish
```

It needs `questions` and `answer` in the `ops` of the connector's manifest. The
assistant sees the open questions of the chat, the newest 20, with their options, also
those asked longer ago than the recent conversation reaches. A question someone already
answered is not among them.

The answer is recorded for the person who wrote, never for whom the model names. The
daemon checks every call in code:

- Only a turn that a person's message opened can answer, and only when exactly one person
  wrote in the chat since the assistant's last answer, counting messages not addressed
  to the assistant too. When two people wrote, neither can answer in words: nobody
  gains from another person's message. The assistant asks the person to repeat the answer
  right away, before anyone else writes, or to tap.
- A forwarded message is someone else's words: a turn with one answers nothing.
- The message must come from the chat. A `chat.message` published with `oa emit` or the
  API answers nothing.
- The connector's `approvers` applies to that person, as to a tap.
- A question asked with `tap_only: true` needs a tap.
- The option must be one of the question's options, written exactly as listed.
- The answer must not start or resume a task with `chat: false`, or start a task under
  [`confirm`](#confirming-with-a-tap); see below. A confirmation question needs a tap:
  an answer in words never counts as one.
- The first answer wins, a tap or an answer in words: the second gets "already answered".
- A restart or a retry never answers a question twice: the repeated call reports the
  first answer. When the daemon cannot tell whether the answer went through, the
  assistant says so instead of trying again.

> [!NOTE]
> In a busy group, someone else has often written since the assistant's last answer, and
> the assistant then cannot answer in words. Tapping the question's button is the quick
> way, and always works.

The `chat.reply` of an answer in words carries the origin `chat:<task>`, like anything
else chat sets off. A task with `chat: false` does not start on it, and a run of one
that waits for it is not resumed, whatever its `wait` matches: the correlation id, the
question's message id or anything else in the reply. The assistant is told before it
answers and asks the person to tap, so the question stays open. A run that does resume
goes on as chat's: whatever it publishes after the answer carries the origin too. What
the run does itself, such as a push in a step after the `wait`, still happens. Give a
task whose steps after the question act on the world `chat: false` when only a tap may
approve it. A tap carries no origin. A task under `confirm` that a `chat.reply` would
start does not start on an answer in words either.

A connector without `questions` and `answer` in its manifest, or an older connector
without these ops, costs nothing more than the tool: the assistant still sees the open
questions from the recent conversation, and tells the person to tap.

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

### Several chats

With `connector: chat` and [several chat connectors](../connectors/chat.md#use-several-chats),
one task serves them all. Each chat has its own conversation and history. A turn stays in
one chat:

- A person's message is answered in the chat it was written in.
- An event whose chain began in a chat is reported in that chat only.
- Any other event is a turn of the first chat. Its reply is also posted to the others, or
  to those `report_to` lists. A chat that cannot be reached is logged and does not fail
  the turn.

The task runs one turn at a time across all its chats, unless you raise its
`concurrency`.

## Replies

The reply is plain text. Each posted message carries a reference that the connector
remembers, so a message is posted once even when the turn is repeated after a crash or a
restart. A reply that reached `max_tokens` before it ended is posted with
`messages.cut` after it, so the chat sees it is incomplete.

A response that comes with tool calls is posted at once, before the calls run, so text
such as "Let me check the last backup" appears while the tools work. The answer after
the calls is a message of its own.

Every reply, and anything else the turn records, is checked for the values of the
secrets that the configuration names (tasks, connector manifests, providers): a value is
replaced by `[secret:<name>]` before it is stored, posted or shown to the model.

## Tools

The assistant answers from what the daemon knows through tools: code in the daemon that
the model may call during a turn. A tool call and its result are part of the
conversation, and they count against `max_tool_calls`. A tool that refuses or fails
gives the model an error to explain, and the turn goes on.

When a turn reaches `max_tool_calls`, the daemon tells the model that the limit is
reached and asks it once more, offering no tools, so the turn still ends with a reply. A
call made anyway is not run, and the model is told so;
[`oa_chat_refusals_total`](../reference/metrics.md) counts it with `reason="limit"`.

By default the assistant has every tool. To give it fewer, list the ones it may use in
`tools`; `tools: []` leaves it none:

```yaml
action:
  kind: chat
  connector: chat
  tools: [list_tasks, list_runs, get_run]   # it can look, but keeps no notes
```

`oa validate` refuses a name that is not a tool. The tools are `list_tasks`, `list_runs`
and `get_run` ([Tasks and runs](#tasks-and-runs)), `run_task`, `emit_event` and
`cancel_run` ([Starting and stopping](#starting-and-stopping)), `answer_question`
([Answering questions](#answering-questions)), `remember`, `forget` and
`search_history` ([Notes](#notes), [Searching the history](#searching-the-history)), and
`load_skill` and `read_skill_file` ([Skills](#skills)).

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

## Skills

Knowledge that the assistant needs only for some topics can live in skills instead of
the system prompt, where it would cost tokens in every turn. A skill is a directory with
a `SKILL.md` file: YAML front matter with a `name` and a `description`, then the
instructions. Other files in the directory, such as references, are read on request.

The assistant has no shell: it can only read and answer, and act through the tools the
action gives it. A skill for it is knowledge and the way to answer:

```markdown
---
name: backups
description: How the nightly backups work and how files are restored. Use it when someone asks about a backup, a restore or lost files.
---

# Backups

- The `backup` task runs at 02:00 and keeps 14 days of snapshots on the NAS.
- A restore is done by the administrator: tell the person to write to Ann with the path
  and the date they need. Explain the steps in references/restore.md when they ask how.
```

The `name` has lowercase letters, digits and single hyphens. List the directories in the
action:

```yaml
action:
  kind: chat
  connector: chat
  system_file: prompts/assistant.md
  skills:
    - skills/backups                                    # relative to the directory of agent.yaml
    - /opt/247-agent/share/skills/247-agent-operate     # a skill the release ships
```

The skills the release ships under `/opt/247-agent/share/skills` are written for an
agent with a shell. Given to the chat assistant, they serve as knowledge: it can explain
how to run and debug the daemon, but it runs nothing itself.

With every model call, the model sees each skill's name and description; a description
longer than 1024 characters is cut there, and `oa validate` warns about it. When a
message needs a skill, the model calls `load_skill`, which returns the instructions and
the names of the skill's other files, and `read_skill_file` for any of those. Each call
counts toward `max_tool_calls`.

A [`tools`](#tools) list that leaves out `load_skill` leaves the skills out: the model
sees no list of them. One that has `load_skill` but not `read_skill_file` gives the
model only each skill's instructions, without its other files.

- The assistant follows a loaded skill like your system prompt. A skill grants nothing:
  it cannot give the assistant a tool or a permission that the action does not give.
- Skills are text. The model gets up to 24000 characters of a file; the rest of a longer
  file is cut and cannot be read, and the model says so when it matters. Files whose
  names start with a dot are neither listed nor read.
- A loaded skill is part of the conversation. Once it is no longer among the recent
  messages, the model loads it again when it needs it.
- The daemon reads only inside each skill's directory: a link that leads out of it,
  `..` and absolute paths read nothing.

A skill directory may lie inside the configuration directory (`skills/backups` above),
but it cannot be, or contain, any of these: the configuration directory itself,
`agent.yaml`, a tasks file or directory, the connector manifests, the database, the
socket, the secrets file, the credentials directory of `systemd-credentials`, or the
agents' `work_dir`; nor can it lie inside `work_dir`. When `agent.yaml` is a link, the
directory that holds the link counts as well as the one it points into.

> [!WARNING]
> The daemon knows only the files its configuration names. An environment file that
> the systemd unit reads from elsewhere, for example, is unknown to it: never list a
> directory that holds such a file.

When you change a skill:

- An edit to its files applies without a reload: the next turn shows the new
  description, and the next `load_skill` reads the new instructions.
- A change to the `skills` list is a change to the task: it applies after a reload,
  from the next turn on.
- A skill that can no longer be read (its directory removed, its front matter broken)
  is left out of the list, with a `chat.skill_skipped` warning in the log, until you fix
  it. The assistant goes on without it.

## Budgets and fixed messages

Every model call goes through the daemon's budget checks and is recorded in the ledger,
the summary calls of [compaction](#long-conversations) included.
A turn is limited by `budget.max_usd` (`$1` by default) and the task by
`budget.daily_usd` per UTC day; the global `budgets.daily_usd` applies on top. The
action's `budget.max_usd` replaces `defaults.chat.budget.max_usd`; the task's own
`budget.max_usd`, when smaller, applies to each turn as well. See
[How budgets combine](../reference/task.md#how-budgets-combine).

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
- sets `context.compact_at` at or above `context.max_tokens`, or `context.keep_recent` at
  or above `context.compact_at` (when both are written)
- names a tool in `tools` that does not exist, or one twice, or has an `inspect` or
  `confirm` pattern that is not a task name with `*`
- sets `confirm_timeout` below `10s` or above `30m`

Validated from `agent.yaml`, it also refuses a provider that is not of type `anthropic`,
a model or a summary model without a price, context sizes that contradict
`defaults.chat.context`, a missing `system_file`, and a connector that is not a
running-process connector with `send`, a connector without `ask` when `confirm` is set,
and a name in `tasks` that is not a task, is a `chat` task or has `chat: false`. Of the `skills`, it refuses a directory that does
not exist, a file, a directory without a `SKILL.md` that has a `name` and a
`description` (a `SKILL.md` that links out of the directory does not count), a directory
that is or holds one of the daemon's own files listed under [Skills](#skills), and two
skills with the same name. It warns about a description longer than 1024 characters.
Run outside the systemd unit, `oa validate` does not know the credentials directory of
`systemd-credentials` unless `secrets.dir` names it; the daemon checks it at start and on
reload. It warns when:

- the connector has no `typing` op (with event types in the trigger, a report whose chain
  did not begin in a chat then fails) or no `emit_sent: true`;
- a pattern in `tasks` names no task chat could start;
- an entry in `confirm` names no task chat may start, by `run_task` or by an event it
  may publish, so it does nothing;
- an `events` pattern matches the trigger of a task in `confirm`, so `emit_event`
  refuses those events unless the filter leaves the task out;
- a task chat may start without a tap publishes, by `emit` or as its outcome, an event
  type that the trigger of a task in `confirm` takes;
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
`emit` rules run too. So does a run whose message the conversation already held: it has
`reply: null` and `duplicate`, `{ "message_id": "812", "entry_id": 41 }`, the message's
id and its entry in `oa chat log`. Route only real replies with a `when`:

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
| `connector` | yes | | the chat connector the conversation lives on; it needs `send`. `chat`, when no connector has that name, means [every chat connector](#several-chats) |
| `report_to` | no | with `connector: chat`, the other chats | more chat connectors that get the reply of an [event turn](#event-turns) whose event began in no chat; `[]` for none |
| `provider` | no | `defaults.chat.provider`, else `defaults.llm.provider` | a provider of type `anthropic` |
| `model` | no | `defaults.chat.model` (`claude-sonnet-5`) | the model; it needs a price |
| `effort` | no | `defaults.chat.effort` (`low`) | `low`, `medium` or `high`; Haiku 4.5 ignores it |
| `max_tokens` | no | `defaults.chat.max_tokens` (4096) | the output cap of each model call, up to 128000 |
| `system` | no | | the assistant's instructions, inline; no `${…}` |
| `system_file` | no | | the same from a file under the configuration directory; not with `system` |
| `skills` | no | | up to 32 [skill](#skills) directories, relative to the configuration directory or absolute |
| `max_tool_calls` | no | `defaults.chat.max_tool_calls` (8) | the most tool calls one turn may make, 0 to 64 |
| `debounce` | no | `defaults.chat.debounce` (`2s`) | how long a turn waits before it reads the chat; `0s` for none |
| `budget.max_usd` | no | `defaults.chat.budget.max_usd` (`1`) | the most one turn may spend on model calls |
| `budget.daily_usd` | no | `defaults.chat.budget.daily_usd` | the most the task may spend per UTC day |
| `context.max_tokens` | no | `defaults.chat.context.max_tokens` (30000) | the hard limit on the estimated size of the conversation after the summary sent with each call, 1000 to 1000000 |
| `context.compact_at` | no | `defaults.chat.context.compact_at`, else two thirds of `max_tokens` (20000) | compact when a call read more input tokens than this, as the provider reports them (the whole input); below `max_tokens` |
| `context.keep_recent` | no | `defaults.chat.context.keep_recent`, else a fifth of `max_tokens` (6000) | the estimated tokens of the newest messages a compaction keeps as they are; below `compact_at` |
| `context.idle` | no | `defaults.chat.context.idle` (`6h`) | compact before the first call of a turn when the assistant's last answer is older than this; `never` for no such compaction |
| `context.summary_model` | no | `defaults.chat.context.summary_model` (`claude-haiku-4-5`) | the model that writes the summary, on the conversation's provider; it needs a price |
| `messages.budget` | no | `defaults.chat.messages.budget` | posted when a budget refuses a call |
| `messages.failure` | no | `defaults.chat.messages.failure` | posted when the turn fails for good |
| `messages.refusal` | no | `defaults.chat.messages.refusal` | posted when the model refuses |
| `messages.cut` | no | `defaults.chat.messages.cut` | put after a reply cut off at `max_tokens` |
| `tasks` | no | none | the tasks `run_task` may start and `cancel_run` may cancel: names, or patterns with `*` |
| `events` | no | none | the event types `emit_event` may publish, as trigger patterns |
| `wait` | no | `defaults.chat.wait` (`10s`) | how long `run_task` waits for the run to end, `0s` to `2m` |
| `confirm` | no | none | the tasks `run_task` starts only after a person taps the question it posts: names, or patterns with `*` |
| `confirm_timeout` | no | `5m` | how long that question waits for a tap, `10s` to `30m`; the conversation is held meanwhile |
| `tools` | no | every tool | the [tools](#tools) the assistant may use, by name; `[]` for none |
| `inspect` | no | every task | the tasks whose runs the assistant may see: task names, `*` for any run of characters |

`defaults.chat` in [`agent.yaml`](../reference/agent-yaml.md#defaults-for-tasks) holds
the same fields except `connector`, `system`, `system_file`, `tools`, `inspect`,
`skills`, `tasks`, `events`, `confirm` and `confirm_timeout`, plus `timeout`. A change there applies from the next
turn on.
