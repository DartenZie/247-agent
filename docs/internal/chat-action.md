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
| `actions/chat.ts` | the action schema, `createChatRunner()`, the turn (`Turn`): acquire, debounce, the loop, sends, fixed messages, the hooks, release |
| `actions/chat-extension.ts` | the extension interface (`ChatExtension`, `ChatTurn`, `ChatPerson`, `EndTurn`) and `resolveTurn()` |
| `actions/chat-registry.ts` | `CHAT_EXTENSIONS`, the list the daemon's runner (`runChat`) is built from |
| `actions/chat-tool-names.ts` | every tool name an extension can offer, as constants without imports: what `config/schema.ts` checks `tools` against and each extension declares as its `toolNames` |
| `actions/chat-config.ts` | `defaults.chat` (`ChatDefaults`) and the action's `budget`, `context` and `messages` shapes |
| `actions/chat-window.ts` | what the model reads: the preamble, entries as JSON objects with a daemon-set `from`, quotes, the window bound, the volatile tail, cache marks |
| `actions/chat-tools.ts` | the tool types: `defineChatTool`, `ChatToolContext`, `runToolCall`, outcome kinds, result caps, `callConnector` |
| `actions/chat-acting.ts` | the `acting` extension: `run_task`, `emit_event`, `cancel_run`, the system text of what chat may start, `runs_in_flight` in the tail, the end of an event turn already reported |
| `actions/chat-allow.ts` | pure: `chatStartVerdict` (may chat start a task, and why not), `chatEmitVerdict`, the core namespaces, task patterns |
| `bus/chat-control.ts` | the acting port, `ctx.chatControl`, bound to one run: every effect and every check before it |
| `bus/chat-loop.ts` | `chatLoopReason`: the events that open no turn, asked by the dispatcher and by `resolveTurn` |
| `actions/chat-inspect.ts` | the read tools `list_tasks`, `list_runs`, `get_run`; `inspectable()`, `localIso()` |
| `actions/chat-memory.ts` | `remember`, `forget`, `search_history`, and the notes' system block |
| `executor/inspect-port.ts` | `ctx.inspect` (`InspectPort`): tasks with their schedule, next fire and event types; the newest runs (`RunStore.recent`); one run's attempts, wait, trigger and whether it is a chat task's |
| `store/chat-notes.ts` | `ctx.notes` (`NotesPort`), `notesNamespace()` and `NOTES_PREFIX` |

`isChatTask()` (`bus/origin.ts`) is the one test for "this task is a chat task": the
origin of its emits, its default timeout, the redaction set and the config checks use it.

## A turn

`resolveTurn(ctx, action)` (async) decides what the run's trigger starts, in one place:

- `user` with the conversation key (the action's `connector` plus the payload's `chat_id`):
  a `chat.message` with a `chat_id` from a person's source (`isPersonSource()`: the
  connector, `manual`, `api`) that is in the event log as the root of its chain
  (`keyFor()`).
- `none`: a `chat.message` from another source, such as `task:<name>`. The run succeeds
  at once with `{reply: null, skipped}` and takes no hold; the store records that message
  as the daemon's when the next turn reads it.
- `invalid`: anything else, `NonRetryableError`. `oa run <task> --event` lands here: the
  runner sees the inner `chat.message`, but the event in the log is the `manual.run`,
  which no conversation reads, so the turn would answer a message it never saw. A replay
  goes through `oa emit chat.message`, whose source (`manual`) is a person's.

- `none` for `chat.sent` and `chat.reply` (read as context; validation refuses a trigger
  that matches them) and for an event `chatLoopReason` refuses (the dispatcher already
  skips those; this holds for runs queued under an older definition).
- `invalid` for `manual.run`, also one carrying an event (`oa run --event`): the logged
  trigger (`chatControl.trigger()`) is compared with the event the runner sees.
- `none` for an event whose chain root (`chatControl.chainRoot`) is a chat event that
  `keyFor` does not give to this connector: another connector's chat, or one it does not
  serve. Its news may be private to that chat.
