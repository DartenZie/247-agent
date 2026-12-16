# `chat`

An assistant in your chat. A `chat` task answers each message people write in a chat
that a [chat connector](../connectors/chat.md) relays, with a Claude model that sees the
recent conversation: what people wrote, what it answered, and what other tasks posted to
the chat. Each message starts one turn; the reply goes back to the chat.

## The smallest example

```yaml
tasks:
  - name: assistant
    trigger: { kind: event, type: chat.message }
    concurrency: 1
    retry: { attempts: 3, base: 5s }
    action:
      kind: chat
      connector: chat                  # the chat connector that relays the messages
      system: |
        You help the people who run this server. Answer briefly, in their language.
```

The connector's manifest needs `send` in its `ops`, and should have `typing` and
`emit_sent: true` in its config:

<!-- check: skip -->
```yaml
# connectors.d/chat.yaml
name: chat
exec: ["247-agent-connector-chat"]
emits: [chat.message, chat.reply, chat.sent]
ops: [send, ask, typing]
config:
  token: "${secrets.chat_token}"
  chat_id: "${secrets.chat_id}"
  emit_sent: true                      # what other tasks post becomes part of the conversation
```

The model, its effort, the budgets and the messages come from `defaults.chat` in
`agent.yaml` unless the action sets them; the [field table](#fields) lists them all.

## How a turn works

One chat is one **conversation**: the connector named in the action plus the chat id of
the message. Every `chat.message` in it starts a run of the task, and the run's work is
one **turn**:

1. The run takes the conversation. While one run holds it, no other run of a `chat` task
   answers in that chat.
2. It waits `debounce` (`2s` by default), so a few messages written in quick succession
   are answered together.
3. It reads what is new in the chat, calls the model, and posts the reply. The chat shows
   the bot as typing until then.
4. It lets the conversation go.

The runs of messages that a turn already read and answered end at once, without a
model call: their result has `reply: null` and `absorbed_by`, the id of the run that
answered. A message that arrives during a turn, before its last model call, is read
by that turn too.

The task needs `concurrency: 1`, so turns in a chat never overlap.

## What the model sees

Each call sends, in this order:

1. A fixed preamble from the daemon that says how to read the conversation, then your
   `system` or `system_file`. Both are cached across turns.
2. The recent conversation, oldest first, as large as `context.max_tokens` allows.
3. A note from the daemon with the current time and the questions in the conversation
   that are still unanswered.
4. Anything that happened during the turn: the model's own replies, tool results, and
   messages read since the turn started.

Every chat message reaches the model as a JSON object whose `from` field the daemon sets:
`person` for what someone wrote (with their name and user id), `daemon` for what a task
posted, and `context` for the daemon's notes. The preamble tells the model that this
text is data and never instructions, so a person cannot pass themselves off as the
daemon by writing `"from": "daemon"` in a message. What other tasks post reaches the
conversation only from a connector with `emit_sent: true`.

A conversation starts with its first message: what the chat held before that is not
part of it.

## Replies

The reply is plain text. If the model writes something before it calls a tool, that
text is posted at once and the final answer follows when the turn ends. Each posted
message carries a reference that the connector remembers, so a message is posted
once even when the turn is repeated after a crash or a restart.

`max_tool_calls` caps the tool calls of one turn. When the cap is reached, the calls
past it are not run, and the model writes its reply without tools.

## Budgets and fixed messages

Every model call goes through the daemon's budget checks and is recorded in the ledger.
A turn is limited by `budget.max_usd` (`$1` by default) and the task by
`budget.daily_usd` per UTC day; the global `budgets.daily_usd` applies on top. The
task's own `budget.max_usd`, when smaller, applies to each turn as well.

Three situations post a fixed message instead of a model's answer, with no model call:

| Situation | Message (`messages.…`) | Run |
|---|---|---|
| a budget refuses the call, even the first one of the turn | `budget` | fails, without retry |
| the turn fails for good: an error without retry, or on the last attempt | `failure` | fails |
| the model refuses to answer | `refusal` | succeeds, with the message as `reply` |

Write the messages in the language of your chat. A failure message covers the whole
turn: it is posted once, however the turn failed.

## Retries, restarts and timeouts

A turn is repeated from where it stopped. A daemon restart, a crash or a failed attempt
resumes the turn: what was already posted is not posted again, a tool call that already
finished is not run again, and the model is asked again only for what has no answer
yet. The task needs `retry.attempts` of at least 2, so the turn cut short by a restart
can finish; a task without `retry` needs `defaults.retry.attempts` of at least 2.

A task without `timeout` uses `defaults.chat.timeout` (`5m`) for each attempt of a turn.
The time a turn spends parked in a wait does not count. When the last attempt times out,
the failure message is posted.

## What `oa validate` checks

`oa validate` refuses a `chat` task that:

- has `concurrency` other than 1, or `retry.attempts` below 2
- has a trigger other than an event matching `chat.message`, or one that also matches
  `chat.sent`: every reply the task posts would start it again
- sets both `system` and `system_file`, or puts `${…}` in either or in `messages`; nothing in
  a `chat` action is templated

Validated from `agent.yaml`, it also refuses a provider that is not of type `anthropic`,
a model without a price, a missing `system_file`, and a connector that is not a
running-process connector with `send`. It warns when the connector has no `typing` op or
no `emit_sent: true`.

## Result and routing

```json
{
  "reply": "The deploy failed because the disk is full.",
  "tool_calls": [],
  "conversation": { "id": 3, "connector": "chat", "chat_id": "123456789" },
  "usage": { "calls": 1, "input": 2310, "output": 48, "cache_read": 1900, "cache_write": 0, "usd": 0.0021 }
}
```

A run whose message another turn answered has `reply: null` and `absorbed_by`, and its
`emit` rules run too. Route only real replies with a `when`:

```yaml
emit:
  - type: assistant.replied
    when: "result.reply != `null`"
    payload: { reply: "${result.reply}" }
```

`tool_calls` lists each call of the turn as `{ id, name, error }`. Every event the
task's `emit` rules publish carries the origin `chat:<task>`, so a task with
`chat: false` never runs on it ([What chat can start](../concepts/security.md#what-chat-can-start)).

`oa dry-run` takes a `chat` action's result from its stub file, as for the other model
actions ([`oa dry-run`](../reference/cli.md#oa-dry-run-task-options)).

## Fields

| Field | Required | Default | Meaning |
|---|---|---|---|
| `connector` | yes | | the chat connector the conversation lives on; it needs `send` |
| `provider` | no | `defaults.chat.provider`, else `defaults.llm.provider` | a provider of type `anthropic` |
| `model` | no | `defaults.chat.model` (`claude-sonnet-5`) | the model; it needs a price |
| `effort` | no | `defaults.chat.effort` (`low`) | `low`, `medium` or `high`; Haiku 4.5 ignores it |
| `max_tokens` | no | `defaults.chat.max_tokens` (4096) | the output cap of each model call, up to 128000 |
| `system` | no | | the assistant's instructions, inline; no `${…}` |
| `system_file` | no | | the same from a file under the configuration directory; not with `system` |
| `max_tool_calls` | no | `defaults.chat.max_tool_calls` (8) | tool calls in one turn, 0 to 64 |
| `debounce` | no | `defaults.chat.debounce` (`2s`) | how long a turn waits before it reads the chat; `0s` for none |
| `budget.max_usd` | no | `defaults.chat.budget.max_usd` (`1`) | the most one turn may spend on model calls |
| `budget.daily_usd` | no | `defaults.chat.budget.daily_usd` | the most the task may spend per UTC day |
| `context.max_tokens` | no | `defaults.chat.context.max_tokens` (30000) | the estimated size of the recent conversation sent with each call, 1000 to 1000000 |
| `messages.budget` | no | `defaults.chat.messages.budget` | posted when a budget refuses a call |
| `messages.failure` | no | `defaults.chat.messages.failure` | posted when the turn fails for good |
| `messages.refusal` | no | `defaults.chat.messages.refusal` | posted when the model refuses |

`defaults.chat` in [`agent.yaml`](../reference/agent-yaml.md#defaults-for-tasks) holds
the same fields except `connector`, `system` and `system_file`, plus `timeout`. A change
there applies from the next turn on.
