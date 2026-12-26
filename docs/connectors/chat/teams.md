# Chat on Microsoft Teams

With `backend: teams`, the [chat connector](../chat.md) is a Teams bot. It posts and asks
in a channel, a group chat or a personal chat, and turns what people write there into
events. The ops, the events and the keys every service shares are on the
[chat page](../chat.md); this page has the set-up and what only Teams does.

You need:

- **A public HTTPS address.** Teams delivers every message to a web address of yours, with a
  certificate that public authorities vouch for. A server behind NAT needs a tunnel or a
  reverse proxy that is reachable from the internet.
- **An Azure subscription**, to register the bot. The bot itself runs on your server.
- **A Microsoft 365 work or school tenant** whose policy lets you upload a custom app, or
  an administrator who uploads it for you. Personal Teams accounts do not work.

## Set up

1. **Create the bot.** In the [Azure portal](https://portal.azure.com), create an **Azure
   Bot** resource. Under **Microsoft App ID**, choose the type **Single Tenant** and create
   a new app ID. Azure no longer creates multi-tenant bots, and a managed identity works
   only for a bot that runs in Azure.
2. **Copy the credentials.** The bot's **Configuration** page shows the **Microsoft App ID**
   (`app_id`) and the **App Tenant ID** (`tenant_id`). Select **Manage** next to the app ID,
   create a client secret and store its value, not its ID, as the secret
   `teams_app_secret`. The secret expires on the date you choose; note it down.
3. **Set the messaging endpoint** on the same page to your public address with the
   connector's `path`: `https://bot.example.org/teams`.
4. **Add the channel.** On the bot's **Channels** page, add **Microsoft Teams**, for the
   commercial cloud.
5. **Put a TLS reverse proxy in front** of the connector's `listen` address. With Caddy:

   ```text
   bot.example.org {
     reverse_proxy /teams 127.0.0.1:3978
   }
   ```

   The proxy must pass the `Authorization` header on, which Caddy and nginx do by default.
6. **Make the app package.** Teams installs a bot as an app: a zip file with the
   `manifest.json` below and two PNG icons, `color.png` (192 by 192 pixels) and
   `outline.png` (32 by 32, white on transparent).
7. **Upload it.** In Teams, go to **Apps** → **Manage your apps** → **Upload an app**. Then
   add the app to the team, the group chat or yourself, wherever the bot is to talk.

### The app manifest

```json
{
  "$schema": "https://developer.microsoft.com/json-schemas/teams/v1.25/MicrosoftTeams.schema.json",
  "manifestVersion": "1.25",
  "version": "1.0.0",
  "id": "a GUID of your own, another one than the bot's",
  "developer": {
    "name": "Example",
    "websiteUrl": "https://example.org",
    "privacyUrl": "https://example.org/privacy",
    "termsOfUseUrl": "https://example.org/terms"
  },
  "name": { "short": "Ops bot" },
  "description": { "short": "Tells and asks", "full": "Tells you what happened and asks before it acts." },
  "icons": { "color": "color.png", "outline": "outline.png" },
  "accentColor": "#336699",
  "bots": [
    { "botId": "the bot's Microsoft App ID", "scopes": ["team", "groupChat", "personal"] }
  ],
  "webApplicationInfo": {
    "id": "the bot's Microsoft App ID",
    "resource": "https://RscBasedStoreApp"
  },
  "authorization": {
    "permissions": {
      "resourceSpecific": [
        { "name": "ChannelMessage.Read.Group", "type": "Application" },
        { "name": "ChatMessage.Read.Chat", "type": "Application" }
      ]
    }
  }
}
```

In a channel or a group chat, Teams gives a bot only the messages that mention it. The two
permissions above change that: with them, the bot receives every message people write there.
Whoever adds the app agrees to them. Leave out `webApplicationInfo` and `authorization` to
keep to mentions. A personal chat always delivers everything.

## Find the ids

- **`chat_id`.** Start the connector with a made-up `chat_id`, such as `a:none`. Then add
  the app to the chat, or write to the bot. The log names the chat it ignores:

  ```text
  chat: ignoring installationUpdate from chat 19:0123456789abcdef@thread.tacv2 (not chat_id or allowed_chat_ids)
  ```

  A channel's id ends in `@thread.tacv2` or `@thread.skype`, a group chat's in `@thread.v2`,
  and a personal chat's starts with `a:`. The id of a channel message ends in
  `;messageid=…`; that part is not of the channel's id.
- **`approvers`.** A user's **Object ID** in the [Entra admin
  center](https://entra.microsoft.com), under **Users**. It is also the `from.id` of the
  events. Names and e-mail addresses can change hands, so the connector refuses them.

## Manifest

```yaml
name: teams
exec: ["247-agent-connector-chat"]
transport: stdio
emits: [chat.message, chat.reply, chat.sent]
ops: [send, ask, typing, questions, answer, close]
config:
  backend: teams
  app_id: "11111111-1111-4111-8111-111111111111"
  app_secret: "${secrets.teams_app_secret}"
  tenant_id: "22222222-2222-4222-8222-222222222222"
  chat_id: "19:0123456789abcdef@thread.tacv2"
  approvers: ["33333333-3333-4333-8333-333333333333"]
  listen: { host: 127.0.0.1, port: 3978 }
  emit_sent: true
restart: { base: 1s, max: 60s }
```

| Key | Default | Meaning |
|---|---|---|
| `app_id` | required | the bot's Microsoft App ID |
| `app_secret` | required | a client secret of that app |
| `tenant_id` | required | the Entra tenant; messages from any other are refused |
| `chat_id` | required | a channel, group chat or personal chat; see [Find the ids](#find-the-ids) |
| `approvers` | unset | Entra object ids of the users who may answer an `ask` |
| `ask_options` | `[Approve, Reject]` | 1 to 6 options |
| `listen` | required | `host` (`127.0.0.1`) and `port` the connector listens on |
| `path` | `/teams` | the path of the messaging endpoint; `/healthz` answers health checks |
| `service_url` | `https://smba.trafficmanager.net/teams/` | where to post until the chat first writes to the bot. In the GCC cloud, `https://smba.infra.gcc.teams.microsoft.com/teams` |

`allowed_chat_ids`, `pending_limit`, `timeout` and `emit_sent` work as on [every
service](../chat.md#config-keys).

## What is different here

- **Questions** are cards with a button per option, at most 6. Whoever taps sees at once
  whether the answer counted. The card then loses its buttons and shows the answer. A reply
  in the question's thread, or a quote of the question, that names an option answers it too.
- **Threads.** In a channel, `reply_to` posts into the thread of that message. In a chat it
  quotes the message. A question in a chat cannot quote; it goes out without.
- **Message ids** are strings. The id of a message inside a thread has two parts,
  `<root>;<id>`. Pass it on as you got it.
- **`reply_to` of a message in a thread** is the thread's first message unless the person
  quoted another one. Teams does not say more. For a question that was itself posted inside
  a thread, tap a button or quote it.
- **Long messages** are split at 64,000 bytes, about 32,000 characters. Teams counts two
  bytes for most characters, and the connector counts more for `*`, `<` and other
  characters it may have to escape. Teams refuses a longer question or a longer text with a
  parse mode.
- **Formatting.** `HTML` keeps bold, italic, underline, strikethrough and links; other tags
  go and their text stays. In a question, `HTML` becomes plain text. `Markdown` and
  `MarkdownV2` are sent as typed and read as Teams' own Markdown. Plain text stays plain,
  and never mentions anyone.
- **The bot's name** is taken out of a message that mentions it. Other mentions stay as
  plain names. `username` is always `null`.
- **Forwards** are not marked: `forwarded` is always `false`.
- **Ignored:** messages from bots, edits, reactions, and files or pictures without a text.

## Security

Every delivery carries a token that Microsoft signs. The connector checks the signature,
the issuer, that the token is for your bot, its dates, and that it matches the message and
your `tenant_id`. It refuses everything else, and no key turns this off. The bot's own token
goes only to Microsoft's Teams servers.

## When something is wrong

- **`sign-in: AADSTS7000215`** at start: the client secret is wrong or is its ID instead of
  its value. `AADSTS7000222` means that it expired.
- **No messages arrive.** Look at the messaging endpoint and the proxy first:
  `curl -i -X POST https://bot.example.org/teams` must answer `401`. In a channel, mention
  the bot or give the app the permissions above, and update the app in the team.
- **`BotNotInConversationRoster`** or **`ForbiddenOperationException`**: the app is not
  installed in that chat. The bot can post only where it is.
- **`InvalidBotApiHost`**: the tenant is in the GCC cloud; set `service_url`.
- **Messages sent while the daemon was down** can be lost. Teams does not promise to deliver
  one again, and the bot cannot read the chat's history.

> [!WARNING]
> GCC High, DoD and Teams operated by 21Vianet use other sign-in servers, which this
> connector does not talk to.

> [!NOTE]
> In a private channel, a bot cannot post messages or cards.