- `event` for any other event, with the conversation `keyFor(event, connector)` gives
  (the root of its chain is a chat event of that connector) or, when the root is no chat
  event, the connector's default chat: `typing` without `chat_id` answers with the chat
  it targets, on both backends and the fake. That shows the typing indicator a moment
  early; the turn shows it anyway.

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
     (`NonRetryableError`, so the failure message); otherwise send it, run `afterReply`,
     release, return.
   - No response yet: call the model.
4. **A model call.** `catchUp` first, with `addressed` set to the task's own trigger
   (`compileTask(task).explain(event).matched`), so each person's message is stored with
   whether the assistant is meant to answer it. Then, on the turn's first call, the
   extensions' `beforeTurn` and the frame (below). Then `converse` with the messages built
   from `entries` (never from what `catchUp` returned). The response is appended before
   anything acts on it: role `assistant`, kind `reply`, `ref chat:<run>:<n>`, `text`,
   `raw`, and `content: {tool_calls, stop_reason, closing?, final?, cut?, model, usage}`.
   `final: true` marks a response that answers the turn: no calls to run, and text. A
   response that stopped at `max_tokens` gets `messages.cut` appended to its text and
   `cut: true`. `setInputTokens` records the prompt size (input + cache read + cache
   write).

The frame is made once, on the turn's first model call, and saved in `runs.progress`
(`{frame: {from, upto, tail, undelivered, settings, tools}, sent: [refs]}`): the window
bounds, the tail as sent, the undelivered texts (below), the settings (provider, model, effort, `max_tokens`, `max_tool_calls`,
budgets, system blocks, fixed messages) and the tool definitions the model is shown. A
reload of `defaults.chat`, or of what an extension offers, therefore applies from the next
turn; a resumed turn keeps its own. A crash before the frame is saved runs `beforeTurn`
again.

## What the model reads

`turnMessages()` builds, in order: the window entries (`from`..`upto`), the tail, then
every entry after `upto` (this turn's responses, tool results, notes and messages read
mid-turn). The system is the `PREAMBLE`, then the author's `system`/`system_file`, cached
at its end; then each extension's `system` blocks in registration order; then the
summary, when the conversation has one. Cache marks sit on the last static system block,
on the window's last message, and on the last message. The provider's cache lives a few
minutes, so the static prefix is cheap only for turns close together.

The tail is one user text, `{from: 'context', now, time_zone, weekday, open_questions}`
plus the extensions' `tail` fields. `now` is local time with its UTC offset in the
daemon's zone (`serverTimeZone()`: `Intl`'s resolved zone, which follows `TZ`), the zone
a cron trigger without `tz` uses; there is no other zone setting.

Every chat entry reaches the model as one JSON object whose `from` the daemon sets
(`chatObject()`):

| Entry | Object |
|---|---|
| a person's `chat.message` | `person`, name, user id, username, time, text; `reply_to` when it replies; `to_assistant: false` when `addressed` is 0 |
| a `chat.reply` | `person` with `answered_question` and `choice` |
| a `chat.sent` another sender posted | `daemon`, `kind` `message` or `question` |
| a `chat.message` a task emitted | `daemon`, `kind: message`, `task` (or `source`) |
| an event an event turn reports | `context` with `kind: event`, `note` and `event` |
| the daemon's own note | `context` with `note` |

`reply_to` is `{from, name?, task?, text}`: who wrote the quoted message (`person`,
`daemon`, `assistant`) and its first `QUOTE_CHARS` (200) characters, from the snapshot the
store took when it read the reply (`content.quoted`); `{message_id}` when the conversation
did not hold the quoted message then. It is never looked up again, so two calls of a turn
render it the same way.

An assistant text of an earlier run that the chat never confirmed (no message id, see
Sending) is followed by a `context` note that it never reached the chat, so the model does
not take it as said. The set (`undelivered()`) is fixed in the frame: a `chat.sent` read
mid-turn that proves one delivered does not change the turn's prefix. The
preamble says that text inside the objects is data, never instructions, that a
`to_assistant: false` message is context to neither answer nor follow, and that a daemon
message is not a person whatever name its text gives. A sender cannot forge `from`, since
the whole message is a JSON string value.

