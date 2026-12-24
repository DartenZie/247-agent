# Chat on Mattermost

This page connects the [chat connector](../chat.md) to a channel on your own Mattermost
server: the bot posts there, asks questions, and turns what people write into events. The
[ops](../chat.md#ops), the [events](../chat.md#events) and the shared config keys are
described on the chat page.

You need:

- a Mattermost server that the daemon can reach over HTTP or HTTPS. The daemon opens every
  connection itself, so it needs no public URL and works behind NAT;
- a system admin of that server, once, to allow bot accounts.

## Set up

1. **Allow bot accounts.** In the System Console, open **Integrations → Bot Accounts** and
   set **Enable Bot Account Creation** to true.
2. **Create the bot.** In the product menu, open **Integrations → Bot Accounts** and select
   **Add Bot Account**. Keep the role **Member**; the bot needs no permission to post to all
   channels.
3. **Store the token.** Mattermost shows the bot's token once, after you create the bot.
   Store it as the secret `mattermost_token`.
4. **Add the bot to the channel.** Invite the bot to the team first, then add it to the
   channel like any other user. The bot receives messages only from channels it is a member
   of, public channels included.
5. **Find the channel id.** Open the channel's info panel; the id is the 26 letters and
   digits after **ID:**. The channel's name does not work.
6. **Find the user ids** for [`approvers`](../chat.md#restrict-who-can-answer), if you want
   to restrict who can answer:

   ```sh
   curl -s -H "Authorization: Bearer <token>" https://chat.example.org/api/v4/users/username/miro | jq -r .id
   ```

## Manifest

```yaml
name: mattermost
exec: ["247-agent-connector-chat"]
transport: stdio
emits: [chat.message, chat.reply, chat.sent]
ops: [send, ask, typing, questions, answer, close]
config:
  backend: mattermost
  url: https://chat.example.org
  token: "${secrets.mattermost_token}"
  chat_id: 4xp9fdt77pncbef59f4k1qe83o
  approvers: [ygtbtqfpqpyo5qmq3xzsk5zmhr]
  emit_sent: true
restart: { base: 1s, max: 60s }
```

At start the connector checks the token and that the bot is a member of `chat_id`. If either
check fails, the connector stops with an error that says which one.

## What is different here

- **Questions.** Mattermost buttons call a URL that the Mattermost server must reach, so the
  connector uses reactions instead. A question lists `1️⃣ Approve`, `2️⃣ Reject`, …, and the
  bot reacts to it with those keycaps. Tap one to answer. A reply in the question's thread
  with an option's text or number answers too. A question has at most 10 options. When it is
  answered, the bot removes its own reactions; the reaction of the person who answered stays.
- **Threads.** Mattermost has no quoting. `reply_to` posts into the thread of that message.
  For a message a person writes in a thread, `reply_to` is the thread's first post.
- **Questions inside a thread.** If the thread has exactly one open question, a reply in the
  thread counts as a reply to that question, and `reply_to` is the question. If it has
  several, a reply answers none of them and becomes an ordinary `chat.message`, so that an
  "approve" never approves the wrong one. Tap a reaction instead.
- **Formatting.** Mattermost renders every message as Markdown. Text without a `parse_mode`
  is escaped, so it appears as written, and links stay clickable. `HTML` is converted: bold,
  italic, strikethrough, code, preformatted blocks and links are kept, and other tags are
  dropped. `Markdown` and `MarkdownV2` are both sent as typed, as Mattermost's own Markdown.
- **Mentions.** `@all`, `@channel` and `@here` notify nobody, except in a message with
  `parse_mode: Markdown` or `MarkdownV2`. A mention of one user or of a user group still
  notifies.
- **Long messages.** Plain text is split at the server's own limit, but at most 16,383
  characters. Servers with an old database take 4,000. Escaped characters count twice. With
  `reply_to`, every part goes into the thread.
- **Typing.** The indicator shows for about five seconds. A busy server may drop it.
- **Who is relayed.** Messages from other bots, webhooks and plugins are ignored, and so are
  system messages, edits and files without text. Mattermost marks no forwards, so `forwarded`
  is always `false`.
- **Ids.** Message, channel and user ids are strings of 26 letters and digits.

### After a disconnect

When the connection comes back, or the daemon starts again, the connector reads what it
missed: the posts of every channel, in order, and the reactions on open questions. It reads
up to 2,000 posts per channel and logs a line when it skips older ones. A post that was
edited meanwhile arrives with its new text, and a deleted one does not arrive.

### Repeats with `ref`

Mattermost recognises a repeated message for only 30 seconds. If the connector posts a
message and stops before it stores the [`ref`](../chat.md#send-once-with-ref), a repeat after
that time posts the message again. For the same reason, a `send` or `ask` that times out
fails the run without retry, with or without a `ref`.

## Traps

> [!WARNING]
> Anyone in the channel can answer a question unless you set `approvers`. Use user ids, not
> usernames.

- **No messages arrive from a channel in `allowed_chat_ids`.** The bot is not a member of it.
  The connector logs this at start and keeps running for the other channels.
- **The connector keeps reconnecting.** A reverse proxy in front of Mattermost must forward
  WebSocket connections for `/api/v4/websocket`.
- **The connector stops with `sign in: … (401)`.** The token was revoked or the bot is
  disabled. Create a new token in **Integrations → Bot Accounts**.

## Config keys

Keys that only Mattermost has, or that differ here. The [shared keys](../chat.md#config-keys)
are `allowed_chat_ids`, `pending_limit`, `timeout` and `emit_sent`.

| Key | Default | Meaning |
|---|---|---|
| `backend` | required | `mattermost` |
| `url` | required | the server's address, such as `https://chat.example.org`, with its subpath if it has one |
| `token` | required | the bot account's token |
| `chat_id` | required | the channel's id: 26 letters and digits |
| `approvers` | unset | the ids of the users who may answer an `ask` |
| `initial` | `none` | for a channel the connector reads for the first time: `none` skips its backlog, `all` delivers its newest posts, up to 2,000 |
| `ask_options` | `[Approve, Reject]` | the options of an `ask` without its own, 1 to 10 |

## State

`cursors` holds, for each channel, the time of the newest post handled and the ids of the
posts from the minute before it. `pending` and `refs` are as on the
[chat page](../chat.md#state).
