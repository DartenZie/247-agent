# The chat group

What `connector: chat` means when no connector has that name. Open it when you touch
`connectors/chat-group.ts`, `actions/chat-fanout.ts`, `chat.connectors`, or how a `chat`
task finds its connector. What the user sees is in
[`docs/connectors/chat.md`](../connectors/chat.md#use-several-chats).

## Members

`chatGroupMembers` is the one definition. A manifest is a chat when `isChatConnector`
holds: a process on `stdio`, `chat.message` in `emits`, `send` allowed. `chat.connectors`
of `agent.yaml` picks and orders them; `checkChatGroup` refuses a name that is none. A
connector really named `chat` takes the name, so a configuration with one never changes
meaning and never posts where it did not before.

`core.ts` computes the members in `activate()`, at start and on every reload, and keeps
them on `CompiledConfig.chatGroup`. Everything that asks reads them there.

## A `connector` action

`callChatGroup` calls every member at once. It adds two arguments:

- `ref`, `group:<run>:<step>`, unless the task gave one. It makes a repeat safe, which is
  why a `send` that reached some chats may fail its attempt and be retried for the rest,
  and why an unknown outcome is retried here though not on a single connector.
- `question_id` on an `ask` with several members, `<run>:<step>`.

An `ask` that any chat showed is not retried: it can be answered.

## One answer

The connector puts `question_id` in the `chat.reply` and in its `dedup_key`, so the store
keeps the first answer and drops the others: the race is settled where events are
written, not between processes. The connector learns from `duplicate` that it lost and
tells the person so.

`ChatGroup.onEvent` hears each new event through `bus.onInserted` and calls `close` on the
other chats. That is best effort and only for show. A question can be answered in one chat
while another is still being asked, so `callChatGroup` calls `closeIfAnswered` once all
have it. It goes to every chat connector, not only the members: the choice may have
changed since the question.

## A `chat` action

`resolveChatTask` replaces the group by one connector when the executor pins the run's
definition, before anything else reads it. The runner, the acting and answering ports and
the conversation store therefore see an ordinary chat action. The connector is the source
of the event or of its chain's root when that is a chat event from a member, else the
first member.

`report_to` is filled in with the other members. The runner posts the reply there only for
an event turn whose chain began in no chat: news of a chain that began in a chat could be
private to it.

`chatLoopReason` reads the task's live definition, so it compares sources with all members.

A duplicate `chat.reply` is not always a lost race: the connector may have emitted it, then
failed to store that. `POST /v1/events` therefore returns the stored event with a duplicate,
and the connector compares it with its own answer (`tookReply` in `shared/answers.ts`).

An answer counts from every chat connector; only the call to `close` depends on the
manifest's `ops` (`closable`).

A `chat.message` published by hand (source `manual` or `api`) names no chat. `resolveChatTask`
picks the member that holds a conversation with its `chat_id`; when that is not exactly one,
the run fails before a model call.