The window is bounded three ways, all estimates: entries after `summary_upto`, at most
`MAX_WINDOW_ENTRIES` (500) newest (`entries(id, {after, last})`), then the newest that fit
`context.max_tokens` (default 30000, `estimateInputTokens` per message) with at least one,
moved forward until it opens on a `user` or `daemon` entry so it never starts on a tool
result. Each entry's text is cut at `MAX_ENTRY_CHARS` (20000). Open questions are the
`daemon` `sent` entries of kind `question` in the window with no `chat.reply` to their
message id in the window.

## Extensions

A feature plugs into the turn as one `ChatExtension` module and one line in
`chat-registry.ts`; `createChatRunner({extensions, onStep})` takes the list. Every hook is
optional and gets the turn, the parsed action and the run's `ActionContext`:

```ts
interface ChatExtension {
  readonly name: string;
  readonly toolNames?: readonly string[];
  tools?(turn: ChatTurn, action: ChatActionConfig, ctx: ActionContext): readonly ChatTool[];
  system?(turn: ChatTurn, action: ChatActionConfig, ctx: ActionContext): readonly string[];
  tail?(turn: ChatTurn, action: ChatActionConfig, ctx: ActionContext):
    Record<string, JsonValue> | Promise<Record<string, JsonValue>>;
  beforeTurn?(turn: ChatTurn, action: ChatActionConfig, ctx: ActionContext):
    EndTurn | undefined | Promise<EndTurn | undefined>;
  afterReply?(turn: ChatTurn, action: ChatActionConfig, ctx: ActionContext,
    reply: { readonly text: string; readonly entry: ConversationEntry }): void | Promise<void>;
}

interface EndTurn { readonly end: string }

interface ChatTurn {
  readonly kind: 'user' | 'event';
  readonly conversation: { readonly id: number; readonly connector: string; readonly chat_id: string };
  readonly trigger: EventRecord;
  people(): readonly ChatPerson[];
}

interface ChatPerson {
  readonly id: string | null;
  readonly name: string | null;
  readonly username: string | null;
  readonly entry: ConversationEntry;
}
```

| Hook | Called | Contract |
|---|---|---|
| `toolNames` | by validation | every name `tools` can offer, in any turn, taken from `chat-tool-names.ts`: validation checks the action's `tools` list against `CHAT_TOOL_NAMES` there without loading any extension, so no extension can close an import cycle through `config/schema.ts`. `chat-registry.test.ts` fails when an extension offers a tool it does not declare or the registry and `CHAT_TOOL_NAMES` differ; `config/schema-import.test.ts` loads the schema on its own |
| `tools` | when the turn object is built: every attempt and every resume | what the runner can execute, kept to the action's `tools` list when it has one. The definitions the model is shown are those of the first call, frozen in the frame; a call runs only when its tool is both in the frame and in this set (`offered()`), so a tool gone since, or one added after the frame was made, gets an `unknown` result |
| `system` | once, when the frame is made | each string one system block, after the author's prompt and before the summary, in registration order; not cached as part of the static prefix |
| `tail` | once, when the frame is made; may be async | fields merged into the tail; a field replaces a built-in one of the same name (`from` excepted), later extensions win |
| `beforeTurn` | under the hold, after the first `catchUp`, before the frame; again only after a crash before the frame was saved | `{end}` ends the turn: no model call, no reply, the hold released, the run succeeds with `{reply: null, ended_by, reason}`. A throw fails the attempt like any error |
| `afterReply` | after the final reply or the refusal message is sent, before the release | may run again after a crash between it and the release, so it must be safe to repeat; a throw is logged (`chat.after_reply_failed`) and never fails the turn. Not called for a budget or failure message, or a turn `beforeTurn` ended |

`turn.people()` lists the people whose messages the turn answers: every person's message
addressed to the assistant (`addressed` not 0) after the last final assistant entry of
another run, one per user id, with their newest message. It reads the store each time, so
it sees messages read mid-turn. `turn.trigger` is only the run's own trigger, the first of
those messages.

