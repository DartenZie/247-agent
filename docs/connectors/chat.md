# Chat

The chat connector is a bot for the human-in-the-loop parts of a workflow: it tells you
what happened, and it asks you before anything high-impact is published. It speaks to one
chat service, which `backend` names:

| Service | `backend` | Public address needed | Answers are given by | Page |
|---|---|---|---|---|
| Telegram | `telegram` (default) | no | buttons | [below](#set-up-telegram) |
| Matrix | `matrix` | no | keycap reactions | [below](#set-up-matrix) |
| Slack | `slack` | no | buttons | [Slack](chat/slack.md) |
| Discord | `discord` | no | buttons | [Discord](chat/discord.md) |
| WhatsApp | `whatsapp` | yes | buttons or a list | [WhatsApp](chat/whatsapp.md) |
| Signal | `signal` | no, but a `signal-cli` daemon | keycap reactions | [Signal](chat/signal.md) |
| Microsoft Teams | `teams` | yes | buttons | [Teams](chat/teams.md) |
| Facebook Messenger | `messenger` | yes | buttons | [Messenger](chat/messenger.md) |
| Google Chat | `google-chat` | no | buttons | [Google Chat](chat/google-chat.md) |
| Mattermost | `mattermost` | no | keycap reactions | [Mattermost](chat/mattermost.md) |
| LINE | `line` | yes | buttons | [LINE](chat/line.md) |

A service that needs a public address sends its messages to you over HTTPS, so the
connector must sit behind a reverse proxy with a certificate.

It is a **push-style** connector: it emits every message in the configured chat as a
`chat.message` event. `send` posts a message; `ask` posts a question with options and
emits the answer as a `chat.reply` event carrying the correlation id the asking task
passed in, which is what a [`wait`](../tasks/wait.md) step matches on. `typing` shows
that the bot is working. With `emit_sent: true`, every message the bot posts also
becomes a `chat.sent` event. Ops and events are the same on every service, so a task file
does not change when the service does. This page describes them, with the details of
Telegram and Matrix; the page of another service lists what is different there.

To have a model answer what people write in the chat, add a [`chat`](../tasks/chat.md)
task on top of this connector.

## Use several chats

Give each service its own manifest, named after it:

```yaml
name: telegram
exec: ["247-agent-connector-chat"]
emits: [chat.message, chat.reply, chat.sent]
ops: [send, ask, typing, questions, answer, close]
config: { backend: telegram, token: "${secrets.telegram_token}", chat_id: "${secrets.telegram_chat_id}", emit_sent: true }
```

```yaml
name: slack
exec: ["247-agent-connector-chat"]
emits: [chat.message, chat.reply, chat.sent]
ops: [send, ask, typing, questions, answer, close]
config: { backend: slack, bot_token: "${secrets.slack_bot_token}", app_token: "${secrets.slack_app_token}", chat_id: C0123456789, emit_sent: true }
```

A task that says `connector: chat` then means **all of them**: `send` posts to every
chat, `ask` asks in every chat, and a [`chat` task](../tasks/chat.md) answers in whichever
chat it was written to. A task that says `connector: slack` means Slack alone.

To use only some of them, list them in [`agent.yaml`](../reference/agent-yaml.md):

```yaml
chat: { connectors: [telegram, slack] }
```

The order matters once: a message that must go to one chat, such as a `chat` task's turn
about an event that began in no chat, belongs to the first one.

A connector counts as a chat when its manifest has `chat.message` in `emits` and allows
`send`.

> [!WARNING]
> A connector that is itself named `chat` keeps that name: `connector: chat` means only
> that one, and the others get nothing. Rename it, for example to `telegram`, when you add
> a second chat. Its stored state and conversations belong to the old name, so open
> questions can no longer be answered, messages waiting on the service are skipped with
> `initial: none`, and an assistant starts a new conversation. Change `source == 'chat'`
> in your filters too.

What the operations do with several chats:

- **`send`** returns `{ delivered: [{ connector, message_id, … }], failed: [{ connector, error }] }`.
  When some chats fail with a [transient error](../tasks/connector.md#failures), the run
  is retried under the task's `retry` policy, and a chat that has the message does not get
  it twice. On the last attempt the run succeeds if any chat got the message, and fails if
  none did.
- **`ask`** takes the first answer from any chat. It closes the question in the others,
  which say "Answered in slack: Approve". You get one `chat.reply`; its `source` is the
  chat that answered. The run fails only if no chat could show the question.
- **`chat_id`, `reply_to`** belong to one service. With either, the call goes only to the
  chat the task's event came from, and fails when the event came from no chat.
- **`questions`, `answer`** are about one chat: name its connector.
- A `parse_mode` goes to every chat. Prefer plain text or `HTML`: a service without HTML
  shows the text without its tags, but the Markdown modes are sent as typed.

Leave `close` in each manifest's `ops`: the daemon calls it to close a question that
another chat answered.

## Set up Telegram

1. **Create the bot.** Talk to [@BotFather](https://t.me/BotFather), send `/newbot` and
   follow the prompts. The reply contains the token (`123456789:AAF…`). Store it as the
   secret `chat_token`.
2. **Find the chat id.** Open a chat with the new bot and send it any message. In a
   group, add the bot and write to it; bots see all group messages only with privacy
   mode off (`/setprivacy` in BotFather), otherwise only commands and replies to the
   bot. Then read the id from the update your message produced:

   ```sh
   curl -s "https://api.telegram.org/bot<token>/getUpdates" | jq '.result[].message.chat.id'
   ```

   A private chat has a positive id, a group a negative one (`-100…` for supergroups).
   Store it as `chat_id`; a public channel can also be addressed as `@channelname`.
3. **Make sure no webhook is set** on the bot, since polling fails with a 409 while one
   is: `curl -s "https://api.telegram.org/bot<token>/deleteWebhook"`.

The bot polls only while the daemon runs. Messages sent while it was down are delivered
on the next start (Telegram keeps them for 24 hours), except on the very first start with
`initial: none`, which skips whatever accumulated before the connector existed.

## Set up Matrix

1. **Register a user for the bot** on your homeserver (Synapse:
   `register_new_matrix_user`, or any client) and invite it to the room your workflows
   use. At start the connector joins every configured room, which accepts the invite and
   resolves aliases.
2. **Log in once for an access token** and store it as `chat_token`:

   ```sh
   curl -s -XPOST https://matrix.example.org/_matrix/client/v3/login \
     -d '{"type":"m.login.password","identifier":{"type":"m.id.user","user":"bot"},"password":"…","initial_device_display_name":"247-agent"}' | jq -r .access_token
   ```

   Do not log that device out: it invalidates the token.
3. **Find the room id** under the room's settings → Advanced in Element
   (`!AbCdEf:example.org`); an alias such as `#ops:example.org` works too.

> [!WARNING]
> The room must not be end-to-end encrypted. The connector speaks the plain Client-Server
> API and ignores an encrypted room after logging it once. Use an unencrypted room on a
> homeserver you run; messages to and from the bot then stay on that server.

## Manifest

```yaml
name: chat
exec: ["247-agent-connector-chat"]
transport: stdio
emits: [chat.message, chat.reply, chat.sent]
ops: [send, ask, typing, questions, answer, close]
config:
  backend: telegram                     # the default; see the table above
  token: "${secrets.chat_token}"        # the bot token from BotFather
  chat_id: "${secrets.chat_id}"         # the chat the bot talks to: a number, or @channelname
  allowed_chat_ids: []                  # more chats whose messages are relayed; send/ask may target them
  approvers: [987654321]                # Telegram user ids whose answer counts; omit to let anyone answer
  poll_timeout: 30                      # long-poll wait in seconds, 0..50
  initial: none                         # first start with no stored cursor: skip the backlog | all
  ask_options: [Approve, Reject]        # default options of ask; the first one means "approved"
  pending_limit: 200                    # unanswered questions remembered
  api_base: https://api.telegram.org    # only a local Bot API server changes this
  timeout: 30000                        # per API call, ms
  emit_sent: false                      # true: a chat.sent event for every message the bot posts
```

The same connector on Matrix:

```yaml
name: chat
exec: ["247-agent-connector-chat"]
transport: stdio
emits: [chat.message, chat.reply, chat.sent]
ops: [send, ask, typing, questions, answer, close]
config:
  backend: matrix
  homeserver: https://matrix.example.org   # the client API base of the bot's homeserver
  token: "${secrets.chat_token}"           # the bot user's access token
  chat_id: "!AbCdEf:example.org"           # a room id, or an alias like "#ops:example.org"
  allowed_chat_ids: []
  approvers: ["@miro:example.org"]        # Matrix user ids whose answer counts; omit to let anyone answer
  poll_timeout: 30                         # /sync wait in seconds, 0..120
  initial: none
  ask_options: [Approve, Reject]           # at most 10 on Matrix
  pending_limit: 200
  timeout: 30000
  emit_sent: false
```

> [!WARNING]
> Quote Matrix room ids and aliases in YAML: `!` and `#` are YAML syntax.

`chat_id` is not a secret in the strict sense: it is the address messages come from, so
it appears in event payloads and therefore in the database. Keeping it in the secrets
backend just keeps it out of the config files.

### Config keys

These keys mean the same on every service, though ids and limits differ. The defaults and
ids shown are those of Telegram and Matrix:

| Key | Default | Meaning |
|---|---|---|
| `backend` | `telegram` | the service, from the [table above](#chat) |
| `token` | required | the bot token or the Matrix access token; other services name their credentials otherwise |
| `chat_id` | required | Telegram: a numeric id or `@channelname`. Matrix: a room id `!…:server` or alias `#…:server` |
| `allowed_chat_ids` | `[]` | more chats or rooms whose messages are relayed; `send` and `ask` may target them |
| `approvers` | unset | the users who may answer an `ask`. Telegram: numeric user ids (`from.id`). Matrix: user ids `@…:server`. Unset, anyone in an allowed chat may answer. See [Restrict who can answer](#restrict-who-can-answer) |
| `initial` | `none` | on the first start with no stored cursor, `none` skips the backlog, `all` delivers it |
| `ask_options` | `[Approve, Reject]` | the options of an `ask` without its own; the first means "approved". 1 to 20 on Telegram, 1 to 10 on Matrix |
| `pending_limit` | `200` | how many questions are kept in state, newest first; an older question can no longer be answered |
| `timeout` | `30000` | per API call, in milliseconds; a long poll adds `poll_timeout` on top |
| `emit_sent` | `false` | emit a [`chat.sent`](#chatsent) event for every message `send` and `ask` post |

Telegram only: `poll_timeout` (`30`, 0 to 50 seconds; 0 is short polling) and `api_base`
(`https://api.telegram.org`). Matrix only: `homeserver` (required) and `poll_timeout`
(`30`, 0 to 120 seconds).

## Ops

### `send`

```yaml
args: { text: "Published: ${event.payload.summary}", parse_mode: HTML, reply_to: "${event.payload.message_id}" }
```

Posts `text` to the configured chat, or to a `chat_id` from `allowed_chat_ids`. Result
`{ message_id, chat_id, message_ids }`. `parse_mode` is `HTML`, `Markdown` or `MarkdownV2`; plain text
when unset. With a parse mode, special characters in templated values must be escaped by
the task. `reply_to` quotes a message: a message id on Telegram, an event id (`$…`) on
Matrix; the wrong kind is refused. On Matrix, `HTML` becomes the room's formatted body
with a tag-stripped plain text; the Markdown modes are sent as typed.

| Arg | Meaning |
|---|---|
| `text` | the message, required |
| `parse_mode` | `HTML`, `Markdown` or `MarkdownV2`; plain text when unset |
| `reply_to` | the message to quote |
| `chat_id` | the configured chat when unset, or one of `allowed_chat_ids` |
| `correlation_id` | carried by the [`chat.sent`](#chatsent) event, which threads under it |
| `ref` | an idempotency key, up to 200 characters; see [Send once with `ref`](#send-once-with-ref) |

**Long messages.** Plain text over the backend's limit goes out as several messages:
4096 characters on Telegram, and on Matrix 61,184 bytes of the text written as a JSON
string, so a quote or a line break counts two bytes and `é` counts two. A Matrix event
may be 65,536 bytes; the connector leaves 4,352 bytes of that for the rest of the
message's content and for what the homeserver adds around it. The text is cut at the
last blank line that fits, otherwise at the last line break, otherwise at the last
space, otherwise exactly at the limit. Only the first part quotes `reply_to`. When the
service rate-limits a part, the connector waits as long as it asks and posts the part
again, up to 4 attempts and 20 seconds of waiting per call. A longer wait fails the
call.
`message_id` is the first part's id and `message_ids` lists every part in order; for a
message that fits, `message_ids` has one element.

Text with a `parse_mode` is never split, because a cut could fall inside a tag or a
code block. It goes out as one message. If it is over the limit, the backend refuses it
and the run fails without retry. Shorten such a text, or send it without a parse mode.

### `ask`

```yaml
args:
  text: "Site change ready: ${event.payload.summary}\nApprove?"
  correlation_id: ${event.correlation_id}
  options: [Approve, Reject]          # optional; ask_options otherwise
```

Posts the question with its options and remembers it in state under the connector's
`pending` key. Result `{ message_id, chat_id, options }`. The answer arrives later as a
`chat.reply` event. Pass `correlation_id: ${event.correlation_id}` so the waiting task can
match its own question. `ask` takes `text`, `parse_mode`, `reply_to`, `chat_id` and
`ref` as `send` does, and:

| Arg | Meaning |
|---|---|
| `correlation_id` | carried by the `chat.reply` with the answer, and by the question's `chat.sent` |
| `options` | the options, 1 to 20 on Telegram and 1 to 10 on Matrix; `ask_options` when unset |
| `tap_only` | `true` marks a question that only a tap answers; see below |
| `question_id` | one id for a question asked in several chats, so that only the first answer counts; the daemon sets it |

A question is never split. `tap_only: true` is stored with the question and carried by
its `chat.sent` event, for an assistant that answers questions on the human's behalf:
such an assistant must leave a tap-only question to the human. A tap, a reaction and
the human's own reply naming an option still answer it.

- **Telegram** shows one inline button per option (up to three in a row). Tap one, or
  reply to the question with the text of an option, case-insensitively.
- **Matrix** has no buttons. The question lists `1️⃣ Approve`, `2️⃣ Reject`, … and the bot
  reacts to its own message with those keycaps, so answering is one tap on a reaction.
  Replying to the question (or in its thread) with an option's text, its number or its
  keycap answers too. At most 10 options.

### `typing`

```yaml
args: {}                               # or { chat_id: "-1001234" }
```

Shows "typing…" under the bot's name in the configured chat, or in a `chat_id` from
`allowed_chat_ids`, for about five seconds. The bot's next message through `send` or
`ask` clears it sooner. Result `{ chat_id }`. To keep the indicator up during longer
work, call `typing` again every four seconds.

### `questions`

```yaml
args: {}                               # or { chat_id: "-1001234" }
```

Lists the open questions of the configured chat, or of a `chat_id` from
`allowed_chat_ids`, oldest first. A question is open until someone answers it, or until
`pending_limit` newer questions push it out. Result:

```json
{ "chat_id": "123456789",
  "questions": [ { "message_id": 815, "chat_id": "123456789", "text": "Deploy the site?",
                   "options": ["Approve", "Reject"], "tap_only": false,
                   "correlation_id": "cor_01J…", "asked_at": "2026-06-01T08:00:00.000Z" } ] }
```

`text` is the question's first 500 characters, or `null` for a question asked before the
connector kept its text.

### `answer`

```yaml
args:
  message_id: 815
  option: Approve
  from: { id: 987654321, name: "Miro P", username: miro }
```

Answers an open question for the user in `from`, as if that user had tapped `option`. A
[`chat` task](../tasks/chat.md#answering-questions) calls it when a person answers a
question in their own words. The answer goes through the same checks as a tap:

- The question must be open in the chat (`chat_id`, or the configured chat).
- A `tap_only` question is refused.
- With `approvers` set, `from.id` must be one of them.
- `option` must be one of the question's options, written exactly as listed. `approve`
  for `Approve` is refused.

Each refusal fails the call without retry and changes nothing. Otherwise the first answer
wins, as with a tap: a [`chat.reply`](#chatreply) is emitted with `from`,
`answer_message_id` and the call's `ref`, the buttons are removed, and the bot posts
`Recorded <name> (<handle>)'s answer: <option>` in reply to the question. The handle is
the Telegram `@username`, or `id <id>` without one, or the Matrix user id. Line breaks and
other control characters in the name are shown escaped, such as `\u000a`, so a name cannot
fake a second line. Result `{ message_id, chat_id, choice, approved, correlation_id, from }`.

| Arg | Meaning |
|---|---|
| `message_id` | the question's `message_id`, as `ask` or `questions` gave it |
| `option` | one of the question's options |
| `from` | the user the answer is recorded for: `id`, `name`, `username` as in a `chat.message` |
| `chat_id` | the question's chat; the configured chat when unset |
| `answer_message_id` | the message whose words were the answer; carried by the `chat.reply` |
| `ref` | makes a repeat safe: a call with a `ref` that already answered returns that first result and answers nothing |

The connector stores the answer with the question before it emits the `chat.reply`. If
the connector stops in between, the repeat with the same `ref`, or the next tap on the
question, emits it, removes the buttons and posts the confirmation. The question then
stays in `pending`, marked answered, until newer questions push it out. Answered
questions go first, so they never push out an open one.

> [!WARNING]
> The connector believes the `from` it is given. Whatever calls `answer` can answer any
> question in the name of any user, approvers included. A [`connector`
> step](../tasks/connector.md) that calls it records the answer for the `from` its task
> passes, so whoever can start that task chooses who answered. An
> [agent](../tasks/agent.md#connector-operations-as-tools) never gets `answer` from a
> grant of every operation, only when its task names it in `ops`, and `oa validate`
> warns then. The `chat` action takes the user from the chat, never from the model
> ([Security](#security)).

### `close`

```yaml
args: { question_id: "run_01J…:0", text: "Answered in slack: Approve" }
```

Closes the open question that was asked with this `question_id`: its buttons go, it takes
no more answers, and no `chat.reply` is emitted. `text`, when given, is posted in reply to
it. Result `{ closed }`: `0` when no such question is open. The daemon calls it when a
question was [asked in several chats](#use-several-chats). Like `answer`, an agent gets
it only when its task names it in `ops`.

### Send once with `ref`

A `ref` makes `send` and `ask` safe to call again. A call that repeats a `ref` the
connector remembers returns the first call's result and posts nothing. Use one `ref` per
message, built from something stable, such as the run id and a counter. The connector
remembers the newest 500 refs in its state, so they survive a restart. A `ref` that
`send` used is refused for `ask`, and the other way round.

With each `ref` the connector stores a hash of the message, never its text. The hash
covers the parts as split, the chat, `options`, `tap_only`, `correlation_id`,
`reply_to` and `parse_mode`. What a repeat does depends on it:

- **The same message.** The repeat posts the parts that are missing, if a split message
  failed partway, and emits the `chat.sent` events again; the daemon drops those it
  already has. Each part is remembered as soon as it is posted. On Matrix, the repeat
  of a question that is still open also adds the keycap reactions a crash left out.
- **Another message, the first one complete.** The repeat returns the first call's
  result, posts nothing, emits nothing and logs that the `ref` was reused.
- **Another message, the first one incomplete.** The call fails without retry, and
  nothing is posted: parts of two texts never end up in one message. A text that now
  splits otherwise, because the limit changed, counts as another message.

What a repeat after a crash can still post twice depends on the backend:

- **Matrix.** The transaction id of each message derives from the `ref`. When the
  connector posted a message but died before it remembered the `ref`, the repeat sends
  the same transaction id, and the homeserver answers with the first message instead of
  posting it again. Synapse remembers a transaction id for at least 30 minutes. A repeat
  that comes after the homeserver forgot the transaction id, or after the bot's access
  token changed, posts again. For the same reason, a timeout or a `5xx` on a `send` or
  `ask` with a `ref` is transient, and the run is retried under the task's `retry`
  policy.
- **Telegram.** The Bot API has no transaction id. Between the moment Telegram accepts
  a message and the moment the connector stores the `ref` in the daemon, a crash leaves
  the message posted and the `ref` unknown. The repeat then posts the message, or the
  part of a split message, again. For a question, the connector saves it as open
  before it stores the `ref`. A crash before the question is saved leaves a first copy
  whose taps get "already answered"; the repeat's buttons work. A crash between the two
  leaves both copies open: each answers once, so the question can produce two
  `chat.reply` events with its `correlation_id`. A task that waits for the reply takes
  the first.

Without a `ref`, a repeat always posts again, and a split message that fails after its
first part fails the run without retry.

### Restrict who can answer

By default, anyone in an allowed chat can answer a question. To let only some users
answer, for example the people who may approve a deploy, list them in `approvers`:

- On Telegram, use the numeric user id. It is `from.id` in a `chat.message` event from
  that user. Do not use the username: a user can change it, and someone else can then
  take it.
- On Matrix, use the user id, such as `@miro:example.org`.

An answer from any other user does not emit a `chat.reply`, and the question stays open.
The connector logs a line with the question and the user id. A button tap gets "You may
not answer this question." A text reply from that user becomes an ordinary `chat.message`
with `reply_to_question: null`, so it does not end a `wait` on feedback either.

Each question is answered once: the first answer closes it and removes the buttons from
the message, and the bot confirms with `Recorded: <choice>`, or with `Recorded <name>
(<handle>)'s answer: <choice>` for an [`answer`](#answer). Later taps get "already
answered".

### Errors

Telegram or a homeserver that cannot be reached, a rate limit (`429`) and `503` are
[transient](../tasks/connector.md#failures): the calling run is retried under the task's `retry` policy. A timeout, a broken
connection or another `5xx` after `send` or `ask` went out fails the run instead, since
the message may already be in the chat. On Matrix, a `send` or `ask` with a `ref` is the
exception: the homeserver drops the repeat, so these errors are transient there too
([Send once with `ref`](#send-once-with-ref)). Every other error, such as a `chat_id` that is not allowed or a
chat the bot cannot post to, fails the calling run without retry.

## Events

Every event carries a `dedup_key`, so a replayed update never produces a second event.
The event's `source` is the manifest's `name`.

### `chat.message`

Every text or captioned message in an allowed chat. Edited messages, notices from other
bots and the bot's own messages are ignored. `dedup_key: chat:message:<chat_id>:<message_id>`.

```json
{ "text": "Please also update the opening hours", "message_id": 812, "chat_id": "123456789",
  "from": { "id": 987, "name": "Miro P", "username": "miro" },
  "date": "2026-06-01T08:00:00.000Z", "reply_to": null, "reply_to_question": null,
  "forwarded": false }
```

`forwarded` is true for a message forwarded from somewhere else on Telegram: its text is
not its sender's own words. Matrix marks no forward, so it is always `false` there.

`reply_to_question` is the `correlation_id` of the open question that the message replies
to without naming one of its options. It is `null` for any other message, and for a reply
to a question asked without a `correlation_id` or from a user not in `approvers`. The question stays open. A `wait` ends on
its first match, so this filter ends with either the answer or the feedback, and the task
arms another wait to get the answer after feedback:

```yaml
for:
  type: "chat.*"
  filter: "(type == 'chat.reply' && payload.correlation_id == '${event.correlation_id}') || payload.reply_to_question == '${event.correlation_id}'"
```

`from.id` and `from.username` are `null` for anonymous senders such as channel posts. On
Matrix, ids are strings: `message_id` and `reply_to` are event ids, `chat_id` is the room
id (also when the config names an alias), `from.id` and `from.username` are the user id
and `from.name` the display name. A reply that answers an open question is not a
`chat.message`; it becomes the `chat.reply` below.

### `chat.reply`

The answer to an `ask`. The event's own `correlation_id` is the one `ask` received, so
the reply threads under the run that asked, and `payload.correlation_id` repeats it for
the `wait` filter. `dedup_key: chat:reply:<chat_id>:<question message_id>`, or
`chat:reply:question:<question_id>` for a question asked in several chats, whose payload
also has the `question_id`.

```json
{ "correlation_id": "cor_01J…", "approved": true, "choice": "Approve", "text": "Approve",
  "from": { "id": 987, "name": "Miro P", "username": "miro" },
  "message_id": 815, "chat_id": "123456789", "answer_message_id": null, "ref": null }
```

`approved` is true when the chosen option is the first one, so with custom options such
as `[Deploy now, Tomorrow, Cancel]` you get `approved: true` for `Deploy now` and read
`choice` for the rest. `text` is the option label, or the typed text of a reply, whose own
id is then `answer_message_id`. `ref` is the `ref` of the [`answer`](#answer) call that
recorded it, and `null` for a tap or a reply. The daemon gives a `chat.reply` that a
[`chat` task](../tasks/chat.md#answering-questions) caused that chat's origin, so a task
with `chat: false` neither starts nor resumes on it.

### `chat.sent`

Emitted only with `emit_sent: true`: one event for every message `send` and `ask` post,
and one for each part of a split message. It records what the bot said, including the
notifications and questions of other tasks. The event's `correlation_id` is the one the
op received, when it received one. `dedup_key: chat:sent:<chat_id>:<message_id>`.

```json
{ "kind": "question", "text": "Deploy the site?", "message_id": 815, "chat_id": "123456789",
  "options": ["Approve", "Reject"], "tap_only": false, "correlation_id": "cor_01J…",
  "ref": null, "reply_to": null, "part": 1, "parts": 1, "date": "2026-06-01T08:00:00.000Z" }
```

| Field | Meaning |
|---|---|
| `kind` | `message` for `send`, `question` for `ask` |
| `text` | this part's text; for a question, the `text` given to `ask`, without the option list Matrix adds |
| `message_id`, `chat_id` | the posted message, as the op's result names it |
| `options` | the question's options; `null` for a message |
| `tap_only` | the question's `tap_only`; `false` for a message |
| `correlation_id` | the op's `correlation_id`, or `null` |
| `ref` | the op's `ref`, unchanged, or `null`; every part of a split message carries it |
| `reply_to` | what the message quotes; `null` from the second part on |
| `part`, `parts` | this part's number, from 1, and the number of parts |
| `date` | when the first part was posted |

The event is emitted after the message is posted. If the daemon cannot take the event,
the connector logs it and the op still succeeds. A crash between posting and emitting
loses the event, unless the op is repeated with the same `ref`: the repeat emits the
events again, and the daemon drops the ones it already has. A question's `chat.sent`
comes before its `chat.reply`.

> [!WARNING]
> A `chat.sent` event has no parent, so the daemon's limits on event chains do not see a
> loop through it. A task triggered by `chat.*` that posts to the chat would start
> itself again with every message it sends. Name the types a task needs, as in
> `type: [chat.message, chat.reply]`. `oa validate agent.yaml` warns about a trigger
> whose wildcard matches `chat.sent` while a connector has `emit_sent: true`, whatever
> its filter.

A `wait` on `chat.*` sees `chat.sent` too. A question's own `chat.sent` carries the
question's `correlation_id`, so a filter such as `payload.correlation_id == '…'` ends
the wait on the question itself, before anyone answers. Match `type == 'chat.reply'` in
the filter, or wait on `chat.reply` alone.

## Security

- Only messages from `chat_id` and `allowed_chat_ids` are relayed; anything else is
  dropped and logged once per chat, so a stranger who finds the bot cannot inject events.
  `send` and `ask` refuse any other target too.
- A `chat.reply` is emitted only for a question this connector asked, and only once.
  With `approvers` set, only those users can answer. Without it, anyone in an allowed
  chat can approve, so set it when the chat has more than one member.
- The manifest's `ops` list is the boundary: a copy of the manifest for an agent should
  list neither `send`, `ask` nor `answer`.
- `answer` records an answer for whichever user its caller names, and `approvers` is
  checked against that user. The daemon's `chat` action names the person who wrote in
  the chat. A `connector` step of any task can name anyone, so whoever can start a task
  that calls `answer` decides who approves. An agent gets `answer` only when its task
  names it in `mcp_servers` `ops`.
- `chat.sent` events, like `chat.message`, store what was said in the database.

## Tasks

An approval gate and a notifier:

```yaml
tasks:
  - name: approve_change
    trigger: { kind: event, type: site.change_ready }
    action:
      kind: sequence
      steps:
        - kind: connector
          connector: chat
          op: ask
          args:
            text: "Site change ready: ${event.payload.summary}\nApprove?"
            correlation_id: ${event.correlation_id}
        - kind: wait
          for: { type: chat.reply, filter: "payload.correlation_id == '${event.correlation_id}'" }
          timeout: 24h
          on_timeout: fail
        - kind: shell
          when: "steps[1].payload.approved == `true`"
          cwd: ${event.payload.worktree}
          cmd: ["git", "push", "origin", "HEAD:main"]

  - name: notify
    trigger: { kind: event, type: ["task.*.failed", budget.exceeded] }
    action:
      kind: connector
      connector: chat
      op: send
      args: { text: "[247-agent] ${event.type}: ${event.payload.error || event.payload.spent_usd}" }

  - name: status
    trigger: { kind: event, type: chat.message, filter: "starts_with(payload.text, '/status')" }
    action:
      kind: connector
      connector: chat
      op: send
      args: { text: "All good.", reply_to: "${event.payload.message_id}" }
```

> [!TIP]
> Match the reply on `correlation_id`, never on "the next reply". Two questions can be
> open at once.

## State

The keys of Telegram and Matrix; `pending` and `refs` are the same on every service.

| Key | Backend | Value |
|---|---|---|
| `offset` | Telegram | the next update id to ask for; written after every handled update, so a restart does not replay |
| `since` | Matrix | the sync token; written after every handled batch, `null` after the homeserver rejected it |
| `pending` | every | the open questions, newest `pending_limit` kept, with their text, options, correlation id and `tap_only`; a question an `answer` closed stays, marked answered, until newer ones push it out, before any open one |
| `refs` | every | the newest 500 `ref`s of `send` and `ask`, each with its chat, message ids, number of parts, options and the hash of the message; an entry of another shape is dropped with a log line |

Inspect them with `GET /v1/state/<connector name>`. Deleting `offset` with `initial: all` replays the
last 24 hours of Telegram updates; the events are deduplicated, and taps on answered
questions only get "already answered". An update whose
handling fails is retried on the next poll; after three attempts it is skipped with a log
line. While the daemon's socket is unreachable, as during a start, stop or restart, the
update waits for the daemon and the attempts are not counted. Telegram keeps an update
for 24 hours. Poll failures back off from 1 s to 30 s, or wait as long as the service
asks on a rate limit.

A Matrix room with more than 50 new events between two syncs, after downtime or in a busy
room, has the rest fetched with `/rooms/{room}/messages` and handled first, oldest first. A
failed fetch is retried with the batch. Older events are skipped, with a log line, when
the gap holds more than 2000 events, when the homeserver refuses to page through it, or
when the fetch fails three times in a row, so that one room does not hold up the others.

When a sync with the stored `since` token gets a `400` and a sync without it does not,
for example after a homeserver reset, the homeserver rejected the token. The connector
logs it, sets `since` to `null` and syncs again as on a first start, so `initial`
decides whether the backlog is delivered.
