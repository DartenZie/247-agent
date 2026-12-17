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
| `actions/chat-config.ts` | `defaults.chat` (`ChatDefaults`) and the action's `budget`, `context` and `messages` shapes |
| `actions/chat-window.ts` | what the model reads: the preamble, entries as JSON objects with a daemon-set `from`, quotes, the window bound, the volatile tail, cache marks |
| `actions/chat-tools.ts` | the tool types: `defineChatTool`, `ChatToolContext`, `runToolCall`, outcome kinds, result caps, `callConnector` |
| `actions/chat-skills.ts` | the `skills` extension: the index block, `load_skill`, `read_skill_file` ([Skills](#skills)) |
| `skills/skills.ts`, `skills/read.ts` | the `ctx.skills` port: `SKILL.md` parsing, `checkSkillDirs`, `skillProtectedPaths`, files read on real paths and by identity |

`isChatTask()` (`bus/origin.ts`) is the one test for "this task is a chat task": the
origin of its emits, its default timeout, the redaction set and the config checks use it.

## A turn

`resolveTurn(ctx, action)` decides what the run's trigger starts, in one place so event
turns (#319) extend it:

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

Validation (`checkChatTask`) lets only `chat.message`, spelled exactly, start a chat task
until event turns exist, so `invalid` is a misuse, not a configuration that validated.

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
  readonly kind: 'user';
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
| `tools` | when the turn object is built: every attempt and every resume | what the runner can execute. The definitions the model is shown are those of the first call, frozen in the frame; a call to a tool no longer offered gets an `unknown` result |
| `system` | once, when the frame is made | each string one system block, after the author's prompt and before the summary, in registration order; not cached as part of the static prefix |
| `tail` | once, when the frame is made; may be async | fields merged into the tail; a field replaces a built-in one of the same name (`from` excepted), later extensions win |
| `beforeTurn` | under the hold, after the first `catchUp`, before the frame; again only after a crash before the frame was saved | `{end}` ends the turn: no model call, no reply, the hold released, the run succeeds with `{reply: null, ended_by, reason}`. A throw fails the attempt like any error |
| `afterReply` | after the final reply or the refusal message is sent, before the release | may run again after a crash between it and the release, so it must be safe to repeat; a throw is logged (`chat.after_reply_failed`) and never fails the turn. Not called for a budget or failure message, or a turn `beforeTurn` ended |

`turn.people()` lists the people whose messages the turn answers: every person's message
addressed to the assistant (`addressed` not 0) after the last final assistant entry of
another run, one per user id, with their newest message. It reads the store each time, so
it sees messages read mid-turn. `turn.trigger` is only the run's own trigger, the first of
those messages.

## Tools

A tool is `defineChatTool({name, description, input, maxResultChars?, execute})`: a zod
object schema (sent as JSON Schema via `z.toJSONSchema`, `io: 'input'`), and
`execute(input, ctx)` returning a string or JSON. Extensions offer them.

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