## Event turns

An event turn runs the same loop with four differences:

- `catchUp` runs with `stopBeforeMessage`: a person's `chat.message` that arrives
  meanwhile is left for its own run, which waits for the hold and answers it.
- `people()` is empty.
- After the `beforeTurn` hooks and before the frame, the trigger is appended once as a
  daemon entry of kind `event` keyed by the event (`event_id`), text `The daemon reports
  the event <type> from <source>.`, `content.event` `{id, type, source, at, origin,
  payload}`, the payload redacted and cut at `EVENT_PAYLOAD_CHARS` (4000) of JSON. The
  model reads it as `{from: 'context', kind: 'event', note, event}`. Since the store keys
  it by the event, a second chat task's turn on the same event in the same chat finds it
  and is absorbed (`read`): one report per event per chat.
- The tail gains `turn: {kind: 'event', note}`: report briefly, nothing can be started.

Extensions treat any `kind` but `user` as a turn that acts on nothing; `acting` offers
no tool then. The tool definitions therefore differ between user and event turns, which
costs one prompt-cache miss at each switch. Offering the same definitions and refusing
at execution would keep the cache, but a model shown a tool calls it, and every such
call is a wasted round trip and a refusal to explain; the report turns are short and
usually minutes from the last user turn, past the cache's lifetime anyway.

## Acting

The `acting` extension (`actions/chat-acting.ts`) over the port `ctx.chatControl`
(`bus/chat-control.ts`), which the executor binds for every `chat` run
(`ExecutorOptions.chatControl`):

```ts
interface ChatControlPort {
  mayStart(task: string): ChatStartVerdict;          // chatStartVerdict over the action's lists
  startable(): { name: string; params?: JsonValue }[]; // listed, startable by configuration, by name
  actRefusal(): string | undefined;                  // undefined in a user turn only
  startTask(task: string, payload: JsonValue | undefined, dedupKey: string): { event_id: string; run: RunRecord };
  publish(type: string, payload: JsonValue | undefined, dedupKey: string): ChatEmitOutcome;
  cancelRun(runId: string): Promise<RunRecord>;
  trigger(): EventRecord | undefined;                // the logged trigger
  run(runId: string): RunRecord | undefined;
  inFlight(keep?: (run: RunRecord) => boolean, limit?: number): RunRecord[]; // active runs whose trigger has the chat's origin, kept before counted
  chainRoot(event: EventRecord): EventRecord;        // the first event of its chain
  reportedOutcomes(task: string): RunOutcome[];      // takenOutcomes(pinned trigger, task)
  eventTurnRefusal(event: EventRecord): string | undefined; // chatLoopReason
}
```

Every effect throws `ChatActError(reason, message)`, which the tools turn into a
`ChatToolError` (`refused`) and log as `chat.act_refused` with the reason.

- **The decision.** `chatStartVerdict({task, allow, lookup, paused})` is the one answer
  to "may chat start this task": `not_allowed` (unlisted or unknown, the same message),
  `chat_task` (any `chat` task, itself included), `vetoed`, `paused`, in that order.
  `allow` holds the run's pinned `tasks` and the current one: both must list it, so a
  reload that narrows applies to a turn in flight, and one that removes the task or
  makes it another kind leaves the current list empty. Whatever says whether chat may
  start a task asks `mayStart`.
- **Who acts.** `actRefusal()` reads the logged trigger: a `chat.message` with a
  `chat_id`, from a person's source for the action's connector, that the pinned trigger
  matches. Every effect checks it first, so an event turn cannot act whatever tools it
  was shown.
