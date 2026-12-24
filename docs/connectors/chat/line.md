# Chat on LINE

With `backend: line`, the [chat connector](../chat.md) talks through a LINE Official
Account: it relays what people write to the account, or in a group it belongs to, and asks
questions with buttons. The ops, the events and the shared config keys are the ones in
[Chat](../chat.md); this page covers what is particular to LINE.

What you need:

- **A public HTTPS address.** LINE pushes messages to you. The certificate must come from
  a widely trusted authority; LINE refuses a self-signed one.
- **A LINE Official Account.** The free plan works, within a
  [monthly number of messages](#the-monthly-quota). No business verification is needed.

## Set up

1. **Create the account.** Register a LINE Official Account at
   [entry.line.biz](https://entry.line.biz/form/entry/unverified). In the
   [LINE Official Account Manager](https://manager.line.biz/), open its settings and
   enable the **Messaging API**. Choose the provider with care: it cannot be changed
   later, and user ids differ between providers.
2. **Get the credentials.** Open the channel in the
   [LINE Developers Console](https://developers.line.biz/console/). Store the **Channel
   secret** from the **Basic settings** tab as the secret `line_secret`. On the
   **Messaging API** tab, issue a **long-lived channel access token** and store it as
   `line_token`. The other kinds of token expire, and the connector does not renew them.
3. **Turn off the canned answers.** In the Official Account Manager, disable
   **Auto-reply messages** and **Greeting messages**. Otherwise LINE answers people
   next to your bot.
4. **Add the account as a friend** in your LINE app, with the QR code on the **Messaging
   API** tab. LINE delivers messages only to people who did, and to groups the account is
   in.
5. **Publish the listener.** The connector listens on `listen` over plain HTTP. Put a
   reverse proxy with TLS in front of it. With Caddy:

   ```
   chat.example.org {
     reverse_proxy /line 127.0.0.1:8091
   }
   ```

6. **Start the daemon** with the [manifest](#manifest) below. For now, use your own user
   id as `chat_id`.
7. **Set the webhook URL.** On the **Messaging API** tab, enter
   `https://chat.example.org/line` and press **Verify**, which must show **Success**.
   Enable **Use webhook** and **Webhook redelivery**.

> [!WARNING]
> **Webhook redelivery** is off by default. Without it, a message that arrives while the
> connector or the daemon is down is lost. With it, LINE sends the message again for a
> while; it does not say how often or for how long. Redelivered messages can arrive out of
> order.

## Find the ids

Your own user id is **Your user ID** on the **Basic settings** tab. It is `U` and 32
hexadecimal digits, not the LINE ID you give to friends.

For a group, first enable **Allow bot to join group chats** on the **Messaging API** tab,
then invite the account and write a message in the group. The connector logs the id of a
chat it does not know:

```
chat: ignoring message from chat C0123456789abcdef0123456789abcdef (not chat_id or allowed_chat_ids)
```

Use that id as `chat_id`, or add it to `allowed_chat_ids`. Another person's user id is
`from.id` in the `chat.message` event of anything they write in a relayed chat.

## Manifest

```yaml
name: line
exec: ["247-agent-connector-chat"]
transport: stdio
emits: [chat.message, chat.reply, chat.sent]
ops: [send, ask, typing, questions, answer, close]
config:
  backend: line
  channel_access_token: "${secrets.line_token}"
  channel_secret: "${secrets.line_secret}"
  chat_id: "${secrets.line_chat_id}"
  listen: { host: 127.0.0.1, port: 8091 }
  path: /line
  approvers: ["U8189cf6745fc0d808977bdb0b9f22995"]
  emit_sent: true
restart: { base: 1s, max: 60s }
```

| Key | Default | Meaning |
|---|---|---|
| `channel_access_token` | required | the channel's access token |
| `channel_secret` | required | the channel secret; a webhook without a valid signature gets a 401 |
| `chat_id` | required | a user (`U…`), group (`C…`) or room (`R…`) id |
| `allowed_chat_ids` | `[]` | more chats, with ids of the same kinds |
| `approvers` | unset | user ids (`U…`) whose answer counts |
| `ask_options` | `[Approve, Reject]` | 1 to 20 options |
| `listen` | required | `host` (default `127.0.0.1`) and `port` to listen on |
| `path` | `/line` | the path of the webhook URL; `/healthz` answers 200 for a health check |
| `api_base` | `https://api.line.me` | only a test changes this |

`pending_limit`, `timeout` and `emit_sent` work as on [every service](../chat.md#config-keys).

## What is different here

- **Questions** are cards with one button per option, on phones and in LINE for PC. LINE
  cannot change a sent message, so the buttons stay after the answer. Every tap gets a
  short reply: `Recorded: Approve`, or that the question has already been answered. Links
  in a question cannot be tapped; send them with `send` first.
- **Typed answers.** Quote the question with LINE's **Reply** and write the text of an
  option.
- **Text** is plain, up to 5000 characters per message; an emoji counts as two or more.
  Longer plain text goes out in parts. LINE shows no formatting: with `parse_mode: HTML`
  the tags are removed, and the Markdown modes are sent as typed.
- **`message_id`** is a string of digits. Keep it a string: as a number it loses digits
  and is refused.
- **Quoting.** LINE quotes a message only by a token it gives out with it. The connector
  keeps the tokens of the last 1000 messages until it restarts, and those of the last
  `pending_limit` questions for good. A `reply_to` that names an older message is sent
  without the quote, with a line in the log. An `ask` never quotes, because a card cannot.
- **`typing`** shows LINE's loading animation for five seconds, in one-to-one chats on
  phones only, and only while the person has the chat open. In a group it does nothing.
- **`ref`** makes a repeat safe for 24 hours: LINE recognises a message it already took
  and does not post it twice, even after a crash or a lost response.
- **Incoming messages** are text only. Stickers, pictures, files and edits are ignored.
  LINE does not mark forwards, so `forwarded` is always `false`. `from.username` is always
  `null`, and `from.name` is the user id when LINE gives no name.

## The monthly quota

Each plan includes a number of messages per month, for example 200 on the free plan in
Japan; [LINE's pricing](https://developers.line.biz/en/docs/messaging-api/pricing/) lists
the others. LINE counts recipients: one message to a group of five counts as five. All
that `send` and `ask` post counts, as does each part of a long text and the confirmation
after `answer` or `close`. The replies to taps are free.

When the quota is used up, `send` and `ask` fail with `You have reached your monthly
limit.` and the run is not retried. A passing rate limit is waited out as on other
services.

## Traps

- **Every message gets a 401 in the log.** `channel_secret` is wrong, or the proxy changes
  the body. The signature covers the exact bytes LINE sent.
- **`send` succeeds but nothing arrives.** The person has not added the account as a
  friend, or has blocked it. LINE reports success in both cases.
- **A tap in a group is refused although the person is an approver.** LINE promises the
  sender's id in groups only for messages, not for taps. The bot then asks the person to
  reply to the question with the option's text, which carries the id. The same applies to
  accounts that were only ever used on LINE for PC, whose messages carry no id either.
- **Only one LINE Official Account** can be in a group at a time.
