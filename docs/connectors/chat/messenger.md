# Chat on Messenger

With `backend: messenger` the [chat connector](../chat.md) talks to people on Facebook
Messenger through a Facebook Page. A person writes to the Page, the daemon gets a
`chat.message` event, and `send` and `ask` answer in the same conversation. Ops, events
and task files are the same as on every other chat service; [Chat](../chat.md) describes
them.

> [!WARNING]
> A Page may write to a person only within 24 hours of that person's last message or tap.
> A nightly notification to someone who has not written since yesterday fails. If you
> need messages at any time, use a service without such a window, such as Telegram.

What you need:

- A Facebook Page you manage, and a Meta developer account. The Messenger Platform is free.
- A public `https` URL with a valid certificate. Meta delivers messages to it, so a server
  behind NAT needs a reverse proxy or a tunnel. Meta refuses self-signed certificates.
- For people without a role on your Meta app: Advanced Access to `pages_messaging`, which
  takes Meta's App Review and Business Verification. For yourself and people you add to
  the app as administrators, developers or testers, neither is needed.

## Set up Messenger

1. **Create the app.** On [developers.facebook.com/apps](https://developers.facebook.com/apps),
   create an app with the use case **Engage with customers on Messenger from Meta**. Keep
   the permissions `pages_messaging`, `pages_manage_metadata` and `pages_show_list`.
2. **Get the Page token.** In the use case's Messenger API settings, under **Generate
   access tokens**, connect your Page and generate its token. Store it as the secret
   `messenger_token`. The Page's id is shown next to it: that is `page_id`.
3. **Get the app secret** under **App settings > Basic** and store it as
   `messenger_app_secret`. Meta signs every delivery with it, and the connector refuses a
   request whose signature does not match.
4. **Make up a verify token**, for example with `openssl rand -hex 24`, and store it as
   `messenger_verify_token`.
5. **Publish the path.** Let your reverse proxy forward one path to the connector. In a
   Caddyfile:

   ```text
   bot.example.org {
     handle /messenger {
       reverse_proxy 127.0.0.1:8091
     }
   }
   ```

6. **Start the connector** with the manifest below. For `chat_id`, use `"1"` until you
   know the real id. The log says `listening on 127.0.0.1:8091/messenger`.
7. **Configure the webhook.** In the Messenger API settings, under **Configure webhooks**,
   enter `https://bot.example.org/messenger` and the verify token. Meta checks the URL at
   once, and the connector logs `Meta verified the webhook`.
8. **Subscribe the Page.** Next to the Page, click **Add Subscriptions** and choose
   `messages` and `messaging_postbacks`. Without `messaging_postbacks`, taps on buttons
   never arrive.
9. **Publish the app** in the App Dashboard, so that Meta delivers real messages. This
   asks for a privacy policy URL.

### Find the chat id

A conversation is named by the person's page-scoped id, or PSID: a number that stands for
that person on your Page only. It is neither their profile id nor their user name. Write
to the Page from your own account, then read the connector's log:

```text
chat: ignoring message from chat 1254459154682919 (not chat_id or allowed_chat_ids)
```

Store that number as `messenger_chat_id` and reload the daemon. The same number goes into
`approvers`, because a Messenger conversation has one person in it.

## Manifest

```yaml
name: messenger
exec: ["247-agent-connector-chat"]
transport: stdio
emits: [chat.message, chat.reply, chat.sent]
ops: [send, ask, typing, questions, answer, close]
config:
  backend: messenger
  page_id: "682498171943165"
  page_access_token: "${secrets.messenger_token}"
  app_secret: "${secrets.messenger_app_secret}"
  verify_token: "${secrets.messenger_verify_token}"
  chat_id: "${secrets.messenger_chat_id}"
  listen: { host: 127.0.0.1, port: 8091 }
  emit_sent: true
restart: { base: 1s, max: 60s }
```

> [!WARNING]
> Quote every id. Some are too long for a YAML number and would lose their last digits;
> the connector refuses such a number.

These keys exist only here or have other limits here. The [shared keys](../chat.md#config-keys)
`pending_limit`, `timeout` and `emit_sent` work as everywhere. `token`, `initial` and
`poll_timeout` do not exist here.

| Key | Default | Meaning |
|---|---|---|
| `page_id` | required | the Facebook Page the bot speaks for; events of other Pages are ignored |
| `page_access_token` | required | the Page's own access token, with `pages_messaging` |
| `app_secret` | required | the secret of the Meta app that the token belongs to |
| `verify_token` | required | the string you enter as the verify token of the webhook |
| `chat_id` | required | the PSID of the person to talk to |
| `allowed_chat_ids` | `[]` | PSIDs of more people |
| `approvers` | unset | PSIDs of the people who may answer an `ask` |
| `ask_options` | `[Approve, Reject]` | 1 to 13 options |
| `listen` | required | `{ host, port }` to listen on; `host` is `127.0.0.1` when unset |
| `path` | `/messenger` | the path of the webhook URL |
| `graph_version` | `v27.0` | the version of Meta's Graph API to call |
| `api_base` | `https://graph.facebook.com` | only a test changes it |

At start the connector checks the token and the app secret with one call. It stops with a
message that names the wrong one.

## What is different here

- **Buttons.** A question with up to three options and at most 640 characters shows real
  buttons. They stay in the conversation after the answer, because Meta offers no way to
  remove them. The bot confirms a tap with `Recorded: <choice>`, and a later tap gets
  "This question has already been answered."
- **More than three options**, or a longer question, become quick replies: up to 13 bubbles
  above the text field. Messenger removes them after a tap, and also as soon as another
  message arrives in the conversation. The question stays open then: answer it by replying
  to it with the text of an option.
- **Long options.** A button holds 20 characters. When an option is longer, the question
  lists all options with numbers and the buttons show the number and the beginning. A
  reply to the question with the number also answers it.
- **Text length.** A plain text over 1,999 characters is split. A question is never split:
  with its option list it must stay within Meta's 2,000 characters.
- **Formatting.** Tags of `parse_mode: HTML` are removed; the Markdown modes are sent as
  typed.
- **Quoting.** `reply_to` takes a Messenger message id (`m_…`). Quoting works in both
  directions.
- **Names.** Meta gives a person's name only to an app with Advanced Access to **Business
  Asset User Profile Access**. Otherwise `from.name` is `Messenger user`. `from.username`
  is always `null`, and `from.id` is the PSID.
- **Forwards.** Messenger does not mark them, so `forwarded` is always `false`.
- **Photos, voice messages and stickers** without a text are ignored.

## Traps

- **"outside Messenger's messaging window".** The person's last message or tap is more
  than 24 hours old. The run fails without retry; it works again once they write. The
  connector sends no message tags: Meta has withdrawn the ones for updates, and does not
  allow the remaining `HUMAN_AGENT` tag for automated messages.
- **Approvals that wait for days.** The person can still tap a button after 24 hours, and
  the tap reopens the window. A reminder in between cannot be sent.
- **A webhook that was down for an hour.** Meta repeats a failed delivery for a while, then
  unsubscribes the app from the Page. Add the subscriptions again (step 8). Messages from
  the time after that never arrive.
- **Another app on the Page.** With Conversation Routing, Meta can give a conversation to
  another app, such as Meta Business Agent. The connector then logs `standby`, receives no
  messages, and `send` fails. Make this app the default app in the Page's settings.
- **A timeout on `send` or `ask`** fails the run without retry, even with a `ref`, because
  the message may already be in the conversation and Meta does not drop repeats. Rate
  limits are retried.
- **Telling people it is a bot.** Meta requires an automated conversation to say so where
  the law does, and recommends it everywhere.
