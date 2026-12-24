# Chat on Slack

With `backend: slack`, the [chat connector](../chat.md) is an app in your Slack workspace.
It relays a channel or a direct message to your tasks, posts messages and asks questions
with buttons.

What it needs:

- A Slack workspace where you may install an app, or an admin who approves it. A free
  workspace is enough.
- No public URL. The connector opens a WebSocket to Slack (Socket Mode), so it works
  behind NAT and needs only outgoing HTTPS.

## Set up Slack

1. **Create the app.** Open [api.slack.com/apps](https://api.slack.com/apps), choose
   **Create New App → From a manifest**, pick the workspace and paste this:

   ```yaml
   display_information:
     name: 247-agent
   features:
     bot_user:
       display_name: 247-agent
       always_online: true
     app_home:
       messages_tab_enabled: true
       messages_tab_read_only_enabled: false
   oauth_config:
     scopes:
       bot:
         - chat:write
         - users:read
         - channels:history
         - groups:history
         - im:history
         - mpim:history
   settings:
     socket_mode_enabled: true
     event_subscriptions:
       bot_events:
         - message.channels
         - message.groups
         - message.im
         - message.mpim
     interactivity:
       is_enabled: true
   ```

2. **Create the app-level token.** Under **Basic Information → App-Level Tokens**,
   generate a token with the scope `connections:write`. It starts with `xapp-`. Store it
   as the secret `slack_app_token`.
3. **Install the app** under **Install App**. Copy the **Bot User OAuth Token**, which
   starts with `xoxb-`, and store it as the secret `slack_bot_token`. After you change a
   scope or an event later, install the app again.
4. **Invite the bot** to the channel: write `/invite @247-agent` there. The bot sees and
   posts only where it is a member.
5. **Find the channel id.** Open the channel's details; the id is at the bottom of the
   **About** tab (`C0123456789`). For a direct message with the bot, open it in a browser:
   the id is the last part of the address and starts with `D`.
6. **Find a member id** for `approvers`: open the person's profile, then **⋮ → Copy
   member ID** (`U0123456789`). It is also `from.id` in a `chat.message` event.

What each scope is for:

| Scope | Used for |
|---|---|
| `chat:write` | posting, removing the buttons of an answered question, and the note to someone whose tap did not count |
| `users:read` | the names in `from`. Without it, `from.name` is the member id |
| `channels:history` | messages in public channels, and reading a question back to remove its buttons |
| `groups:history`, `im:history`, `mpim:history` | the same in private channels, direct messages and group messages |

Leave out the history scopes and `message.*` events of the conversation types you do not
use.

## Manifest

```yaml
name: slack
exec: ["247-agent-connector-chat"]
transport: stdio
emits: [chat.message, chat.reply, chat.sent]
ops: [send, ask, typing, questions, answer, close]
config:
  backend: slack
  bot_token: "${secrets.slack_bot_token}"
  app_token: "${secrets.slack_app_token}"
  chat_id: C0123456789
  approvers: [U0123456789]
  emit_sent: true
restart: { base: 1s, max: 60s }
```

These keys belong to Slack or have other limits here. The rest are the
[shared keys](../chat.md#config-keys).

| Key | Default | Meaning |
|---|---|---|
| `bot_token` | required | the bot user OAuth token, `xoxb-…` |
| `app_token` | required | the app-level token with `connections:write`, `xapp-…` |
| `chat_id` | required | a conversation id: `C…`, `G…` or `D…`. A `#name` is refused |
| `allowed_chat_ids` | `[]` | more conversation ids |
| `approvers` | unset | member ids, `U…` or `W…`. Names are refused, because people can change them |
| `ask_options` | `[Approve, Reject]` | 1 to 25 options |
| `api_base` | `https://slack.com/api` | the Web API address. GovSlack uses `https://slack-gov.com/api` |

## What is different here

- **Replies are threads.** `reply_to` posts in the thread of that message, and every part
  of a split message goes there. Slack does not say which message a person answers, only
  the thread. A message in a thread therefore counts as a reply to the newest open
  question in that thread. When there is none, `reply_to` is the thread's first message.
- **Message ids** are strings: `"1700000000.000100"`, or
  `"1700000000.000100/1700000005.000200"` for a message inside a thread. Quote them in
  YAML, because an unquoted one is read as a number and refused.
- **Questions** show one button per option. When an option is longer than 30 characters,
  the message also lists all options in full, since Slack may cut a long label. Once
  answered, the buttons go and the message says `Recorded: <choice>`. You can also answer
  in the question's thread with an option's text. A tap that does not count gets a note
  that only that person sees.
- **Length.** A message takes 4000 characters, in which `&` counts as 5 and `<` and `>`
  as 4. Longer plain text is split. A longer question, or a longer text with a
  `parse_mode`, is refused. A question with a Markdown mode takes 3000.
- **Formatting.** Plain text appears as written, and web addresses become links. `HTML`
  supports bold, italic, strikethrough, underline, code, links, `<pre>` and
  `<blockquote>`. The Markdown modes are sent as typed and use Slack's own markup:
  `*bold*`, `_italic_`, `` `code` ``. Links in Markdown brackets do not work; use
  `HTML` for those.
- **Mentions.** No text can mention `@channel`, `@here` or a person, in any mode.
- **Incoming text** has links and mentions as they read on screen. A mention of someone
  who has not written yet shows their member id.
- **Typing.** Slack has no typing indicator for an app in an ordinary conversation, so
  `typing` succeeds and shows nothing.
- **Forwards.** `forwarded` is always `false`. The text of a forwarded message is not
  relayed, only the comment that the person added to it.
- **Repeats.** Slack drops no repeated post. After a crash, a repeat with the same `ref`
  can post twice, as on [Telegram](../chat.md#send-once-with-ref).
- **While the daemon is down,** Slack tries to deliver a message again at once, after one
  minute and after five minutes, then gives it up. To have it retry every hour for 24
  hours, turn on **Delayed Events** under **Event Subscriptions** in the app's settings. A
  tap is not delivered again: the buttons stay, so tap once more.

## Traps

> [!WARNING]
> Run one connector per Slack app. With two connections open, Slack gives each message
> to only one of them, so a test copy of the daemon takes messages from the real one.
> Create a second app for tests.

- `not_in_channel` or `channel_not_found`: the bot is not a member of the channel. Invite
  it. No message arrives from a channel without the bot either, and Slack reports no error
  for that.
- Messages arrive in channels but not in direct messages: `message.im` is missing, or the
  **Messages Tab** is off under **App Home**.
- The connector exits at the start with `invalid_auth`: a token was revoked or belongs to
  another app. `missing_scope` names the scope to add; then install the app again.
- Never turn on **token rotation** in the app's settings. A rotated bot token expires after
  12 hours, the connector refuses it, and Slack cannot turn rotation off again: you would
  need a new app.
- Buttons stay on an answered question: the log says why. Usually a history scope is
  missing, or the workspace limits how long messages can be edited. The answer counts
  anyway, and later taps change nothing.
- Keep the app internal to your workspace. For an app that is distributed outside the
  Slack Marketplace, Slack allows one history read a minute, which delays or prevents the
  removal of buttons.
