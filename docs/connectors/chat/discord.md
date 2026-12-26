# Chat on Discord

With `backend: discord`, the chat connector is a Discord bot: it relays a channel, a
thread or a direct message, and it asks questions with buttons. This page covers the
set-up and what differs on Discord. For the ops, the events and the keys that every
service shares, see [Chat](../chat.md).

You need a Discord account and a server where you have the **Manage Server** permission.
Discord charges nothing for a bot. The bot opens the connection to Discord itself, so
your server needs no public URL and works behind a router.

## Set up the bot

1. **Create the application.** In the
   [Developer Portal](https://discord.com/developers/applications), create an application
   and open its **Bot** page.
2. **Copy the token.** Click **Reset Token** and store the token as the secret
   `discord_token`. Store it without the word `Bot` in front.
3. **Turn on the Message Content intent.** On the same page, under **Privileged Gateway
   Intents**, turn on **Message Content Intent** and save. Without it, Discord refuses the
   connection.
4. **Invite the bot to your server.** Put the **Application ID** from the **General
   Information** page into this URL, then open it in a browser:

   ```text
   https://discord.com/oauth2/authorize?client_id=<application id>&scope=bot&permissions=274877975552
   ```

   The number stands for **View Channels**, **Send Messages**, **Send Messages in
   Threads** and **Read Message History**. For a private channel, also add the bot to that
   channel under the channel's permissions.
5. **Copy the channel id.** In Discord, open **User Settings**, then **Advanced**, and
   turn on **Developer Mode**. Right-click the channel and choose **Copy Channel ID**.
6. **Copy the user ids** of the people who may approve: right-click a person and choose
   **Copy User ID**. A username is not accepted, because its owner can change it.

To use a direct message, start the connector with a server channel first and write to the
bot. The connector's log then names the id to use:

```text
chat: ignoring message from chat 345678901234567890 (not chat_id or allowed_chat_ids)
```

## Manifest

```yaml
name: discord
exec: ["247-agent-connector-chat"]
transport: stdio
emits: [chat.message, chat.reply, chat.sent]
ops: [send, ask, typing, questions, answer, close]
config:
  backend: discord
  token: "${secrets.discord_token}"
  chat_id: "123456789012345678"
  approvers: ["234567890123456789"]
  emit_sent: true
restart: { base: 1s, max: 60s }
```

> [!WARNING]
> Write every Discord id in quotes. Without them, YAML reads the id as a number and rounds
> its last digits, so the connector refuses it. The same holds for a `chat_id`,
> `message_id` or `reply_to` that you type into a task.

## What is different here

**Channels and threads.** A thread is a channel of its own with its own id. The bot relays
a thread only when `chat_id` or `allowed_chat_ids` names it. To copy its id, right-click
the thread.

**Questions.** `ask` shows one button per option, five in a row, at most 25. A button
shows the first 80 characters of its option. After a tap, the buttons go, and only the
person who tapped sees `Recorded: <choice>`. A reply to the question with an option's text
answers it too.

**Long messages.** A message holds 2000 characters. Plain text over that goes out in
parts. The limit includes the backslashes described next, so a text with many special
characters is split earlier. A question, and a text with a `parse_mode`, is never split:
over 2000 characters, the call fails.

**Formatting.** Plain text appears as you wrote it: the connector puts a backslash before
each character that Discord would read as formatting. With `parse_mode: HTML`, the bold,
italic, underline, strikethrough, spoiler, code, link and quote tags become Discord's
formatting, and any other tag is dropped. `Markdown` and `MarkdownV2` texts are sent
unchanged, and Discord reads them by its own rules.

**Mentions.** A message from the bot notifies nobody. `@everyone`, a role or a user in the
text stays plain text or a silent mention, and a quoted person is not notified either.

**Quoting.** `reply_to` takes a message id of the same channel. If that message was
deleted, the text is posted without the quote.

**Incoming messages.** The bot relays normal messages and replies that people write.
Text sent with a file counts. Messages from bots and webhooks, edits, and notices such as
"joined the server" are ignored. A mention arrives as Discord writes it, for example
`<@234567890123456789>`. A forwarded message has `forwarded: true` and the text of the
original. `from.name` is the person's name on the server, or their display name.

**Typing.** The indicator lasts about 10 seconds, or until the bot's next message.

**After a break.** When the connector starts again, it reads the messages that people
wrote in the meantime: up to 24 hours back and about 1000 per channel. The very first
start relays nothing older than itself. Discord does not repeat taps: a person who tapped
while the connector was stopped sees "This interaction failed" and must tap again.

**Repeats with `ref`.** Discord drops a repeated `send` or `ask` with the same `ref` for a
few minutes. A task's retry can come later than that, so a call that ended in a timeout or
a server error (`500`) is not retried: the message may be in the channel. The run fails,
and you can look before you run the task again.

## Traps

- **`the Message Content intent is not enabled`** in the log, and the connector keeps
  restarting: do step 3.
- **`Discord refused the bot token`**: the token was reset or copied wrongly. Reset it and
  update the secret.
- **`Missing Access` or `Missing Permissions`**: the bot is not in the server, or a channel
  setting takes a permission from step 4 away.
- **No messages after a restart are read back**: the bot lacks **Read Message History** in
  that channel. Discord then returns an empty list instead of an error.
- **Two daemons with one token** both receive every message, and both answer. Create one
  application per daemon.
- **A large bot.** When more than 10,000 people can see the bot, Discord reviews it before
  it may keep the Message Content intent.

## Config keys

| Key | Default | On Discord |
|---|---|---|
| `backend` | required | `discord` |
| `token` | required | the bot token, without `Bot` |
| `chat_id` | required | the id of a channel, a thread or a direct message, in quotes |
| `allowed_chat_ids` | `[]` | more such ids |
| `approvers` | unset | user ids in quotes; unset, anyone in the channel may answer |
| `ask_options` | `[Approve, Reject]` | 1 to 25 options |
| `api_base` | `https://discord.com/api/v10` | the address of Discord's API; for tests only |

`pending_limit`, `timeout` and `emit_sent` work as on [every service](../chat.md#config-keys).
