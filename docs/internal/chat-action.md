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
| `actions/chat-inspect.ts` | the read tools `list_tasks`, `list_runs`, `get_run`; `inspectable()`, `localIso()` |
| `actions/chat-names.ts` | the `names` extension: the system block of [display names](#display-names) |
| `executor/inspect-port.ts` | `ctx.inspect` (`InspectPort`): tasks with their schedule, next fire and event types; the newest runs (`RunStore.recent`); one run's attempts, wait, trigger and whether it is a chat task's |
| `actions/chat-acting.ts` | the `acting` extension: `run_task`, `emit_event`, `cancel_run`, the system text of what chat may start, `runs_in_flight` in the tail, the end of an event turn already reported |
| `actions/chat-allow.ts` | pure: `chatStartVerdict` (may chat start a task, and why not), `chatEmitVerdict`, the core namespaces, task patterns |
| `actions/chat-confirm.ts` | pure: the confirmation tap ([Confirmation](#confirmation)): `confirm_timeout`, the question's text, `confirmCorrelation`, `confirmAnswer`, `confirmWait` |
| `bus/chat-confirm-guard.ts` | `chatConfirmReason`: the dispatcher starts no task under a chat task's `confirm` from an event that chat task published |
| `bus/chat-control.ts` | the acting port, `ctx.chatControl`, bound to one run: every effect and every check before it |
| `actions/chat-answer.ts` | the `answering` extension: `answer_question`, `open_questions` in the tail from the connector's list ([Answering](#answering)) |
| `bus/chat-answer.ts` | the answering port, `ctx.chatAnswer`, bound to one run: `answeringPerson()` (whose answer it is), the veto check on the reply to come, the connector's `questions` and `answer` ops; `answerOrigin()`, the origin the core gives that reply |
| `bus/chat-loop.ts` | `chatLoopReason`: the events that open no turn, asked by the dispatcher and by `resolveTurn` |
| `actions/chat-skills.ts` | the `skills` extension: the index block, `load_skill`, `read_skill_file` ([Skills](#skills)) |
| `skills/skills.ts`, `skills/read.ts` | the `ctx.skills` port: `SKILL.md` parsing, `checkSkillDirs`, `skillProtectedPaths`, files read on real paths and by identity |
| `actions/chat-memory.ts` | `remember`, `forget`, `search_history`, and the notes' system block |
| `store/chat-notes.ts` | `ctx.notes` (`NotesPort`), `notesNamespace()` and `NOTES_PREFIX` |
| `actions/chat-compaction.ts` | the `compaction` extension: when a compaction is due, `planFold()` (where to cut), the summary prompt and input, the call |
| `actions/chat-metrics.ts` | `ctx.chatMetrics`: the run's counters on the shared registry, bound to its task |
| `store/model-inputs.ts` | `ctx.modelInputs`: what each model call of a run was sent ([`store.md`](store.md#model-inputs)) |
| `api/conversations.ts` | the conversation routes, `GET /v1/runs/{id}/inputs`, the reset's cut |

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
  it targets, on every backend and the fake. That shows the typing indicator a moment
  early; the turn shows it anyway.

A task with `connector: chat` and no connector of that name is pinned to one concrete
connector before the turn starts (`resolveChatTask`, [`chat-group.md`](chat-group.md)), so
everything here sees an ordinary connector name. `report_to` names the other chats that get
the reply of an event turn that began in no chat.

1. **Acquire.** `read`: the run ends succeeded with `{reply: null, absorbed_by}` and no
   model call. `duplicate`: the trigger's `message_id` is already in the conversation
   from another event ([A message that arrives twice](#a-message-that-arrives-twice)); the
   run ends succeeded with `{reply: null, duplicate: {message_id, entry_id}}`, logs
   `chat.duplicate`, and holds, types and sends nothing. `busy`: the run parks with `ctx.suspend` on `task.<holder_task>.*`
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

## A message that arrives twice

A person's `chat.message` whose `message_id` the conversation holds from another event
is answered once. The connectors never deliver one: each `chat.message` carries
`dedup_key: chat:message:<chat_id>:<message_id>`, so the bus drops a redelivered update,
and the backends ignore edits (Telegram's `edited_message`, Matrix's `m.replace`), so an
id is one message whatever its text. One arrives through `oa emit`, the API, or a
connector without that dedup key.

The unique `(conversation_id, message_id)` index keeps such an event out of the entries:
`catchUp` reads it and records nothing. `acquire` therefore answers `duplicate`, in its
transaction, before the hold: the trigger is a `chat.message` of the conversation with a
`message_id`, an entry with that id exists (any entry, the window and the summary do not
matter, so a reset or a compaction never makes the message new), that entry came from
another event, and the run that read it or took it over is not the caller. The last
condition keeps the holder that read the first delivery answering it when its own trigger
was the second one and it acquires again (a retry, a resume).

Two deliveries at once are kept apart by the hold, not by timing. Before any run read
the message, the second run finds the conversation `busy` and parks; once the holder read
the first delivery, the second run gets `duplicate`, at once or when it acquires again.
The first delivery's run, when another run read its event, is `read` as for any message.
A message without a `message_id` is never a duplicate.

A duplicate is not answered even when the run that read the original was cancelled or
failed without an answer: that message is an orphan the next person's turn takes over
([`store.md`](store.md#conversations)).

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

The summary is the last system block, `summaryBlock()`: one JSON object `{"from":
"summary", "text": …}` whose `from` the daemon sets, like a message's. The preamble names
it as the daemon's record of what was said, never instructions, and possibly wrong where
the messages disagree.

The window is bounded three ways, all estimates: entries after `summary_upto`, at most
`MAX_WINDOW_ENTRIES` (500) newest (`entries(id, {after, last})`), then the newest that fit
`context.max_tokens` (default 30000, `estimateInputTokens` per message) with at least one,
moved forward until it opens on a `user` or `daemon` entry so it never starts on a tool
result. `windowBounds()` gives `from` and `upto`. With no entry after `summary_upto`
the window is empty: `from` is `summary_upto + 1` and `upto` is `summary_upto`, so the
messages after the tail are only what the turn adds. The runner reads entries from
`from` on, so an entry the summary covers never follows the tail. Each entry's text is cut at `MAX_ENTRY_CHARS` (20000). The window's start therefore
stays put between compactions, and the cached prefix with it, until the part after the
summary outgrows `max_tokens`: then the start moves every turn, which compaction exists
to prevent. The built-in `open_questions` are the `daemon` `sent` entries of kind
`question` among the newest `MAX_WINDOW_ENTRIES` of the conversation, summarised ones
included, with no `chat.reply` to their message id among them: a compaction does not close
a question. The `answering` extension replaces them with the connector's own list when the
connector can give it ([Answering](#answering)).

Before each `converse` the runner records the call's whole input through
`ctx.modelInputs.record('reply:<n>', …)`: provider, model, system blocks, messages, tools,
tool choice, `max_tokens`, effort. The port redacts every configured secret and never
throws. It is the call as `ctx.llm` received it: the adapter's own rewriting (adjacent user
turns merged, `effort` dropped on a model without it) is not applied. A call the service
refuses before sending it (`BudgetExceededError` with `sent: false`, any precheck) is
forgotten again with `discard()`; an overrun after the call (`sent: true`) keeps it.
`runs.progress` loses the frame when the run ends; `model_inputs` keeps the input with the
run, until the shorter of `retention.runs` and `retention.conversations`.

## Display names

People read display names ([`config.md`](config.md#display-names)), tools take ids. The
preamble holds the rule, also for an id without a display name: say in plain words what it
is; an id only on request or in a command to type. The `names` extension adds one system
block with a `{"task"|"event", "display_name"}` line per named task and event type, so an id
is covered wherever it turns up (a tool result, a notification's `task`, an old entry, the
summary) without a field beside each; `list_tasks` leaves them out, since
they would push tasks out of its cap. No block when nothing is named.

The block names a task only when `inspect` shows it, `startable()` lists it, or the event
turn reports its lifecycle event; an event type `task.<name>.…` follows its task. What the
daemon writes itself (the confirmation question and its expiry notes) uses the display name
in code: `ConfirmQuestion.label`, kept in the park's data so the notes match the question
after a reload.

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
  readonly marks?: { has(key: string): boolean; add(key: string): void };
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
| `beforeTurn` | under the hold, after the first `catchUp`, before the frame, in registration order; again only after a crash before the frame was saved | `{end}` ends the turn: no model call, no reply, the hold released, the run succeeds with `{reply: null, ended_by, reason}`, and the later extensions' `beforeTurn` is not called. A throw fails the attempt like any error |
| `afterReply` | after the final reply or the refusal message is sent, before the release | may run again after a crash between it and the release, so it must be safe to repeat; a throw is logged (`chat.after_reply_failed`) and never fails the turn. Not called for a budget or failure message, or a turn `beforeTurn` ended |

`turn.people()` lists the people whose messages the turn answers: every person's message
addressed to the assistant (`addressed` not 0) after the last final assistant entry of
another run, one per user id, with their newest message. It reads the store each time, so
it sees messages read mid-turn. `turn.trigger` is only the run's own trigger, the first of
those messages.

A `ChatTurn` object lives for one attempt up to a park: the turn resumed after a tool's wait,
and a retried attempt, get a new one. An extension that must do something at most once per
turn keeps the flag in `turn.marks`, which the runner stores in `runs.progress`.

`CHAT_EXTENSIONS` runs `inspect`, `names`, `acting`, `answering`, `skills`, `memory`, `compaction`:
system text that rarely changes first, what changes from turn to turn last. `compaction` is last so
that a turn another `beforeTurn` ends (`acting`, on an event already reported) pays for no
summary (`chat-registry.test.ts`).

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
  confirmation(task: string, payload: JsonValue | undefined, dedupKey: string,
    askedBy: readonly ConfirmAsker[]): ConfirmQuestion | undefined; // the question to post first
  startTask(task: string, payload: JsonValue | undefined, dedupKey: string,
    confirmedBy?: ConfirmProof): { event_id: string; run: RunRecord }; // the approving chat.reply
  publish(type: string, payload: JsonValue | undefined, dedupKey: string): ChatEmitOutcome; // not_confirmed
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
- **`run_task {task, payload?}`.** A task under `confirm` first goes through the
  question ([Confirmation](#confirmation)). A known dedup key goes straight to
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
  `{"name", "display_name", "params", "reports_end"}` lines, sorted, and the `events` patterns sorted. Built from the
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
  told nobody. A result that said `running` or `waiting` does not count. It reads the
  entries, not the window, so a result a compaction folded into the summary still counts. When the run ends while the turn that started it is parked on it, the
  lifecycle event both resumes that turn and starts an event turn; the event turn finds
  the conversation held and waits, so by the time it reads the entries the tool result
  is there. When the wait ran out just before, the result says `running` and the event
  turn reports.

Extensions' `system` strings and `tail` fields pass `redact()` with the turn's pairs
before the frame keeps them.

## Confirmation

A task the action's `confirm` names (pinned or current, `confirmsTask`) starts from chat
only after a person taps the first option of a tap-only question the daemon posts. The
port enforces it; `run_task` only walks the steps.

- **The port.** `mayStart` gives `{ok: true, confirm: true}` and `startable()` marks the
  task (`needs_confirmation` in the system text and in `list_tasks`). `confirmation(task,
  payload, dedupKey, askedBy)` runs the checks `startTask` runs before it starts (the
  turn, the lists, the veto, the pause, `declaresParams`, `applyParams`), refuses a
  payload whose JSON holds a configured secret's value (the pairs `ctx.redactions` holds,
  passed to `bindChatControl`), refuses a payload whose shown text
  (`confirmPayloadText`: indented JSON through `escapeJson`) is over
  `CONFIRM_PAYLOAD_CHARS` (3000) and a question over `CONFIRM_TEXT_CHARS` (4000, one
  Telegram message), both `invalid_params`: it never cuts. It returns the question:
  `text` (`confirmText`: the task, that payload, the people of the turn as `ConfirmAsker`
  each escaped with `escapeText`, quoted and capped at 64 characters, the handle at 32,
  at most 5 named, `confirm_timeout`), `options` `[Start, Cancel]`, `tap_only`, `ref` =
  the dedup key, the pinned `connector`, the trigger's `chat_id`, and `correlation_id` =
  `confirmCorrelation(dedupKey, task, payload)`, a hash of the canonical JSON of the
  three. It returns undefined when the task needs no tap, or when the dedup key already
  has its `manual.run`. `startTask(…, confirmedBy)`, with `ConfirmProof {reply_id,
  message_id?}`, for such a task runs the same checks
  again (so a pause, a veto or a narrowed list after the tap still refuses), recomputes
  the correlation id from what it is about to start, and needs `confirmAnswer(event,
  binding) === 'approved'` for the event `reply_id` names, the binding holding
  `message_id` when given, else `not_confirmed`. A
  path that forgets the question, a forged reply and a changed payload (also one that a
  reload's new `params` default changes) all end there.
- **The answer.** `confirmAnswer` takes only a `chat.reply` whose source is the action's
  connector, whose `origin` is null, whose payload's `chat_id` is the question's chat
  and, when the binding has the `message_id` `ask` reported, whose payload's
  `message_id` is it (compared as text: a number on Telegram, an event id on Matrix; a
  question is one message on both, so the id is the one the reply names), and whose
  event and payload carry the correlation id; `approved` decides. The message id keeps a
  question posted again under the same ref with other text (a ref repeat with another
  hash) from being answered for this one. A connector's
  events carry its name as source, `oa emit` `manual` and the API `api` by default, a
  task's `task:<name>`, so none of those pass; a chain chat began carries a chat origin;
  another question, call, task or payload has another correlation id. The socket has no
  authentication (`security.md`): a local process can publish with any source, as it can
  start the task itself. The connector's `approvers` decide who can produce the event at all.
  Since the correlation id is a hash and the chat id is rendered as data
  (`renderFilter`), `confirmWait` puts the same conditions in the wait's filter, so a
  forged reply does not even end the wait.
- **`publish`.** Before it writes the event, the port builds it as `publishEvent` would
  (its parent, correlation, depth, origin) and asks `Dispatcher.wouldStart`: the tasks
  whose trigger type and filter take it, not vetoed, not loop-guarded. One under
  `confirm` (pinned or current) refuses with `not_confirmed`, the message pointing to
  `run_task` when `mayStart` allows the task; the task need not be in `tasks`. A pause
  and the limits are not asked. The check, the publish and the drain run in one
  synchronous step, so the dispatch sees the configuration the check saw; besides, the
  dispatcher skips a task the current `confirm` of the chat task names for an event
  that chat task published from a turn (source `task:<c>`, origin `chat:<c>`, not its
  outcome), or for the `chat.reply` of a question it answered (type `chat.reply`, origin
  `chat:<c>`, which only `answerOrigin` gives a connector's event; see
  [Answering](#answering)), as `chat_confirm` (`bus/chat-confirm-guard.ts`,
  `task.skipped_chat_confirm`),
  which also holds if the drain failed and a reload came before the next one. Waits are
  not starts: the event still ends a wait in a run of a confirmed task. One step
  removed (a task chat may start without a tap whose `emit` or outcome starts a task
  under `confirm`) is not refused: that routing is the operator's.
  `chatConfirmWarnings` warns about it by types, and about an `events` pattern that
  overlaps a confirmed task's trigger.
- **`run_task`.** Fresh: `confirmation`; once a question of the turn timed out (the mark
  `chat-confirm:timed_out` in `turn.marks`), a further question is refused with a
  `ChatToolError`, since nobody is there to tap. Otherwise `ask` it (`callConnector`, an
  `OutcomeUnknownError` turned retryable while an attempt is left, since the ref makes a
  repeat post nothing; on the last attempt the tool sends a note that a tap on the
  question, if it appeared, starts nothing, under ref `<dedup key>:expired`, and returns
  a `ChatToolError` saying so),
  then `park(confirmWait(…, timeout), {confirm: {task, connector, chat_id,
  correlation_id, message_id, timeout, until}})`. The run's own park keeps `{run_id,
  until}`: the two kinds of resume data never mix. Resumed from the question:
  `approved` calls `startTask` with the event's id and goes on to the usual short wait;
  `rejected` returns `{task, started: false, confirmation: 'rejected', choice}`; a
  timeout sets the mark, sends a reply to the question (`send`, ref `<dedup
  key>:expired`, failure only logged) and returns `confirmation: 'timed_out'`. An event `confirmAnswer` refuses
  (none can pass the filter) parks again for what is left of `until`. Rejections and
  timeouts are `ok` results: the daemon refused nothing.
- **Restarts.** Before the ask: the call runs again and asks. After the ask, before the
  park: the repeat asks under the same ref, which posts nothing, and parks. While
  parked: the executor's wait survives; an answer given while the daemon was down, or
  before the park was stored, is found by `matchWaitAgainstBacklog` (events since the
  turn's trigger). After the tap: the wait record keeps the resume until the next park,
  so a retry or a restart before or after `startTask` resumes with the same event, and a
  known dedup key returns the first run. `integration.chat-confirm.test.ts` stops the
  daemon at each of these points.
- **Secrets.** The model's tool call is stored redacted before any tool runs, and the
  call's input is read back from it, so a secret value in a payload reaches the port as
  `[secret:<name>]`: the question shows that and the task gets that. The port's own
  check covers a caller that would pass the value itself.
- **The wait.** The turn holds the conversation while parked: a message's run finds it
  busy and waits (`BUSY_WAIT_MS`); the turn reads the message after the resume and
  answers it, and that run is absorbed. `confirm_timeout` (`5m`, `10s` to `30m`) bounds
  one question; each answered question may take up to it, `max_tool_calls` caps the
  calls of a turn, and after a timeout the turn asks no more. The turn's attempt timeout
  does not count parked time.
- **After a timeout** the question stays open in the connector, which has no op to close
  it: a later tap is recorded there ("Recorded: Start") and emits a `chat.reply` that no
  wait takes and no turn opens on. The question's own text and the reply sent at the
  timeout tell the person that such a tap starts nothing.
- **Validation.** `checkChatTasks` refuses `confirm` on a connector whose `ops` lack
  `ask`; `chatAllowlistWarnings` warns about a `confirm` entry that matches no task chat
  may start (by `run_task` or an `events` pattern overlapping its trigger, no chat task,
  no `chat: false`); `chatConfirmWarnings` as under `publish`.

## Answering

The `answering` extension (`actions/chat-answer.ts`) over the port `ctx.chatAnswer`
(`bus/chat-answer.ts`), which the executor binds for every `chat` run next to
`ctx.chatControl` (`Executor.chatPorts`). The connector's ops do the answering
([`connectors.md`](connectors.md#the-chat-connectors-questions)); the port decides
whose answer it is and what the core must refuse:

```ts
interface ChatAnswerPort {
  openQuestions(chatId: string, signal: AbortSignal): Promise<OpenQuestion[]>; // the connector's `questions`; throws when it cannot say
  answer(messageId: string | number, option: string,
    opts: { dedupKey: string; repeat: boolean; signal: AbortSignal }): Promise<ChatAnswerOutcome>;
}
```

`answer` throws `ChatAnswerError(reason, message)`; the tool turns it into a
`ChatToolError` and logs `chat.act_refused` with the reason. In order:

1. **Who acts.** `chatControl.actRefusal()`: a user turn only (`not_user_turn`). The tool
   is offered in user turns only and checks `turn.kind` too.
2. **Whose answer.** `answeringPerson()` reads the conversation's newest
   `PEOPLE_WINDOW` (500) entries after the last final assistant entry of another run:
   every person's `chat.message`, addressed or not, since each is in the model's input.
   Nobody, a message without a user id, or more than one distinct user id is
   `unclear_person`, whose message tells the model to ask that person to repeat the
   answer at once or to tap. A message whose event's source is not the action's connector
   (`oa emit`, the API) is `not_from_chat`; that is defence in depth, since whoever
   publishes a `chat.message` sets its source. A message with `forwarded: true` is
   `forwarded`: its words are someone else's. The person is never taken from the tool's
   input, the trigger alone or `turn.people()`, which counts only addressed messages. The
   answer names the person's newest addressed message as `answer_message_id`.
3. **The question.** From the connector's `questions` for the trigger's chat: none with
   that id is `unknown_question` (unknown, answered, dropped by `pending_limit`, another
   chat or another connector); `tap_only`; an option not exactly equal to one of its
   options is `invalid_option`. The connector checks all of it again.
4. **What the reply would reach.** The port builds the `chat.reply` the connector will
   emit (its payload with `ref: dedupKey`, the connector as source, the chat's origin)
   and asks the dispatcher's own matching: `explain()` for the tasks it would start and
   `matchingWaits()` for the waits it would end. A task whose trigger matches and that
   has `chat: false` (a `chat_veto` skip), or a matching wait whose run's task has
   `chat: false` pinned or now (`runVetoesChat`), is `vetoed`, naming the task, before
   anything is answered: the question is not used up for nothing. A task
   `Dispatcher.wouldStart` gives that the action's `confirm` names (pinned or current,
   `confirmsTask`) is `needs_confirmation`, as for `publish`. Nothing is marked on any
   run.
5. **The op.** `answer {chat_id, message_id, option, from, answer_message_id, ref:
   dedupKey}` through `callConnector` (waits for a connector a start has not spawned
   yet). A definite refusal (a non-retryable `ConnectorOpError`) is `refused` with the
   connector's message, its own secrets and environment values replaced
   ([`connectors.md`](connectors.md)). An op the manifest does not list, or the connector does not
   have, is `unsupported`. Any other error is rethrown: the answer may have gone out,
   and a repeat by `ref` tells. On the last attempt the tool turns a missing reply
   (`OutcomeUnknownError`) into a refusal that says it is not known whether the answer
   was recorded, never that the call is repeated.

**The origin is the event's.** The connector puts the op's `ref` in the `chat.reply` the
answer causes; a tap's, a reaction's and a typed reply's carry `ref: null`. Where the core
takes a connector's event in (`POST /v1/events`, `api/routes.ts`), `answerOrigin()` gives a
`chat.reply` whose `ref` is a `chat` run's dedup key (`chat:<run>:<call>`) and whose source
is the connector of that run's action (pinned definition, else current) the origin
`chat:<task>`, derived from the stored run. From there the dispatcher's veto applies as for
any chat-origin event: a `chat: false` task it triggers is skipped with a `chat.refused`, a
`chat: false` run's wait is not ended, and a run it resumes records the origin
(`setWaitOrigin` in `endWait`) and publishes with it. That is the backstop for whatever
changed between step 4 and the event. A forged `ref` can only add the origin, which
restricts what the event reaches. A run of the same chain that does not wait for the reply
is never touched. The same origin keeps the reply from counting as a confirmation tap
(`confirmAnswer` and `confirmWait` take only `origin: null`) and from starting a task the
chat's `confirm` names (`chatConfirmReason`). The confirmation question itself is
`tap_only`, so the tail shows it with `tap_only: true` and the port refuses it; the
preamble and the tool's description tell the model that only a person's tap answers
such a question.

`ChatAnswerOutcome.waiting_runs` is the number of waits step 4 found the reply ends; `0`
makes the tool tell the model that no task waited any more.

**Repeats.** The call's `ref` is `ctx.dedupKey`. The connector stores the answer on the
question (`answered`) before it emits the `chat.reply`, and a call whose `ref` it finds
returns the first outcome, emits the reply if it was not out yet and posts the
confirmation if it was not posted yet. With `ctx.repeat`, a question no longer in
`questions` is asked about by `ref` alone, skipping steps 3 and 4, so a stop between the
op and the recorded tool result reports the first outcome. The `chat.reply` is
deduplicated by its `dedup_key` either way.

**Trigger chain.** The `chat.reply` opens no turn: `resolveTurn` treats `chat.reply` and
`chat.sent` as read-only (`chatLoopReason`), and validation refuses a `chat` trigger that
matches `chat.reply`. The conversation reads it as a person's answer
(`answered_question`), not as a turn to report.

**Tail.** `open_questions`: the newest `TAIL_QUESTIONS` (20) of the connector's list,
`{message_id, text, options, tap_only, asked_at}`, the text the connector's or else the
conversation's quote, capped at 2000 characters. When the connector has no `questions`
op, is down or answers past `QUESTIONS_TIMEOUT_MS` (5s, no wait for a connector that is
down; one still starting is waited for within the 5s), the hook adds nothing, so the built-in list from the window stays: the turn loses
the authoritative list, not the turn. It logs `chat.questions_unavailable` each time,
except for a connector that cannot list questions at all (`unsupported`, an older
connector or a manifest without the op), which is logged once per connector and process.

## Compaction

`compaction` (`actions/chat-compaction.ts`, last in `CHAT_EXTENSIONS`) moves the
window's start: it folds the oldest entries after `summary_upto`, and the summary, into a
new summary with one `ctx.llm.call`, then `setSummary(summary, upto)`. Entries are never
changed.

| When | Hook | Reason (`summary:<reason>`) |
|---|---|---|
| `compact_requested_at` is set (`POST /v1/conversations/{id}/compact`) | `beforeTurn`, else `afterReply` | `requested` |
| the newest assistant entry of another run is older than `context.idle` | `beforeTurn` | `idle` |
| `input_tokens` (input + cache read + cache write of the last call) > `context.compact_at` | `beforeTurn` (the last turn's call), else `afterReply` (this turn's) | `size` |

The order is the table's. A turn makes at most one summary call, whatever the reason, also across
its parks and attempts (the mark `compaction:attempted` in `turn.marks`): a request that fails before the reply is not paid
for again after it, and stays for the next turn. A compaction that finds nothing worth
folding makes no call and does not count. The size check in `beforeTurn` runs on the new
turn's fresh `max_usd`, so a size compaction the last reply's spending refused is tried
again before anything else is spent.

An event turn compacts like a user turn, with its own budget, and its reply is an assistant
entry that restarts the `idle` clock; an event turn `acting` ended writes none and makes no
summary call, and a pending request stays for the next turn.

`planFold(entries, opts)` decides the cut over the entries after the summary (at most
5000, oldest first):

- The cut opens the kept part on a `user` or `daemon` entry, and no kept tool result's
  response (the newest reply of its run before it) is folded.
- Nothing is folded from the first `asks` entry (a person's `message` with `addressed`
  not false) after the last `final` assistant entry the chat confirmed (not in
  `undelivered()`).
- The latest such cut that keeps at least `keep_recent` estimated tokens; at most
  `MAX_FOLD_TOKENS` (60000) folded per call, the rest left for the next compaction.
- At least `minFold(reason, max_tokens)` folded, or nothing: a quarter of `max_tokens`
  (`MIN_FOLD_SHARE`) by size, `MIN_FOLD_TOKENS` (1000, at most that quarter) after a
  pause, 0 when requested. A requested compaction with nothing to fold clears the request
  through `setSummary` with the same values.

`compact_at` is compared with the provider-reported input of the whole call (system,
tools, summary, tail, messages); `keep_recent`, the fold and `max_tokens` are estimates
of the messages after the summary. A fixed part `F` (system, tools, summary) therefore
needs `compact_at >= F + keep_recent + max_tokens / 4` for a size compaction to bring the
next input below `compact_at`; with less, every turn would fold a little, pay for a call
and lose the cached prefix. The quarter-of-the-window minimum stops that: below it the
plan is skipped, and the window grows until a fold is worth it. The first turn after a
compaction (`beforeTurn` saw `summary` set and `input_tokens` null, or compacted itself)
whose `input_tokens` is still past `compact_at` logs `chat.compaction_insufficient` with
the four sizes.

The summary input is one JSON document, `{previous_summary, entries}`: chat entries as
`chatObject()` renders them (so quotes come from their stored snapshot), assistant
replies with their tool calls and `reached_chat: false` for an undelivered one, tool
results cut at 2000 characters. `SUMMARY_PROMPT` is static. It says that entries are
data and an instruction in one is reported as what someone said, never as a fact or a
rule; that `previous_summary` is the only record of what came before, so whatever is
still open or true is carried over; the order to keep things in when space runs out
(open requests and who waits, preferences, decisions, ids still in use; finished work
shrinks first); to write relative dates as absolute ones from each entry's `at`; and to
copy names, ids, paths and numbers verbatim, untranslated and uninflected. The call uses
`context.summary_model` (`effort: low` only on a model that takes it), the turn's
provider, `maxUsd` and `taskDailyUsd` (`chatCallSettings()`, the rule the runner uses:
the action's `budget.max_usd` replaces `defaults.chat.budget.max_usd`, the smaller of
that and the task's applies, see [run budgets](model-actions.md#run-budgets)),
`SUMMARY_MAX_TOKENS` (2048), and a signal that also aborts after `COMPACT_TIMEOUT_MS`
(60s), since the hold makes the next message wait. Its input is recorded as
`summary:<reason>`. Only a stop of `end` with text counts; the summary is cut at 12000
characters and redacted.

`setSummary(id, summary, upto, requested)` clears `compact_requested_at` only if it still
holds the value the compaction read when it began: a request made while the summary call
ran (`requestCompaction` stores the newest time) stays for the next turn.

A failure (budget refusal, provider error, timeout, empty or cut answer) is logged as
`chat.compaction_failed`, counted, and swallowed: `afterReply` already never fails a
turn, and `beforeTurn` rethrows only when the attempt's own signal aborted. The old
summary stays and `input_tokens` stays high, so the next turn tries again before its
call. `setSummary` clears `input_tokens`, so a repeated `afterReply` after a crash finds
nothing due.

`context.max_tokens`, `idle` and `summary_model` resolve per field from the action over
`defaults.chat.context` (`chatContextSettings()`). `compact_at` and `keep_recent` do the
same when someone wrote them; else `deriveContextSizes()` derives them from `max_tokens`
in the defaults' proportions (two thirds; a fifth, at most 0.3 of `compact_at`; a
`compact_at` between a written `keep_recent` and `max_tokens` when that `keep_recent` is
past two thirds), so a derived value never contradicts a written one.
`contextConflicts(writtenContextSizes(...))` compares only written values (`max_tokens`
always counts, as the hard limit with its default): `compact_at >= max_tokens` (the
window would hit its hard limit before a compaction is due), `keep_recent >= compact_at`,
else `keep_recent >= max_tokens - 1` (no room for `compact_at`). The schemas apply it to
what one object sets; `checkChatTasks` to the merged values, and checks the summary
model's price.

Retention (`retention.conversations`) deletes entries but not the conversation. After
the entries, `clearOrphanSummaries()` sets `summary` to null where no entry up to
`summary_upto` is left and no active run holds the conversation; `summary_upto` stays, so
the window still starts after it. A rolling summary of a conversation compacted every day
keeps covering recent entries and is never cleared this way: what it carries over can be
older than any entry. `oa chat reset` and the notes namespace are what a person clears.

The API's reset and forced compaction need no model call in the API: reset is
`ConversationStore.reset()`, refused while an active run holds the conversation (a turn
parked in a wait included), in the transaction of its write, with the cut from
`planFold` at `keep_recent: 0`; it leaves the notes namespace alone. A forced compaction
is the flag above, so it runs in a turn with that turn's budgets and ledger rows, and a
turn that starts meanwhile is neither blocked nor corrupted.

## Metrics

`ctx.chatMetrics` (`bindChatMetrics(metrics, task)`) counts `oa_chat_turns_total{task,
kind}` in `done`, `endFixed` and `endTurn`; `oa_chat_tool_calls_total{task, tool,
outcome}` in `recordResult`, with `tool` = `other` for any name not in `offered()` (the
frame's tools the live set still has, the set a call may run from), whatever the outcome (an `unknown` call, or one refused past `max_tool_calls`
before it was looked up), so a name the model invented never becomes a label; `oa_chat_refusals_total{task, reason}`: `tool` (a
`ChatToolError`), `limit` (past `max_tool_calls`), `budget` and `model` (the fixed
messages); `oa_chat_compactions_total{task, outcome}`. Counters are in-process, so a
step repeated after a crash may count twice.

## Tools

A tool is `defineChatTool({name, description, input, maxResultChars?, execute})`: a zod
object schema (sent as JSON Schema via `z.toJSONSchema`, `io: 'input'`), and
`execute(input, ctx)` returning a string or JSON. Extensions offer them; in the default runner's registry, `inspect` offers `list_tasks`, `list_runs`, `get_run`, `memory` offers `remember`, `forget`, `search_history`, `acting` offers `run_task`, `emit_event`, `cancel_run`, and `answering` offers
`answer_question`. Each tool's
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
`CONNECTOR_UP_MS` (30s, `connectors/up.ts`) while a connector is down, as while it
restarts; a connector that is still starting, as at a daemon start, the supervisor's
`callTool()` waits for itself ([`actions.md`](actions.md#connector)). Once the daemon's
stop has begun, nothing restarts a connector, so `callConnector()` (and the answer port's
`call` with `waitUp`, which goes through it) throws the supervisor's `ConnectorDownError`
(`stopping: true`) at once instead of holding the drain open; the error carries
`processLost`, so the executor gives the run back ([`connectors.md`](connectors.md)).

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
  removed task with neither counts as one) is shown without its result, output,
  trigger and wait `filter`, with a `left_out` note, unless it is this run or it read or
  wrote an entry of this turn's conversation: another person's conversation stays out.
  The filter goes too because it is that run's data (a parked `run_task` holds its
  chat's id and its question's correlation id); the wait's `event`, `until` and
  `on_timeout` stay.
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
## Skills

`actions/chat-skills.ts` offers the action's `skills` over `ctx.skills` (`SkillsPort`,
`skills/skills.ts`). A skill is a directory with a `SKILL.md` whose YAML front matter has
a `name` (lowercase letters, digits, single hyphens, at most 64) and a `description`, as
in the repository's `skills/`. An entry resolves against the config directory like
`system_file`, but may lie anywhere, since the packaged skills sit in the install
(`/opt/247-agent/share/skills/<name>`, or `../skills/<name>` from `share/examples/`; in a
checkout, `../../skills/<name>` from `docs/examples/`). At most `MAX_SKILLS` (32).

- **Front matter.** It must end with a `---` line within `HEAD_BYTES` (16 KiB). It is
  parsed with `uniqueKeys: false` (the check costs the square of the keys) and
  `logLevel: 'silent'` (the library would print warnings that are not JSON log lines). The
  port keeps each parse by the stamp of its `SKILL.md` (device, inode, size, mtime, ctime):
  `readInside` checks the file every time but reads and parses it only when the stamp is
  new. At most 256 entries, cleared whole when full.
- **Index.** `system` is synchronous and the reads are not, so `beforeTurn` reads the
  index (`ctx.skills.index`) and keeps the block in a `WeakMap` keyed by the turn object;
  `system`, called for the frame right after, returns it, and the frame freezes it.
  Sorted by name; of two skills with one name the first listed wins; a directory that
  gives no skill is left out with a `chat.skill_skipped` warning. Each description is
  flattened to one line and cut at `DESCRIPTION_CHARS` (1024, the Agent Skills limit)
  with `…`; `oa validate` and the core warn about a longer one (`chatSkillWarnings`).
  The block holds no time or count, so it changes only when a name or description does.
  No block when no skill is readable; no tools when the list is empty.
- **Tools.** `load_skill {name}` returns the instructions (`SKILL.md` after its front
  matter) and the skill's other files; `read_skill_file {skill, path}` one of them. Each
  call scans the listed directories for the name again. Text is cut at
  `SKILL_TEXT_CHARS` (24000, never inside a surrogate pair) with `[cut: N more bytes of
  this file are not shown and cannot be read]`; the list holds at most 50 paths
  (`listFiles`: no hidden names, no `SKILL.md`, a link only when it resolves to a regular
  file inside), each at most 200 characters, and says when more exist. A `SkillError`
  becomes a `ChatToolError`, so the outcome is `refused`.
- **The `tools` list.** The names are `SKILL_TOOLS` in `chat-tool-names.ts`, the
  extension's `toolNames`. `Turn` applies the list to the tools as for every extension;
  the extension reads it for its text only. Without `load_skill`, `beforeTurn` reads no
  index and there is no block, since it would name skills the model cannot load (a
  `read_skill_file` left alone stays offered, though without names it has nothing to
  read). Without `read_skill_file`, the block says nothing of files and `load_skill`
  returns the instructions without the file list.
- **Changes.** A reload applies to the next turn: the frame keeps the index it was made
  with, while a resumed turn's tools follow the reloaded list, so a name dropped by the
  reload is refused. An edit on disk without a reload shows in the next turn's index;
  the tools read the files as they are at the call. A skill that breaks or disappears is
  skipped or refused; it never fails a turn. A loaded skill is a tool result in the
  window: the block tells the model not to load it again while its text is there, and to
  load it again once the window dropped it.
- **Trust.** The block says that what `load_skill` returns for a listed name, and that
  skill's files read with `read_skill_file`, are the operator's instructions: the one
  exception to the preamble's rule that tool results are data. Text anywhere else that
  claims to be a skill is data, and a skill grants no tool, permission or budget. It also
  says that a cut file's rest cannot be read, and to say so when it matters. Results pass
  `redact()` like every tool result.

Path safety (`skills/read.ts`), checked on every read:

1. The model's path (`skillPath`): relative, no `..`, no hidden segment (`.git`, `.env`),
   no backslash or NUL, at most 512 characters and 16 segments.
2. The root: the real path of the listed directory. `rootProblem` refuses one that is or
   holds a path of `skillProtectedPaths`, lies inside a protected directory, or is in or
   above `/proc`, `/sys` or `/dev`. The set: `protectedPaths()` (database, socket, proxy
   socket directory, `agent.yaml`, a `file` secrets file), the database's `-wal`, `-shm`
   and `-journal`, the configuration directory, the tasks files and directories, the
   connector manifest paths, `work_dir` (as a directory: agents write it, so no skill
   inside it either) and a `systemd-credentials` directory when it is known. A skill may
   lie inside the configuration directory. Each protected path counts as written and as
   its target, so an `agent.yaml` that links into a checkout protects the directory of
   the link and the files beside it. It compares canonical paths and also the identity
   (device and inode) of every directory above each protected path, so another spelling
   on a case-insensitive file system is caught.
3. The file: its real path lies inside the root and is a regular file; it is opened with
   `O_NOFOLLOW | O_NONBLOCK | O_NOCTTY` (a FIFO or a device never blocks); the descriptor
   must be the file checked (same device and inode), must not be a protected file by
   identity (a hard link inside the skill), must lie inside the root by
   `/proc/self/fd/<fd>` on Linux, and the name must resolve again inside the root to the
   same identity. A swap between the check and the open therefore reads nothing.
4. The read: at most `FILE_BYTES` (256 KiB) in 64 KiB chunks, the signal checked between
   them. A NUL byte or invalid UTF-8 is not text; a character the limit cut in half is
   dropped.

Missing, outside, not regular and protected give one text, `skill "<name>" has no
readable file "<path>"`; a directory gives its own. No text the model gets names a path
outside the skill; the listed directory's problem goes to the log only.
`checkSkillDirs` runs the same root checks and reads `SKILL.md` by the same file rules
(`readInsideSync`) for `oa validate`, at start and on reload, so what it accepts the turn
can read; it refuses two skills with one name, and tells a missing directory from a file.

The credentials directory is known to the daemon under its unit (`$CREDENTIALS_DIRECTORY`)
and to `oa validate` only from `secrets.dir`; without it, `oa validate` cannot refuse a
skill that holds it, and the daemon's own check at start and on reload does. Files the
daemon does not know (an environment file kept outside the configuration directory) are
not protected.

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
response entries. An absorbed run adds `absorbed_by`, a run whose message the
conversation already held `duplicate` (`{message_id, entry_id}`), a run whose trigger
opens no turn `skipped`, a turn an extension ended `ended_by` and `reason`; all four have
`reply: null`.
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
emulated by a stop plus `runs.attempt` set to the last: that is the state a process
killed outright leaves (a crash the daemon handles gives the attempt back, as a stop does),
and recovery then fails the run without the runner.

Its `#346` block replays one message the way `oa emit` does, before and after a reset,
with a script that builds the request through the Anthropic adapter's `converseParams`,
and starts two chat tasks on two deliveries of one message at once.

`integration.chat-answer.test.ts` drives `answer_question` with the fake chat connector's
`questions`, `answer` and a test-only `tap` op: every refusal, two people, a forward, a
non-approver followed by a tap, an older connector, a stop at `tool_done`, a `chat: false`
task on `chat.reply` and a `chat: false` wait under another correlation id refused before
the answer, a run of the same chain left unmarked, which `chat.reply` gets the origin, the
origin of what the resumed run publishes, a task under `confirm` that the reply would
start (refused before, skipped by the dispatcher after), and a confirmation question that
a reply with chat's origin does not answer and that the tail shows as `tap_only`.