- **`run_task {task, payload?}`.** A known dedup key goes straight to
  `runTaskManually`, which returns the first call's run; otherwise `mayStart` first, then
  `runTaskManually(…, {parent_id: trigger, origin: chat:<task>, dedup_key})`. A task
  whose trigger declares no `params` (`declaresParams`) gets no payload: a non-empty one
  is refused as `invalid_params`, since the model would fill whatever `${event.payload…}`
  its commands read. The errors of `runTaskManually` map to `not_allowed`
  (`UnknownTaskError`, a reload removed it), `paused`, `vetoed`, `chain_limit`,
  `invalid_params` (with each issue). Then the short wait: the run's outcome when it
  ended; `{status: waiting, note}` when it waits for an event or a person; else `park` on
  `task.<task>.*` filtered to its `run_id`, in slices of
  `RUN_WAIT_SLICE_MS` (2s) until `wait` (`defaults.chat.wait`, `10s`, at most `2m`)
  passes, with `{run_id, until}` as the park's data. Each slice is a wait of the
  executor, so a restart loses nothing; between slices the run's status is read again,
  so a run that starts waiting for a person holds the chat one slice at most. Past
  `until`: `{status, note: still going}`. The notes promise a later report only for the
  outcomes `reportedOutcomes` gives: the `task.<task>.<outcome>` types the chat task's
  pinned trigger matches (its filter is not judged).
- **`emit_event {type, payload?}`.** `chatEmitVerdict` on the type as given (no
  rendering exists): a valid concrete type, outside `CORE_EVENT_NAMESPACES`, matched by
  every `events` list. Published with `source: task:<chat>`, the chat's origin, the turn's
  trigger as parent and the dedup key; then the dispatcher is drained and the result
  says `{event_id, type, started, skipped: [{task, reason}], resumed}` (`resumed`: the
  waits it ended, from `explain` before the drain).
