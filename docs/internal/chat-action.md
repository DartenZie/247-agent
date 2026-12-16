# The `chat` action

One turn of a chat conversation per run: hold the conversation, read the chat, run a
tool loop through `ctx.llm.converse`, post the replies, let go. Open it when touching
`packages/core/src/actions/chat*.ts`. The user-facing page is
[`../tasks/chat.md`](../tasks/chat.md); the conversation store and its hold protocol are
in [`store.md`](store.md#conversations); `converse` and the Anthropic replay rules in
[`model-actions.md`](model-actions.md#tool-use-conversations-converse); chat origin in
[`architecture.md`](architecture.md#chat-origin-and-the-veto).

## Module map

| File | Owns |
|---|---|
| `actions/chat.ts` | the action schema, `createChatRunner()`, the turn (`Turn`): acquire, debounce, the loop, sends, fixed messages, release |
| `actions/chat-config.ts` | `defaults.chat` (`ChatDefaults`) and the action's `budget`, `context` and `messages` shapes |
| `actions/chat-window.ts` | what the model reads: the preamble, entries as JSON objects with a daemon-set `from`, the window bound, the volatile tail, cache marks |
| `actions/chat-tools.ts` | the tool registry types: `defineChatTool`, `ChatToolContext`, `runToolCall`, result caps, `callConnector` |

`isChatTask()` (`bus/origin.ts`) is the one test for "this task is a chat task": the
origin of its emits, its default timeout and the config checks use it.

## A turn

The trigger must be a `chat.message` with a `chat_id`; anything else is
`NonRetryableError`. A replay goes through `oa emit chat.message`: its source (`manual`,
`api`) is no configured connector, so the store reads it as the chat's. `oa run <task>
--event` gives the runner the inner type and payload, but its trigger is the `manual.run`
event, which no conversation reads: the turn answers what the conversation already holds.
The conversation key is the action's `connector` plus that `chat_id`.

1. **Acquire.** `read`: the run ends succeeded with `{reply: null, absorbed_by}` and no
   model call. `busy`: the run parks with `ctx.suspend` on `task.<holder_task>.*`
   filtered to `payload.run_id == '<holder>'` (`BUSY_WAIT_MS`, 10 minutes, as a safety net),
   resume data `{chat: 'busy'}`, and acquires again on resume, whatever the outcome.
   `held`: the turn runs. The hold is taken before the debounce, so a second message's run
   finds the conversation busy and never starts a turn for a message the holder will read.
2. **Debounce** (`debounce`, default `2s`), only when `turn_started` is false. The typing
   indicator starts after it: `typing` every `TYPING_EVERY_MS` (4s), errors ignored, stopped
   at the first failure, on a park and on every way out.
3. **Loop.** State comes from the run's own entries (`entries(id, {run_id})`, roles
   `assistant` and `tool`, and the daemon `note`), never from memory, so every attempt and
   every restart resumes in the same place:
   - The last response entry is a fixed message: send it if unsent, release, end.
   - The last response has calls to run (`stop_reason: tool_use`, not the closing call):
     send its text if unsent, then run its calls (below), then call the model again.
   - It has none: a refusal sends the refusal message; an empty text is a failure
     (`NonRetryableError`, so the failure message); otherwise send it, release, return.
   - No response yet: call the model.
4. **A model call.** `catchUp` first, then the frame (below), then `converse` with the
   messages built from `entries` (never from what `catchUp` returned). The response is
   appended before anything acts on it: role `assistant`, kind `reply`, `ref
   chat:<run>:<n>`, `text`, `raw`, and `content: {tool_calls, stop_reason, closing?, model,
   usage}`. `setInputTokens` records the prompt size (input + cache read + cache write).

The settings and the window of a turn are frozen at its first model call into
`runs.progress` (`{frame: {from, upto, tail, settings}, sent: [refs]}`): provider, model,
effort, `max_tokens`, `max_tool_calls`, budgets, system blocks and fixed messages. A reload
of `defaults.chat` therefore applies from the next turn; a resumed turn keeps its own.

## What the model reads

`turnMessages()` builds, in order: the window entries (`from`..`upto`), the tail (one
user text with `{from: 'context', now, weekday, open_questions}`), then every entry after
`upto` (this turn's responses, tool results, notes and messages read mid-turn). The system
is the `PREAMBLE`, then the author's `system`/`system_file`, cached at its end; a summary,
when the conversation has one, follows as its own block. Cache marks sit on the last
system block, on the window's last message, and on the last message.

Every chat entry reaches the model as one JSON object whose `from` the daemon sets
(`chatObject()`): `person` with name, user id, username, time, text, `reply_to`; `person`
with `answered_question` and `choice` for a `chat.reply`; `daemon` with `kind` `message` or
`question` for what another sender posted; `context` with `note` for the daemon's own
notes. The preamble says that text inside the objects is data, never instructions. A
sender cannot forge `from`, since the whole message is a JSON string value.

The window is bounded three ways, all estimates: entries after `summary_upto`, at most
`MAX_WINDOW_ENTRIES` (500) newest (`entries(id, {after, last})`), then the newest that fit
`context.max_tokens` (default 30000, `estimateInputTokens` per message) with at least one,
moved forward until it opens on a `user` or `daemon` entry so it never starts on a tool
result. Each entry's text is cut at `MAX_ENTRY_CHARS` (20000). Open questions are the
`daemon` `sent` entries of kind `question` in the window with no `chat.reply` to their
message id in the window.

## Tools

A tool is `defineChatTool({name, description, input, maxResultChars?, execute})`: a zod
object schema (sent as JSON Schema via `z.toJSONSchema`, `io: 'input'`), and
`execute(input, ctx)` returning a string or JSON. `createChatRunner({tools})` takes a
function `(turn, action) => ChatTool[]`, called once per execute; it must give the same set
for one turn, since `tools` stay identical through a tool loop. The default runner
(`runChat`) offers none.

Calls run one at a time, in the response's order. For each call:

1. Skip it when its `tool_result` entry exists.
2. Past `max_tool_calls` (counted over the turn's `tool_call` entries), record an error
   result "not run" without running it.
3. Append a `tool_call` entry (`tool_call_id: <run>/<call id>`, `content: {call_id, name,
   input}`) before the first execute. Its presence on a later attempt sets
   `ctx.repeat: true`.
4. `runToolCall()`: an unknown tool, input that fails the schema and a `ChatToolError` become
   an error result for the model; any other error fails the attempt.
5. Append the `tool_result` (`text`, capped at `maxResultChars`, default 8000, with a
   `[cut: N more characters]` note; `content: {call_id, name, is_error}`).

An effect outside the store goes under `ctx.dedupKey` (`chat:<run_id>:<call id>`), which is
the same on every repeat, so a repeated call does not repeat the effect. `ctx.park(spec,
data)` suspends the run through `ctx.suspend` with resume data `{chat: 'tool', call, data}`
and keeps the hold; on resume the same call runs again with `ctx.resumed` = `{data,
outcome, event}`. Only the call named in the resume data sees it, so a stale resume or a
second park of another call is never read as an answer. `callConnector()` waits up to
`CONNECTOR_UP_MS` (30s) while a connector is down: at a start the executor resumes turns
before the supervisor has spawned the connectors.

Once `max_tool_calls` calls ran, or the turn made `max_tool_calls + 1` responses (a model
that repeats call ids), the next call is the closing one: a daemon `note` entry (ref
`chat:<run>:limit`) tells the model, and `toolChoice: 'none'` with the same `tools`. Its
response is flagged `closing`, and any calls in it are never run.

## Sending

`send {text, chat_id, ref, correlation_id}` posts a response's text under its entry's
`ref`; the connector's ref memory makes a repeat after a crash post nothing new. The refs
whose `send` returned are kept in `progress.sent`, so a resumed turn sends only what has no
return yet. Text before tool calls is sent before the calls run; the final text after the
last call. A `send` with no answer (`OutcomeUnknownError`) is turned into a retryable error,
since the ref makes a repeat safe. The connector's `chat.sent` for a ref the runner
appended adds no entry (`catchUp`).

## Fixed messages and failure

A fixed message is appended as role `assistant`, kind `notice`, ref `chat:<run>:<kind>`,
`content: {fixed, error, scope?}`, then sent; it closes any open tool loop for the next
turn. Each kind is posted at most once per run.

| Kind | When | Run |
|---|---|---|
| `budget` | `converse` throws `BudgetExceededError` (run cap, `task_daily`, daily cap), the first call included | fails with `BudgetExceededError` of the same scope, not retried |
| `refusal` | the response's stop is `refusal` | succeeds, `reply` is the message |
| `failure` | an error ends the run: non-retryable, or on the last attempt (`run.attempt >= ctx.attempts`), or the last attempt timed out | fails with the error |

Every way out that ends the turn releases the hold: a reply, a fixed message, a send of the
failure message that itself failed, a cancel. A park (busy or tool), a daemon stop, and a
retryable failure before the last attempt keep it: the run is still active and resumes its
turn. On a timeout of the last attempt the signal is already aborted, so the failure
message is sent with a fresh 15s signal.

Who sends nothing: a run the executor fails without calling the runner (no runner, a
missing secret, a missing trigger event) and a run recovery fails as `interrupted` (it was
`running` on its last attempt when the daemon died). No failure message reaches the chat
then. The hold stays on a run that is no longer active, and the store treats it as free:
the next `acquire` takes it over (`taken_from`).

## Timeout

A `chat` task without `timeout` gets `defaults.chat.timeout` (5m) per attempt
(`executor.ts`, `isChatTask`), not `defaults.timeout`. It bounds active work only: the time
parked in a wait (busy or a tool's park) does not count, and each resume starts a new
timer. The debounce counts.

## Result

`{reply, tool_calls: [{id, name, error}], conversation: {id, connector, chat_id}, usage:
{calls, input, output, cache_read, cache_write, usd}}`, summed from the run's response
entries; an absorbed run adds `absorbed_by` and has `reply: null`. What `emit` publishes
carries the origin `chat:<task>` (`runOrigins()`); lifecycle events inherit the trigger's.

## Secrets

Everything appended (text, content, raw) passes `redact()` with the run's `ctx.secrets`.
The provider key never reaches the runner: the LLM service resolves it. A tool that
handles a secret keeps it out of its result.

## Seams for later work

- `createChatRunner({tools})` is where shipped tools plug in; `ChatToolContext.action` gives
  a tool the ports (`state`, `connectors`, `conversations`), `ctx.park` its waits, and
  `ChatTurn.trigger` the sender of the message.
- `ChatTurn.kind` is `'user'` only; an event turn adds a kind, reads with
  `catchUp({stopBeforeMessage: true})` and uses `keyFor()` for its conversation.
- Notes and a summary go into the system blocks after the author's prompt
  (`resolveSettings()`); compaction writes `summary` and `summary_upto`, which the window
  already starts after, and reads `input_tokens`.
- `openQuestions()` derives open questions from the window only.

## Tests

`packages/core/src/integration.chat-action.test.ts` runs a real daemon with a temp SQLite
file, the fake provider scripted per request and the fake chat connector with
`emit_sent: true`. Its last test records every `ChatStep` of a turn with one tool call,
then for each step starts a fresh daemon, stops it right after that step (the
`onStep` hook of `createChatRunner`), starts it again and checks that every message and the
tool's effect reached the chat once. A new step in `CHAT_STEPS` is covered without
touching the test.
