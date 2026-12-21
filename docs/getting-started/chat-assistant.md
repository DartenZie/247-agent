# Your first chat assistant

You will give the daemon a Telegram bot that answers what you write to it, with a Claude
model. It takes about fifteen minutes on a server where the daemon already runs.

What you need:

- The daemon installed from the package or the installer and running
  ([Install](install.md)). The paths below are the ones they use.
- An Anthropic API key.
- A Telegram account.

Run every command as root.

## 1. Create the bot and find the chat

Create a bot with BotFather and find the id of your chat with it, as
[Set up Telegram](../connectors/chat.md#set-up-telegram) describes. Note the token
(`123456789:AAF…`), the chat id (a number), and your own Telegram user id, which is the
`message.from.id` in the same `getUpdates` answer. For a chat with the bot alone, the
chat id and your user id are the same number.

## 2. Store the secrets

The daemon reads secrets by name from systemd credentials: one root-owned file each, and
one line in the unit per name.

```sh
install -d -m 700 /etc/credstore
printf '%s' 'sk-ant-…' > /etc/credstore/anthropic_api_key       # your Anthropic key
printf '%s' '123456789:AAF…' > /etc/credstore/chat_token        # the bot's token
chmod 600 /etc/credstore/anthropic_api_key /etc/credstore/chat_token
systemctl edit 247-agent
```

In the editor that opens, add:

```ini
[Service]
LoadCredential=anthropic_api_key:/etc/credstore/anthropic_api_key
LoadCredential=chat_token:/etc/credstore/chat_token
```

## 3. Name the model provider

Add these lines to the end of `/etc/247-agent/agent.yaml`. They tell the daemon to call
Anthropic with the key from step 2, for every model call that names no other provider:

```yaml
providers:
  anthropic: { type: anthropic, api_key: "${secrets.anthropic_api_key}" }
defaults:
  llm: { provider: anthropic }
```

## 4. Add the chat connector

Write `/etc/247-agent/connectors.d/chat.yaml`, with your chat id and user id from
step 1:

```yaml
name: chat
exec: ["247-agent-connector-chat"]
emits: [chat.message, chat.reply, chat.sent]
ops: [send, ask, typing, questions, answer]
config:
  token: "${secrets.chat_token}"
  chat_id: "123456789"        # your chat with the bot
  approvers: [123456789]      # your user id: who may answer the questions tasks ask
  emit_sent: true             # what other tasks post becomes part of the conversation
```

## 5. Add the assistant

Write `/etc/247-agent/tasks.d/assistant.yaml`:

```yaml
tasks:
  - name: assistant
    display_name: Assistant
    description: Answers in the chat.
    trigger: { kind: event, type: chat.message }
    concurrency: 1
    retry: { attempts: 3, base: 5s }
    action:
      kind: chat
      connector: chat
      system: |
        You help the people who run this server. Answer briefly, in their language.
```

Give both files the owner and mode of the rest of the configuration:

```sh
chown root:247-agent /etc/247-agent/connectors.d/chat.yaml /etc/247-agent/tasks.d/assistant.yaml
chmod 640 /etc/247-agent/connectors.d/chat.yaml /etc/247-agent/tasks.d/assistant.yaml
```

## 6. Check and start

```sh
oa validate /etc/247-agent/agent.yaml
systemctl restart 247-agent
oa connector list
```

`oa validate` prints one `ok` line per file. The restart is needed once, for the new
`LoadCredential=` lines; later changes to tasks and manifests take `oa reload`.
`oa connector list` shows the connector `up`:

```
chat	up	stdio	pid=4242	restarts=0
```

## 7. Talk to it

Write to the bot in Telegram, for example "What can you do?". The answer arrives within
seconds. On the server you see the conversation and what it cost:

```sh
oa chat ls
oa runs ls --task assistant
oa cost --by task
```

If no answer comes, `oa runs ls --task assistant` shows whether the turn ran, and
`journalctl -u 247-agent -o cat | tail` shows why the connector or the turn failed.

## Next

- [`chat`](../tasks/chat.md) explains how a turn works, the tools the assistant has, and
  how to let it start tasks.
- [Build automations from chat](../recipes/automation-builder.md) lets the assistant have
  new tasks written, which you approve in the chat.