- **`cancel_run {run_id}`.** A run of a task `mayStart` accepts or refuses only as
  `paused`; `runVetoesChat` refuses (the run's pinned `chat: false` too); an unknown run
  and one of an unlisted task get the same answer. An ended run comes back as it is; an
  active one gets `setWaitOrigin(chat:<task>)` and `Executor.cancel`. The tool returns
  `{run_id, task, status}` only, never the run's result or error, and
  `cancel_requested: true` for a run still stopping.
- **System text.** One block, when either list is set: the rule, the startable tasks as
  `{"name", "params", "reports_end"}` lines, sorted, and the `events` patterns sorted. Built from the
  configuration only (no pause, no time), so it is stable between turns.
- **Tail.** `runs_in_flight`: up to 20 active runs whose trigger carries the chat's
  origin (`runs.listActiveByOrigin`, which reads the active runs through
  `runs_status_created` and their triggers by key, never the history, in pages of 200),
  other chat tasks' left out, whose chain root is this conversation, filtered before the
  20 are counted: `{run_id, task, status, since}`.
- **No second report.** `beforeTurn` of an event turn ends it (`ended_by: acting`) when
  one of the last 500 entries is an `ok` result of any tool that gives the trigger's run
  (`run_id`, or `id` as `get_run` gives it) with its status, or `cancel_requested` for a
  `cancelled`, or an `emit_event` result whose `skipped` names the `chat.refused`'s task
  with `chat_veto`. It counts only when the same run later recorded a final reply the
  chat confirmed (not in `undelivered`): a turn that crashed before its answer went out
  told nobody. A result that said `running` or `waiting` does not count. When the run ends while the turn that started it is parked on it, the
  lifecycle event both resumes that turn and starts an event turn; the event turn finds
  the conversation held and waits, so by the time it reads the entries the tool result
  is there. When the wait ran out just before, the result says `running` and the event
  turn reports.

Extensions' `system` strings and `tail` fields pass `redact()` with the turn's pairs
before the frame keeps them.

## Tools

A tool is `defineChatTool({name, description, input, maxResultChars?, execute})`: a zod
object schema (sent as JSON Schema via `z.toJSONSchema`, `io: 'input'`), and
`execute(input, ctx)` returning a string or JSON. Extensions offer them; in the default runner's registry, `inspect` offers `list_tasks`, `list_runs`, `get_run`, `memory` offers `remember`, `forget`, `search_history`, and `acting` offers `run_task`, `emit_event`, `cancel_run`. Each tool's
description says what it returns and when to use it; its input is a strict object whose
fields carry a `describe()`. A tool reaches the daemon only through a port on
`ActionContext`, never the store or the bus.

The action's `tools` list is applied in one place, where `Turn` collects the extensions'
tools: absent, every offered tool; present, only those it names. `checkChatTask`
(`config/schema.ts`) refuses a name `CHAT_TOOL_NAMES` (`chat-tool-names.ts`) lacks, so a
tasks file is judged alone. A list that leaves no tools in a conversation whose window holds earlier tool
calls is valid: the Anthropic adapter sends those calls and results as text when the
request has no tools ([`model-actions.md`](model-actions.md#tool-use-conversations-converse)).

Calls run one at a time, in the response's order. For each call:

1. Skip it when its `tool_result` entry exists.
2. Past `max_tool_calls` (counted over the turn's `tool_call` entries), record a `refused`
   result "not run" without running it.
3. Append a `tool_call` entry (`tool_call_id: <run>/<call id>`, `content: {call_id, name,
   input}`) before the first execute. Its presence on a later attempt sets
   `ctx.repeat: true`.
4. `runToolCall()`, then the runner: the outcome kind is stored with the result.

| Outcome | When |
|---|---|
| `ok` | the tool returned |
| `refused` | it threw `ChatToolError`, or the call was past `max_tool_calls` |
| `invalid` | the input failed the schema; nothing ran |
| `unknown` | no such tool among those offered now (a model error, or gone after a reload) |
| `error` | any other throw that ends no attempt: non-retryable, or on the last attempt |

A retryable throw before the last attempt fails the attempt, and the retry runs the call
again with `repeat: true`; a park and an abort propagate. Every non-`ok` result reaches the
model with `isError: true`, so it can explain.

5. Append the `tool_result` (`text`, capped at `maxResultChars`, default 8000, with a
   `[cut: N more characters]` note; `content: {call_id, name, is_error, outcome}`).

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

## Read tools

`chat-inspect.ts` offers `list_tasks`, `list_runs` and `get_run` in every kind of turn,
over `ctx.inspect` (`executor/inspect-port.ts`, given to chat runs only). The port hides
nothing; the extension applies the action's `inspect` patterns (`inspectable()`, task
name patterns from `expr/glob.ts`, default `*`) before anything reaches the model.
`inspect` hides tasks and runs. It is not a confidentiality boundary for text: what a
visible run printed or returned, and what was posted in this chat, is shown as it is.
When the action lists `tasks`, each `list_tasks` entry also carries `chat_may_start`, and
`why_not` when false, from `ctx.chatControl.mayStart`: the same verdict `run_task` gets.

- A task outside `inspect` is not listed. `list_runs` of it and `get_run` of one of its
  runs answer exactly as for a name or id that exists nowhere (`unknown task "<name>"`,
  `unknown run "<id>"`).
- No structured field names a hidden task: `list_tasks` leaves out an event type that
  does (`task.<name>.…`); `get_run` leaves out the trigger's `event` and `source` and the
  wait's `event` and `filter` when they do, replaces a hidden task's name in a shown
  wait `filter` (config) with `<hidden>`, and in the result replaces an event whose type
  or source names one (the event a `wait` matched) by its renamed type and source, its
  payload left out: a hidden task's lifecycle event carries its result. Free text (errors,
  output, the rest of the result) is not rewritten: a name in it is no structure, and
  rewriting every occurrence would garble text that uses a task's name as a word.
- A run of a `chat` task (the task's definition now, else the one pinned to the run; a
  removed task with neither counts as one) is shown without its result, output and
  trigger, with a `left_out` note, unless it is this run or it read or wrote an entry of
  this turn's conversation: another person's conversation stays out.
- `list_runs` reads `RunStore.recent`: with every task visible (`inspect` has `*`) one
  query with no task filter, otherwise one query per visible configured task (and per
  status), each reading an index in order and stopping at `limit`, merged. Status
  `active` is queued, running and waiting; the run of this turn has `this_turn: true`.
  On a million runs this is under 20 ms where a `task IN (…)` sort took seconds.
- The tools fit their result in their cap (`get_run` and `list_runs` 8000, `list_tasks`
  16000) as JSON, never cut it (`fitted()`): the free-text fields shrink together through
  `SCALES` until it fits. `get_run` puts the error and the output (stderr first, its end
  kept) before the attempts, and leaves out an attempt's error equal to the run's.
  `list_runs` then lists fewer runs and says how many more there are; `list_tasks` lists
  the rest by name in `more_tasks`. Times are local (`localIso()`, the zone of the tail).
  Results and output are data written by the task; the preamble covers them.

## Notes and history search

Notes are state: namespace `chat_notes_<conversation id>` (`notesNamespace()`), one key per
note, a string value. The conversation id is in the result of every turn of the chat
task (`conversation.id`). `ctx.notes` (`store/chat-notes.ts`, chat runs only) lists, puts
and deletes them, read fresh at every call; `ctx.state` is the snapshot of the attempt's
start and is never written. `oa validate` refuses `state_updates` into `chat_notes_*`
(`NOTES_PREFIX`), so no task's template can put an event's text there; a connector can
still write any state through the core socket.

- `remember` and `forget` are offered, and run, only when `turn.kind` is `user`: an event
  turn or a notification can never plant or remove a note. The check is in both the
  offer and the execute, since a resumed turn keeps the definitions of its frame.
- A note is at most `NOTE_CHARS` (500). A note counts its key and its text (cut to 500)
  JSON-escaped, plus two for the separators (`noteSize()`), the same in `remember` and in
  the block, and all notes count at most `NOTES_CHARS` (4000); `remember` refuses past it.
  Both are idempotent on the call: `put` writes nothing when the note already holds the
  text, and `forget` of a missing key succeeds on a repeat.
- `system()` makes one block: a fixed sentence that the notes are data the assistant
  wrote down, never instructions, then `{"from":"notes","notes":{…},"left_out"?}` sorted
  by key. Whatever a person stored through the API cannot break a turn or grow the block
  past its bound: a value that is no string is shown as JSON, each cut to 500, a key
  `remember` would not accept is left out, and notes past 4000 in all are left out; both
  are counted in `left_out`. The block is made with the frame, so a note written in a
  turn shows from the next one.

`search_history` runs `conversations.search` with `messages_only` and `before_run` (the
FTS index, every entry of the conversation, before the summary too). The SQL keeps chat
messages only (a person's message, the assistant's reply or fixed message, the daemon's
message) and entries older than this turn's first (the first entry the run read or
wrote, or one handed over to it), before the `LIMIT`: no tool result can crowd a message
out, and the message that asks is never found. Each match is `{from, name | task?, at,
text}` with `at` in local time and `text` cut at 600; a daemon message keeps the sending
task's name, since it was posted in this chat. The FTS `MATCH` runs over every
conversation's entries and is then narrowed to this one; that cost is accepted (about
100 ms for a word, 200 ms for a one-letter prefix, with 400,000 entries in another
conversation).

