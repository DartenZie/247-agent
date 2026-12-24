# Chat on Google Chat

With `backend: google-chat`, the [chat connector](../chat.md) is a Chat app in your Google
Workspace. It relays a space or a direct message to your tasks, posts messages and asks
questions with buttons.

What it needs:

- A Business or Enterprise Google Workspace account. A personal Google account cannot
  create a Chat app.
- A Google Cloud project with billing enabled, used for this Chat app only.
- No public URL. Google Chat puts the app's events in a Cloud Pub/Sub topic, a message
  queue, and the connector fetches them from there. It works behind NAT and needs only
  outgoing HTTPS.

## Set up Google Chat

1. **Turn on the APIs.** In the [Google Cloud console](https://console.cloud.google.com),
   select the project and enable the **Google Chat API** and the **Cloud Pub/Sub API**.
2. **Create the topic** under **Pub/Sub → Topics**, for example `chat-events`, without a
   default subscription. On the topic, grant the role **Pub/Sub Publisher** to
   `chat-api-push@system.gserviceaccount.com`. This is the account Google Chat writes with.
3. **Create the subscription** on that topic, for example `chat-events`, with delivery type
   **Pull**. Set its expiration to **Never expire**: by default, Google deletes a
   subscription that nobody has used for 31 days.
4. **Create a service account** under **IAM & Admin → Service Accounts**. It needs no role
   in the project. On the *subscription*, grant it the role **Pub/Sub Subscriber**.
5. **Create its key.** On the service account, choose **Keys → Add key → Create new key →
   JSON**. Store the whole file as the secret `google_chat_credentials`, then delete the
   download. Where a secret must fit on one line, as in an environment file, shorten it
   first with `jq -c . key.json`.
6. **Configure the app** under **APIs & Services → Google Chat API → Configuration**:
   - Clear **Build this Chat app as a Google Workspace add-on**, and confirm with
     **Disable**. See [the trap below](#traps).
   - Enter a name, an avatar URL and a description.
   - Under **Functionality**, select **Join spaces and group conversations**.
   - Under **Connection settings**, select **Cloud Pub/Sub** and enter the topic's full
     name, `projects/<project id>/topics/chat-events`.
   - Under **Visibility**, list the people or groups who may use the app.
7. **Add the app to the space.** In Google Chat, open the space and add the app by its
   name under **Apps & integrations**. For a direct message, start a chat with the app.
8. **Find the space's name and your user id.** Write to the app (in a space, mention it:
   `@name hello`). Then, before the connector runs, read the event with the
   [gcloud CLI](https://cloud.google.com/sdk/gcloud):

   ```sh
   gcloud pubsub subscriptions pull chat-events --limit=10 --format=json \
     | jq -r '.[].message.data | @base64d | fromjson | [.type, .space.name, .user.name] | @tsv'
   ```

   ```text
   MESSAGE	spaces/AAAABBBBcccc	users/123456789012345678901
   ```

   `spaces/…` is the `chat_id`, and `users/…` goes in `approvers`. The user id is also
   `from.id` in a `chat.message` event.

Once the connector runs, it also logs the name of every other space that writes to it.

## Manifest

```yaml
name: google-chat
exec: ["247-agent-connector-chat"]
transport: stdio
emits: [chat.message, chat.reply, chat.sent]
ops: [send, ask, typing, questions, answer, close]
config:
  backend: google-chat
  credentials: "${secrets.google_chat_credentials}"
  subscription: projects/my-project/subscriptions/chat-events
  chat_id: spaces/AAAABBBBcccc
  approvers: ["users/123456789012345678901"]
  emit_sent: true
restart: { base: 1s, max: 60s }
```

These keys belong to Google Chat or have other limits here. The rest are the
[shared keys](../chat.md#config-keys).

| Key | Default | Meaning |
|---|---|---|
| `credentials` | required | the service account's JSON key file, as text |
| `subscription` | required | the pull subscription, `projects/<project id>/subscriptions/<name>` |
| `chat_id` | required | a space or a direct message, `spaces/…` |
| `allowed_chat_ids` | `[]` | more spaces, `spaces/…` |
| `approvers` | unset | user ids, `users/…`. Quote an id without the prefix: YAML rounds a number this long. Email addresses are refused |
| `ask_options` | `[Approve, Reject]` | 1 to 20 options |

## What is different here

- **In a space, the app sees only messages that mention it.** This also holds for a typed
  answer to a question. `text` comes without the mention. In a direct message, the app sees
  everything.
- **Answering a question.** Tap a button; the buttons then give way to `Recorded: Approve`.
  Or quote the question, or write in its thread, with the text of an option. Someone who is
  not in `approvers` sees nothing happen when they tap.
- **Replies.** `reply_to` quotes the message and posts in its thread, every
  part of a split message too. Where Google refuses
  the quote, for example because the message was just edited, the reply goes to the thread
  without it. A message that the app cannot read gets no quote and no thread.
- **What a message replies to.** `reply_to` in a `chat.message` event is the quoted message.
  For a message in the thread of a question, it is the question. In any other thread it is
  `null`.
- **Message ids** are strings, `spaces/…/messages/…`.
- **Text.** Plain text appears as typed: formatting characters and mentions such as
  `<users/all>` have no effect. `parse_mode: HTML` keeps bold, italic, underline,
  strikethrough, code and links. With `Markdown` and `MarkdownV2`, the text goes out as
  typed and Google reads it as standard Markdown: `**bold**`, `*italic*`,
  `[text](https://example.org)`.
- **Length.** Google allows 32,000 bytes for a message. The connector splits plain text at
  30,000 bytes. An escaped character such as `*` counts two bytes, `é` counts two.
- **Speed.** Google allows one message a second in a space, for all apps in it together.
  The connector keeps to that, so a message in five parts takes about four seconds.
- **Typing.** Google Chat has no typing indicator for apps. `typing` succeeds and shows
  nothing.
- **Forwards.** `forwarded` is `true`, and `text` has the sender's own words, if any,
  followed by the forwarded text.
- **Repeats.** Google drops a repeated post, so a repeat with the same
  [`ref`](../chat.md#send-once-with-ref) does not post twice, even after a crash.
- **While the daemon is down,** Pub/Sub keeps the events for 7 days, unless you set another
  retention on the subscription. The connector delivers all of them at the next start,
  the first start included, and old taps still count.

## Traps

> [!WARNING]
> Run one connector per subscription. Two connectors on one subscription each get only a
> part of the messages. For a test, create a second Chat app in its own project.

> [!WARNING]
> Whoever may publish to the topic can write messages and answers in anyone's name. Grant
> **Pub/Sub Publisher** on it to Google Chat's account only.

- **Buttons do nothing.** The app is probably built as a Google Workspace add-on. The
  connector reads messages and taps in both formats, but Google documents no button target
  for an add-on on Pub/Sub. Clear the add-on option in the app's configuration.
- **No message arrives.** Check that the message mentions the app, that the
  `chat-api-push` account is a publisher on the topic, and that the topic's name in the
  app's configuration is the full one.
- **The connector exits at the start.** The error names the cause:
  - `invalid_grant`: the key was deleted, or the server's clock is wrong.
  - `chat_id spaces/…`: the app is not in the space, or the Google Chat API is off.
  - `may not pull from …`: the subscription does not exist, or the service account has no
    **Pub/Sub Subscriber** role on it.
- Leave **dead lettering** off on the subscription. While the daemon restarts, events go
  back to Pub/Sub several times, and dead lettering would move them away.
