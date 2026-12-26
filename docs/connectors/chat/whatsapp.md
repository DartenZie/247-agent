# Chat on WhatsApp

The chat connector talks to you on WhatsApp through Meta's official WhatsApp Business Cloud
API: it relays what you write, sends messages, and asks questions with buttons. The ops,
the events and the config keys that every service shares are on the
[chat page](../chat.md).

What you need:

- **A Meta business portfolio and an app** with the WhatsApp use case. Both are free.
- **A business phone number** registered with the Cloud API. Meta gives a test number that
  can write to a few numbers you list. The bot is this number, so it is not your own.
- **A public `https://` URL** with a certificate from a public authority. Meta pushes
  messages to it and refuses self-signed certificates.
- **A payment method** on the WhatsApp Business account, for a real number. Meta charges
  for templates and, over a monthly free amount for each number, for ordinary messages.
  See [Meta's pricing](https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing).

> [!WARNING]
> WhatsApp lets a business write freely only within 24 hours of your last message. A
> notification or an approval request at any other time needs a
> [template](#the-24-hour-window).

## Set up

1. **Create the app.** In the [Meta App Dashboard](https://developers.facebook.com/apps),
   create an app with the use case "Connect with customers through WhatsApp" and connect
   it to your business portfolio. The API setup page shows the **phone number ID**, a long
   number that is not the phone number. This is `phone_number_id`. With the test number,
   also add your own phone there as a recipient.
2. **Create a lasting token.** The token on the API setup page expires within a day. In
   Business settings → System users, add a system user, assign it your app and your
   WhatsApp account, and generate a token for the app with the permissions
   `whatsapp_business_messaging` and `whatsapp_business_management`. Store it as the
   secret `whatsapp_token`. If the token has an expiration date, renew it before then.
3. **Copy the app secret** from App settings → Basic and store it as
   `whatsapp_app_secret`. It must belong to the app that sends the webhooks.
4. **Make up a verify token**, for example with `openssl rand -hex 16`, and store it as
   `whatsapp_verify_token`.
5. **Forward the path** from the reverse proxy that terminates TLS to the connector. Pass
   the body unchanged, because the signature covers its exact bytes:

   ```nginx
   location = /whatsapp {
       proxy_pass http://127.0.0.1:8788;
       client_max_body_size 3m;
   }
   ```

6. **Write the [manifest](#manifest)** and start the daemon. The connector logs the name of
   the business number and the address it listens on.
7. **Connect the webhook.** In the app's WhatsApp configuration, enter
   `https://<your host>/whatsapp` as the callback URL and your verify token, and save. Meta
   calls the URL at once, so the connector must already run. Then subscribe to the
   `messages` field. For a number you added yourself, also subscribe the app to the
   WhatsApp Business account:

   ```sh
   curl -X POST -H "Authorization: Bearer <token>" \
     "https://graph.facebook.com/v27.0/<WhatsApp Business account id>/subscribed_apps"
   ```

8. **Write to the business number** from your phone. This opens the 24-hour window, and
   the message arrives as a `chat.message` event.

### Find the chat id and a user id

A chat is one person, so `chat_id` and an entry of `approvers` are the same kind of id. Use
one of these:

- **The phone number**: digits with the country code, without `+`, spaces or a leading zero,
  such as `420123456789`.
- **The business-scoped user id**, such as `US.13491208655302741918`. WhatsApp gives each
  person one for your business. You need it for a person who has a username, because
  WhatsApp may then hide the phone number. It is in `from.user_id` of every
  `chat.message`.

If you are unsure, write to the business number from that phone and read the daemon's log.
It names each chat it ignores once: `chat: ignoring message from chat …`. In some
countries the id differs a little from the number you dial, so copy it from there.

## Manifest

```yaml
name: whatsapp
exec: ["247-agent-connector-chat"]
transport: stdio
emits: [chat.message, chat.reply, chat.sent]
ops: [send, ask, typing, questions, answer, close]
config:
  backend: whatsapp
  access_token: "${secrets.whatsapp_token}"
  app_secret: "${secrets.whatsapp_app_secret}"
  verify_token: "${secrets.whatsapp_verify_token}"
  phone_number_id: "106540352242922"
  chat_id: "${secrets.whatsapp_chat_id}"
  approvers: ["420123456789"]
  listen: { host: 127.0.0.1, port: 8788 }
  template: { name: agent_note, language: en }   # optional
  emit_sent: true
restart: { base: 1s, max: 60s }
```

## The 24-hour window

Each message you write to the business number lets it write to you freely for 24 hours.
The connector remembers when each person last wrote. Later than that, `send` and `ask`
fail with `the 24-hour window is closed`, and nothing is sent.

To reach people at any time, create a template in WhatsApp Manager and name it in
`template`. Choose the category Utility and a body with exactly one variable, `{{1}}`, with
words before and after it:

```text
Message from your automation: {{1}} Reply here to talk to it.
```

Approval takes up to a day. `language` is the code of the template's language as WhatsApp
Manager shows it, such as `en` or `en_US`. The connector then uses the template for any
person whose window is closed, or who has not written since you set the connector up. Such
a message differs from an ordinary one:

- The text becomes one line and is cut at 900 characters, with `…` at the end.
- It quotes no message.
- A question has no buttons. It names the options, and you answer by replying to that very
  message (swipe it) with one of them.
- Meta charges for it at the rate of the template's category.

Your answer opens the window, so the messages after it are ordinary again.

## What is different here

| Topic | On WhatsApp |
|---|---|
| Chats | one person each; messages in groups are ignored |
| Options | up to 3 as buttons, up to 10 as a list that opens with **Choose** |
| Long options | over 20 characters as a button or 24 in a list, the label is numbered and cut, and the message lists the options in full |
| Answers | a tap, or a reply to the question with the option's full text; the number alone is not an answer |
| After an answer | the buttons stay, because WhatsApp cannot remove them; a later tap is told that the question was already answered |
| Text length | 4096 characters, then `send` splits; a question of more than 4096 fails |
| `parse_mode` | `HTML` becomes WhatsApp's own bold, italic, strikethrough and code; the Markdown modes are sent as typed |
| Plain text | WhatsApp has no way to switch its formatting off, so `*word*` always shows bold |
| `typing` | up to 25 seconds or until the next message, and it marks your last message as read; does nothing unless you wrote in the last 24 hours |
| `forwarded` | true for a message you forwarded |
| Pace | about one message every 6 seconds to one person, with short bursts allowed; the connector waits and tries again |

## Traps

- **"Sent" is not "delivered".** WhatsApp accepts a message first and may report later that
  it failed, for example because the number is not on WhatsApp. The connector logs this as
  `was not delivered` with Meta's reason and code. The `send` has succeeded by then, and a
  question that did not arrive stays open.
- **`the signature is wrong or missing`** in the log means that `app_secret` belongs to
  another app or that the proxy changed the body. The connector takes no unsigned request.
- **No message arrives** although the callback URL was accepted: check the `messages` field,
  the `subscribed_apps` call and that the app is published, not in development.
- **A changed phone number** gives the person a new phone number and a new user id. The connector
  logs `user_changed_number`. Update `chat_id`, `allowed_chat_ids` and `approvers`.
- **One callback URL per app.** Another program that handles the same number needs its own
  app. The connector ignores other numbers of the same account.
- While the daemon is down, Meta repeats the webhooks for days, less and less often, so
  messages arrive late but are not lost.

## Config keys

These keys exist only here or have other limits. The [chat page](../chat.md#config-keys)
has the shared ones: `pending_limit`, `timeout` and `emit_sent`.

| Key | Default | Meaning |
|---|---|---|
| `backend` | required | `whatsapp` |
| `access_token` | required | the system user's token |
| `app_secret` | required | the app's secret, which signs every webhook |
| `verify_token` | required | the string from the webhook form |
| `phone_number_id` | required | the id of the business number |
| `chat_id` | required | a person: a phone number in digits, or a business-scoped user id |
| `allowed_chat_ids` | `[]` | more people, in the same form |
| `approvers` | unset | who may answer an `ask`, in the same form |
| `ask_options` | `[Approve, Reject]` | 1 to 10 options |
| `listen` | required | `{ host, port }`; `host` is `127.0.0.1` when unset |
| `path` | `/whatsapp` | the path of the callback URL; `/healthz` on the same port answers a health check |
| `template` | unset | `{ name, language }` of the template for a closed window |
| `api_version` | `v27.0` | the Graph API version; Meta retires each one after a while |
| `api_base` | `https://graph.facebook.com` | only a test changes it |