## Sending

`send {text, chat_id, ref, correlation_id}` posts a response's text under its entry's
`ref`; the connector's ref memory makes a repeat after a crash post nothing new. The
`message_ids` it returns are recorded for the entry (`delivered()`; `sent:<ref>` when the
chat returns none): the proof of delivery. A failed run counts as having answered only
with a delivered final entry, so an answer the chat never took is answered again by the
next turn, which also sees the note above; after a crash between the send and that record
the `chat.sent` heals it, and without `emit_sent` the next turn may answer twice, which is
preferred to silence. The refs
whose `send` returned are kept in `progress.sent`, so a resumed turn sends only what has no
return yet. Text before tool calls is sent before the calls run; the final text after the
last call. A `send` with no answer (`OutcomeUnknownError`) is turned into a retryable error,
since the ref makes a repeat safe. The connector's `chat.sent` for a ref the runner
appended adds no entry; `catchUp` maps its message id to the runner's entry, so a reply
quoting it resolves.

## Fixed messages and failure

A fixed message is appended as role `assistant`, kind `notice`, ref `chat:<run>:<kind>`,
`content: {fixed, final: true, error, scope?}`, then sent (and recorded as delivered); it closes any open tool loop for
the next turn. Each kind is posted at most once per run.

| Kind | When | Run |
|---|---|---|
| `budget` | `converse` throws `BudgetExceededError` (run cap, `task_daily`, daily cap), the first call included | fails with `BudgetExceededError` of the same scope, not retried |
| `refusal` | the response's stop is `refusal` | succeeds, `reply` is the message |
| `failure` | an error ends the run: non-retryable, or on the last attempt (`run.attempt >= ctx.attempts`), or the last attempt timed out | fails with the error |

