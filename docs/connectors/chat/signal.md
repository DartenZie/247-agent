# Chat on Signal

With `backend: signal` the [chat connector](../chat.md) talks to you on Signal: it relays
what you write to the bot, posts messages and asks questions. Signal has no bot API, so
the bot is an ordinary Signal account run by
[signal-cli](https://github.com/AsamK/signal-cli), an open-source program you install on
the same server. The ops, the events and the shared config keys are described in
[Chat](../chat.md).

You need:

- **a phone number for the bot** that can receive one SMS or call. It becomes the bot's
  account; use a number that is not registered on Signal yet, since registering it takes
  the account away from the phone that has it.
- **signal-cli 0.14.11 or later**, with the Java version its README names. The connector
  refuses to start with a version older than 0.14.9.

It costs nothing, and the server needs no public URL. Messages are end-to-end encrypted
up to signal-cli on your server; from there on they are ordinary events in the daemon's
database.

## Set up

1. **Register the bot's number.** Signal asks for a captcha: open
   <https://signalcaptchas.org/registration/generate.html>, solve it, and copy the link
   behind "Open Signal". Run these as the user that will run signal-cli, because the
   account's keys are stored in its home directory:

   ```sh
   signal-cli -a +420600000001 register --captcha 'signalcaptcha://…'
   signal-cli -a +420600000001 verify 123456
   signal-cli -a +420600000001 updateProfile --given-name "247 agent"
   ```

2. **Run signal-cli as a service** next to the daemon, for example as a systemd unit with
   this command:

   ```sh
   signal-cli daemon --http 127.0.0.1:8080 --receive-mode=on-connection --no-receive-stdout
   ```

   Leave out `-a`: the connector needs the mode that serves every account.
   `--receive-mode=on-connection` leaves messages on Signal's server while the connector
   is not running; see [Messages sent while something is down](#messages-sent-while-something-is-down).

3. **Check it.** The answer lists the bot's number and its account id (`aci`):

   ```sh
   curl -s -H 'content-type: application/json' http://127.0.0.1:8080/api/v1/rpc \
     -d '{"jsonrpc":"2.0","id":1,"method":"listAccounts"}'
   ```

4. **Write the manifest** below, with your own phone number as `chat_id` for now, and
   start the daemon.

5. **Find the ids.** Write to the bot from the Signal app. A message from a chat that is
   not configured is dropped, and the daemon's log names the chat once:
   `ignoring message from chat 22222222-2222-…`. That UUID is your account id. Use it as
   `chat_id` and in `approvers`. If your number was enough and the message arrived, the
   id is `from.id` in the `chat.message` event.

6. **For a group**, add the bot in the app, then accept the invitation and read the id:

   ```sh
   curl -s -H 'content-type: application/json' http://127.0.0.1:8080/api/v1/rpc \
     -d '{"jsonrpc":"2.0","id":1,"method":"listGroups","params":{"account":"+420600000001"}}'
   curl -s -H 'content-type: application/json' http://127.0.0.1:8080/api/v1/rpc \
     -d '{"jsonrpc":"2.0","id":2,"method":"updateGroup","params":{"account":"+420600000001","groupId":"<group id>"}}'
   ```

   The chat id is `group:` followed by the group's `id`.

> [!WARNING]
> signal-cli's HTTP port has no password. Whoever reaches it can read and write as the
> bot. Keep it on `127.0.0.1`, and do not put it behind a reverse proxy.

## Manifest

```yaml
name: signal
exec: ["247-agent-connector-chat"]
transport: stdio
emits: [chat.message, chat.reply, chat.sent]
ops: [send, ask, typing, questions, answer, close]
config:
  backend: signal
  url: http://127.0.0.1:8080               # where signal-cli daemon --http listens
  account: "${secrets.signal_account}"     # the bot's own number, "+420…"
  chat_id: "${secrets.signal_chat_id}"     # an account id, a number, or group:<group id>
  allowed_chat_ids: []
  approvers: ["22222222-2222-4222-8222-222222222222"]   # account ids; omit to let anyone answer
  initial: none
  ask_options: [Approve, Reject]           # at most 10
  emit_sent: true
```

Quote phone numbers: YAML reads an unquoted `+420600000001` as a number and drops the `+`.

| Key | Default | Meaning |
|---|---|---|
| `url` | `http://127.0.0.1:8080` | where `signal-cli daemon --http` listens. signal-cli answers only requests made to the host it listens on, or to `localhost` |
| `account` | required | the bot's account in signal-cli: its number with the country code, or its account id |
| `chat_id` | required | a person, by account id (a UUID) or number, or a group as `group:<group id>` |
| `allowed_chat_ids` | `[]` | more people and groups, written the same way |
| `approvers` | unset | account ids only. A phone number can change hands, an account id cannot |
| `initial` | `none` | on the first start, `none` skips messages sent before it; `all` also delivers those signal-cli still has |
| `ask_options` | `[Approve, Reject]` | 1 to 10 options |

The other keys (`pending_limit`, `timeout`, `emit_sent`) are the
[shared ones](../chat.md#config-keys).

> [!NOTE]
> The connector reconnects after 60 seconds without a sign of life from signal-cli, so
> keep `--sse-keepalive-interval` at its default of 15 seconds, or at least well below 60.

## What is different here

- **Answering a question.** Signal has no buttons. A question lists `1️⃣ Approve`,
  `2️⃣ Reject`, and so on. React to it with the number's emoji, or reply to it (swipe, so
  that it is quoted) with the option's text or its number. The bot reacts with ✅ once an
  answer counts. Any other reaction, 👍 included, is ignored, and taking a reaction back
  does not undo the answer.
- **Who wrote.** `from.id` is the account id. `from.name` is the name in signal-cli's
  contacts or the person's profile name. People can hide their phone number, so a chat
  configured by number may stop matching; an account id always works.
- **Message ids** look like `1766570000000:22222222-2222-4222-8222-222222222222`: the
  time the message was sent and its author's account id. That is how Signal itself names
  a message, so `reply_to` takes the whole string.
- **Long messages.** Plain text is split at 2000 bytes, the most a Signal message carries
  itself. A question, or a text with a `parse_mode`, is not split; signal-cli attaches the
  rest of it as a long text.
- **`parse_mode: HTML`** becomes Signal's own bold, italic, strikethrough, monospace and
  spoiler styles. Other tags are dropped, a link's address with them, so write the URL
  out. The Markdown modes are sent as typed.
- **Typing** shows for about 15 seconds or until the next message.
- **Mentions.** A mention of the bot is removed from the text; a mention of somebody else
  becomes `@` and their number or account id.
- **Not relayed:** edits, deletions, stories, stickers, attachments without a caption, and
  what the bot's account sends from another device. `forwarded` is always `false`,
  because signal-cli does not report it.
- **Another bot** in the group looks like a person, because Signal does not mark bots. Two
  bots that answer each other never stop.

## Messages sent while something is down

- **The connector or the daemon is down.** With `--receive-mode=on-connection`, signal-cli
  leaves new messages on Signal's server and fetches them when the connector connects.
  Without that option, signal-cli fetches them at once and keeps the newest 1000 events in
  memory, where receipts and typing notices count too; the connector asks for everything
  after the last event it handled.
- **signal-cli is down.** Messages wait on Signal's server until it runs again. `send` and
  `ask` fail, and the run is retried under the task's `retry` policy.
- **signal-cli restarts** while the connector is down, without
  `--receive-mode=on-connection`: messages it had fetched but not handed over are lost.

## Traps

- **A person's safety number changed**, for example with a new phone. signal-cli then
  refuses to write to them (`untrusted identities`), and the log says when it could not
  read their message. After you have checked the new number with them, accept it with
  `signal-cli -a <account> trust -v <safety number> <recipient>`. signal-cli locks its
  data while the daemon runs, so stop the daemon first or call the `trust` method over its
  HTTP port.
- **Rate limits.** Signal limits new accounts and accounts that write to many people. The
  connector waits for a short limit. For a long one the run fails, and the error carries
  the challenge for `signal-cli submitRateLimitChallenge`, which lifts the limit after a
  captcha.
- **The first message** to a person who does not have the bot in their contacts arrives as
  a message request, which they must accept. Let them write to the bot first.
- **Keep signal-cli up to date.** It is not made by Signal, and an old version may stop
  working when Signal changes its servers.
- **Back up signal-cli's data directory** (`~/.local/share/signal-cli`). It holds the
  account's keys; protect it like a password.