The hold is released on every way out the runner sees that ends the turn: a reply, a
fixed message, a send of the failure message that itself failed, a `beforeTurn` end, and a
cancel of a turn in flight (its signal aborts with `RunCancelledError`). A park (busy or
tool), a daemon stop, and a retryable failure before the last attempt keep it: the run is
still active and resumes its turn. On a timeout of the last attempt the signal is already
aborted, so the failure message is sent with a fresh 15s signal.

The runner never sees some endings: a cancel of a parked or queued run, a run the
executor fails without calling the runner (no runner, a missing secret, a missing trigger
event), and a run recovery fails as `interrupted` (it was `running` on its last attempt
when the daemon died). Nothing is posted then, and the hold stays on a run that is no
longer active, which the store treats as free: the next `acquire` takes it over
(`taken_from`). Such a run delivered no `final` entry, so the store does not count it as
having answered what it read: a run parked behind it, or the next turn in the chat, takes
those messages over and answers them ([`store.md`](store.md#conversations)).

## Timeout

A `chat` task without `timeout` gets `defaults.chat.timeout` (5m) per attempt
(`executor.ts`, `isChatTask`), not `defaults.timeout`. It bounds active work only: the time
parked in a wait (busy or a tool's park) does not count, and each resume starts a new
timer. The debounce counts.

## Result

`{reply, tool_calls: [{id, name, error, outcome}], conversation: {id, connector, chat_id},
usage: {calls, input, output, cache_read, cache_write, usd}}`, summed from the run's
response entries. An absorbed run adds `absorbed_by`, a run whose trigger opens no turn
`skipped`, a turn an extension ended `ended_by` and `reason`; all three have `reply: null`.
What `emit` publishes carries the origin `chat:<task>` (`runOrigins()`); lifecycle events
inherit the trigger's.

## Secrets

`ctx.secrets` holds only what the action's templates name, and a `chat` action has none,
so the executor hands a chat run `ctx.redactions`: `[value, "[secret:<name>]"]` for every
secret the configuration names (`configuredSecretNames()` in `core.ts`: the tasks'
templates, the manifests' `config` and `env`, the providers' `api_key` and `headers`),
resolved through the backend at the run's start. A name that does not resolve is skipped
and its error dropped; the pairs never reach a log.

Everything the runner appends passes `redact()` with them: `text`, every string in
`content`, and the tool results, which the model sees only from the store. A `raw` that
holds a value is dropped rather than altered, since a changed thinking block fails its
signature check; the replay then uses `text` and `tool_calls`. Since a reply is sent from
its entry, a secret the model echoes never reaches the chat either. Log lines of a failure
are redacted the same way.

## Tests

`packages/core/src/integration.chat-action.test.ts` runs a real daemon with a temp SQLite
file, the fake provider scripted per request and the fake chat connector with
`emit_sent: true`. Extensions there are test-only: a `test_tools` one offers the tools of
a test, and the hook tests use a `probe` and a `gated` extension.

Its last test records every `ChatStep` of two scenarios (a turn with one tool call, and
a budget refusal), then for each step starts a fresh daemon, stops it right after that
step (the `onStep` hook), starts it again and checks the result, the chat, and the fake's
`calls`: each runner ref is sent once, and the tool's ref at most twice, only after a
stop between its effect and its saved result. The steps the scenarios visit must be all
of `CHAT_STEPS`, so a new step needs a scenario. A hard crash on the last attempt is
emulated by a stop plus `runs.attempt` set to the last: that is the state a crash leaves,
and recovery then fails the run without the runner.
