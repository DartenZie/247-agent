# The store

The SQLite database: how it is opened, every table, who writes what, and the retention
pass that keeps it bounded. Open this when touching `packages/core/src/store/`, a
migration, or retention.

## Opening

`store/db.ts` opens the file with `better-sqlite3` and sets `journal_mode = WAL`,
`synchronous = NORMAL`, `foreign_keys = ON`, `busy_timeout = 5000`. Migrations
(`store/migrations.ts`) run in order, all pending ones in one transaction, and set
`PRAGMA user_version` to the number applied; seventeen ship, so a current database reads
`user_version = 17`. A failed migration leaves the file at the version it had. A
`user_version` above the number this build ships means a newer release migrated the file:
`migrate` throws before it runs a migration, `openDatabase` closes the handle, and the
daemon exits 1 with both numbers in the message. `store.transaction(fn)` is
`BEGIN IMMEDIATE`, which takes the write lock up front so a batch never deadlocks against
a reader that wants to write.

Before it runs pending migrations on a file that already has a schema, `openDatabase`
writes a consistent copy with `VACUUM INTO` to `<path>.schema-<n>.bak`, `n` being the old
`user_version`, and fsyncs it and its directory. That copy is what a failed migration or a
rollback restores. A new or current file gets none. The copy is 0640 like the database.
Once it is on disk, older copies go, because they predate data the daemon has since
recorded; only names matching `<path>.schema-<digits>.bak` are removed. Because the
migrations share one transaction, a failure and the restart after it copy the same version
again and never remove the copy the release before needs. Retention never touches the
copy, so it keeps payloads and transcripts past `retention` until the next upgrade that
migrates. A file that cannot be copied, for example on a full disk, is not migrated: the
open throws and the daemon exits 1. The copy needs as much free disk as the database,
once per upgrade that adds a migration.

`store.backup(dest)` (`backupDatabase` in `db.ts`, behind `POST /v1/backup` and `oa
backup`) uses SQLite's online backup API, not `VACUUM INTO`: better-sqlite3 copies the
pages in steps and yields to the event loop between them, so a large database does not
stall dispatch, and writes the daemon makes during the copy are carried into it. `dest`
must not exist; it is created 0600 and fsynced. The route writes it next to the database,
the one directory the unit lets the daemon write, as `.backup-<random>.db`. The server
streams it as the body and deletes it when the response ends or the client goes away. The
client writes to a hidden `.partial` file beside the target and links or renames it into
place only when the byte count matches `content-length`.

The file holds every payload, result and transcript, so `openDatabase` creates it 0640
whatever the umask. It also clears the other-user bits of an existing file, `-wal` or
`-shm` that the daemon owns (`private-fs.ts`). SQLite gives the `-wal` and `-shm` it
creates the main file's mode. `work_dir`, each run's workspace and each agent home are
0750 the same way. The unit adds `StateDirectoryMode=0750` and sets no `UMask=`, so
files a `shell` task writes elsewhere, such as a deployed site, keep the usual modes.

`better-sqlite3` is synchronous: every store call is a short transaction on the main
thread, there is no await between a read and the write that depends on it, and that is
what removes a class of races ([`decisions.md`](decisions.md)).

## Tables

**`events`**: `seq INTEGER PRIMARY KEY AUTOINCREMENT`, `id TEXT UNIQUE`, `type`,
`source`, `ts`, `correlation_id`, `parent_id`, `dedup_key TEXT UNIQUE`, `depth INTEGER
DEFAULT 0`, `payload TEXT` (JSON), `root_id` (the chain's root event, its own id for a
root, `NULL` on rows from before migration 11; internal, not in `EventRecord`), `origin`
(`chat:<task>` when the chain began in that `chat` task, inherited through `parent_id`;
`NULL` otherwise and on rows from before migration 14, which no chat chain could have
written; [`architecture.md`](architecture.md#chat-origin-and-the-veto)). Indexes
`events_type_seq(type, seq)`, `events_correlation(correlation_id, seq)`,
`events_root(root_id)` for the dispatcher's chain cap. Written by `bus/publish.ts` only
(`INSERT … ON CONFLICT(dedup_key) DO NOTHING`). `seq` is the dispatch order and the
only reliable ordering; a SQL function `type_matches(pattern, type)` serves pattern
queries.

**`runs`**: `id TEXT PRIMARY KEY`, `task`, `event_id REFERENCES events(id)`,
`correlation_id`, `status` with a CHECK on the six statuses, `attempt INTEGER DEFAULT
0`, `created_at`, `started_at`, `finished_at`, `result TEXT` (JSON), `error TEXT`,
`progress TEXT` (the runner's private JSON, cleared when the run finishes), `config
TEXT` (the task definition the run's first attempt started with, as JSON; cleared when
the run finishes), `wait_origin TEXT` (the origin of the first event with one that ended
a wait of the run, written by the dispatcher's `endWait`, migration 14;
[`architecture.md`](architecture.md#chat-origin-and-the-veto)),
`UNIQUE (task, event_id)`. Indexes `runs_task_status_created(task, status, created_at,
id)`, `runs_task_created(task, created_at, id)`, `runs_created(created_at, id)` (migration
17, which dropped `runs_task_status(task, status)`, a prefix of the first),
`runs_status_created(status, created_at)`, `runs_event(event_id)`. `runs.recent({tasks?,
statuses?, limit})` reads the newest runs with one query per (task, status) pair, each in
index order with a `LIMIT`, and merges them: its cost does not grow with the table (a
chat's `list_runs`). Inserted by the
dispatcher as `queued`; status, attempt, timings, result, error, progress and config written by
the executor. `RunRecord` leaves `progress`, `config` and `wait_origin` out; the executor
reads them with `runs.progress(id)`, `runs.config(id)` and `runs.waitOrigin(id)`, hands the progress to the next attempt
and runs every attempt under the config.

**`cursors`**: `name TEXT PRIMARY KEY`, `seq INTEGER`; seeded with `('dispatch', 0)`.
The dispatcher's position. `GET /v1/health` also writes `('health', <epoch ms>)` on every call to prove the database still takes a commit. The scheduler keeps `('cron:<task>', <epoch ms>)`: the instant up to which the task's ticks are accounted for, which it compares with the clock at startup to find ticks missed while the daemon was down. Each scheduler start deletes the `cron:` rows of tasks the config no longer has, so a task added back later starts afresh. If publishing `cron.missed` fails, the cursor stays where it was and the next start reports the miss again.

**`state`**: `namespace`, `key`, `value TEXT` (JSON), `updated_at`, `PRIMARY KEY
(namespace, key)`. Written by the executor (`state_updates`, after a successful run),
by connectors and the API (`PUT /v1/state/<ns>/<key>`), and by pollers (`<name>/seen`). A `chat`
run writes its conversation's notes in `chat_notes_<conversation id>` through `ctx.notes`
([`chat-action.md`](chat-action.md#notes-and-history-search)).

**`waits`**: `run_id TEXT PRIMARY KEY REFERENCES runs(id)`, `task`, `type` (a pattern),
`filter` (rendered JMESPath or null), `expires_at`, `on_timeout` (`fail`|`succeed`),
`resume TEXT` (the runner's private JSON), `created_at`, `outcome` (`matched`|`timeout`|
null), `event_id`, `consumed` (JSON ids of the events that ended the run's earlier
waits). Indexes `waits_type`, `waits_expires`, `waits_event`. One row per run;
a second insert replaces the first; written by the executor's `suspend`, resolved by the
dispatcher, deleted when the run finishes.

**`task_pauses`**: `task TEXT PRIMARY KEY`, `paused_at`. Written by `bus/pause.ts`
(`oa tasks pause` inserts with `INSERT OR IGNORE`, so a second pause keeps the first
time; `oa tasks resume` deletes). Read by the dispatcher once per batch and by
`runTaskManually`. Keyed by name with no foreign key: a pause outlives a reload that
drops the task, and applies again if the task comes back. Retention never touches it.

**`ledger`**: `id INTEGER PRIMARY KEY AUTOINCREMENT`, `run_id REFERENCES runs(id)`,
`task`, `provider`, `model`, `in_tok`, `out_tok`, `cache_read DEFAULT 0`, `cache_write
DEFAULT 0`, `usd REAL`, `priced_by` with a CHECK on `table`|`provider`|`unpriced`|`estimate`,
`ts`. Indexes `ledger_ts`, `ledger_run`, `ledger_task_ts`. Written only by
`llm/service.ts` (`settle`), one row per model call, decision or agent turn. `GET
/v1/cost` and the daily cap are sums over it.

**`transcripts`**: `id INTEGER PRIMARY KEY AUTOINCREMENT`, `run_id REFERENCES runs(id)`,
`ts`, `turn`, `kind` (`prompt`, `text`, `thought`, `tool_call`, `tool_call_update`,
`permission`, `usage`, `stop`, `cancel`, `result`), `text`, `data TEXT` (JSON). Index
`transcripts_run(run_id, id)`. Written by `actions/agent-transcript.ts` through
`ctx.transcripts`, with secrets redacted before the row exists.

**`run_attempts`**: `run_id REFERENCES runs(id)`, `attempt INTEGER`, `status` with a CHECK on
`running`|`waiting`|`succeeded`|`failed`|`cancelled`|`interrupted`, `started_at`,
`finished_at`, `error`, `stdout`, `stderr`, `PRIMARY KEY (run_id, attempt)`. Written by the
executor only (`store/attempts.ts`): a row when the attempt starts, its output tail when
the runner returns, its end when a retry follows, the run finishes or a stop gives the
attempt back (`interrupted`; the next start replaces the row, so an attempt that a stop
cut short after a wait loses its start and the output from before the wait). An attempt
parked in a `wait` stays `waiting` with no `finished_at` and goes on, same row and
start, when the run resumes. Recovery closes the open attempt of a run found `running`:
`interrupted` when the run has attempts left and is retried, `failed` with the
interrupted error when recovery fails the run. `stdout` and `stderr` are the last 4096
UTF-16 code units each stream printed (`executor/output-tail.ts`; a cut tail starts with
`…`; `NULL` when silent). Every resolved secret value of the run of 4 characters or more
is replaced by `[secret:<name>]` before the row is written (`secrets/redact.ts`, the
same rule as transcripts), in the output and in `error`; the executor also redacts the
run's `runs.error`, which can quote a shell step's stderr. A run keeps at most
`retry.attempts` (100) rows, so about 200 attempt-streams of 4096 code units each.

**`llm_batches`**: `batch_id TEXT PRIMARY KEY`, `run_id`, `task`, `attempt`, `provider`,
`model`, `structured INTEGER`, `worst_usd REAL`, `submitted_at`. Index
`llm_batches_run(run_id)`. No foreign key to `runs` on purpose: a run with a batch in
flight is kept by retention instead, and a batch whose run is gone is still settled
(`llm.batch_orphaned`) so the provider's bill is accounted for.

**`conversations`**: `id INTEGER PRIMARY KEY AUTOINCREMENT`, `connector`, `chat_id`,
`cursor` (the `seq` of the last chat event the conversation read), `summary`,
`summary_upto` (the id of the last entry the summary covers), `held_by` (the run whose turn
holds it, or null), `input_tokens` (what the provider reported for the last model call;
null after a summary or a reset), `compact_requested_at` (the API asked for a compaction
the next turn makes, migration 18), `last_activity`, `created_at`, `UNIQUE (connector,
chat_id)`. One per chat of a `chat`
action's connector. No foreign key to `runs`: retention deletes runs, and a hold whose run
is gone is simply free.

**`model_inputs`** (migration 18): `id INTEGER PRIMARY KEY AUTOINCREMENT`, `run_id
REFERENCES runs(id)`, `name` (`reply:<n>`, `summary:<reason>`), `ts`, `base`, `keep`,
`input TEXT` (JSON), `UNIQUE (run_id, name)`. See [Model inputs](#model-inputs).

**`conversation_entries`**: `id INTEGER PRIMARY KEY AUTOINCREMENT`, `conversation_id
REFERENCES conversations(id)`, `role` (`user`, `assistant`, `tool`, `daemon`), `kind`,
`text`, `content` (JSON), `raw` (the provider's content, JSON), `message_id` (text, so a
Telegram number and a Matrix id both fit), `ref`, `event_id`, `run_id`, `tool_call_id`,
`addressed` (for a person's message: 1 when the reading run's task trigger takes it, 0
when its `filter` leaves it out, null when nobody judged it), `ts`. Indexes `conversation_entries_conversation(conversation_id, id)`,
`conversation_entries_run(conversation_id, run_id)`, `conversation_entries_ts(ts)`, and four partial unique indexes that make recording
idempotent: `(conversation_id, message_id)`, `(conversation_id, ref)` where `event_id IS
NULL` (what a runner appended), `(conversation_id, event_id)`, `(conversation_id,
tool_call_id, kind)`. A `BEFORE UPDATE` trigger refuses every update: entries are
append-only, and compaction writes a summary on the conversation instead. `run_id` and
`event_id` carry no foreign key, so an entry outlives the run and the event it names.
Written only through `ctx.conversations` (`store/conversations.ts`, below).

**`conversation_handovers`**: `entry_id INTEGER PRIMARY KEY REFERENCES
conversation_entries(id) ON DELETE CASCADE`, `run_id`. The run that answers a person's
message instead of the run that read it, because that one was cancelled or failed without
an answer. Written by `acquire`; a row is replaced when its run ends that way too, and
goes with its entry.

**`conversation_message_ids`**: `(conversation_id, message_id)` primary key, `entry_id
REFERENCES conversation_entries(id) ON DELETE CASCADE`, index
`conversation_message_ids_entry`. The chat's message id of each part of what a runner sent,
mapped to the runner's entry: the proof that the entry was delivered, and how `quote()`
resolves a person's `reply_to` to an assistant message. `delivered()` writes the ids `send`
returned; `catchUp` writes one per `chat.sent` whose `ref` names a runner entry, which
heals a crash between the send and that write. The migration maps every assistant text
written before it to `legacy:<id>`, as delivered.

**`conversation_entries_fts`**: an FTS5 table over `conversation_entries.text` (external
content, `content_rowid = 'id'`), tokenizer `unicode61 remove_diacritics 2`, kept by an
insert and a delete trigger on the entries. Case and diacritics fold, so `zlutoucky kun`
finds "žluťoučký kůň". `ftsQuery()` turns what a person typed into quoted prefix terms
joined by AND, so no input is read as query syntax. `search(id, query, {limit,
messages_only, before_run})` filters in SQL before the `LIMIT`: `messages_only` keeps what
was said in the chat (a person's message, a reply or notice, a daemon message), and
`before_run` keeps the entries older than the first one that run read, wrote or was
handed over. The `MATCH` runs over every conversation's index and is then narrowed to one
conversation; that cost is accepted.

## Conversations

`store/conversations.ts` holds the SQL; `bindConversations()` makes the port the
executor hands each run as `ctx.conversations`, bound to that run's id, task and trigger.
Each call is one `BEGIN IMMEDIATE` transaction, and better-sqlite3 runs it without a yield,
so a check and the write that depends on it cannot be split by another turn.

- `acquire(key)` finds or creates the conversation and takes its hold. It answers:
  - `read` with the run that answers the caller's trigger: an entry for the trigger exists,
    and the run it was handed over to (`conversation_handovers`), or else the run that read
    it, is another run that answers it: active, succeeded, gone, or failed after it
    delivered an answer: an assistant entry with `content.final: true` (a final reply or a
    fixed message, such as the failure message) with a message id in
    `conversation_message_ids`. A run that was cancelled, or failed without a delivered
    answer (the chat was down, a crash on its last attempt that recovery failed as
    `interrupted`, a failure the executor recorded without the runner), answers nothing. The caller was absorbed and ends.
  - `duplicate` with the stored entry: the trigger is a `chat.message` of the conversation
    whose `message_id` an entry from another event holds, and the run that read or took
    over that entry is not the caller. Looked up over every entry, so a summary or a reset
    does not make the message new. The unique `(conversation_id, message_id)` index would
    never record the trigger, so the caller has nothing to answer; nothing is held, and a
    holder asking is released ([`chat-action.md`](chat-action.md#a-message-that-arrives-twice)).
  - `busy` with the holder's run id and task: another run that is `queued`, `running` or
    `waiting` holds it.
  - `held` otherwise. `taken_from` names a previous holder that is no longer active or no
    longer exists. `turn_started` says the caller read or wrote an entry, or took messages
    over, before this call: an earlier attempt started its turn, and it resumes from
    `entries(id, { run_id })` without repeating an effect it recorded. `entries(id, {
    after, last })` gives the newest `last` entries past `after`, oldest first: how the
    `chat` runner finds the end of a long conversation for its window.

  A new conversation starts just before the earliest of its chat events that started an
  active run of the caller's task, or before the trigger, not at the start of the event
  history. So a run adopted before the run of an earlier message loses nothing. When the
  caller holds and the cursor already passed its trigger unread, the trigger is recorded
  then: a holder's own message is never skipped, though it may then follow later entries.
  A caller whose trigger is a `chat.message` also takes over every person's message whose
  answering run was cancelled or failed without an answer (a `conversation_handovers` row
  each): they are in its
  window, so its turn answers them, and their own runs then get `read` with the caller.
  Two runs parked behind a holder that read both messages and was cancelled therefore make
  one turn. An event turn takes nothing over, since it may not act on a person's message.
  Because a turn may start with its trigger already in the window, a runner builds the
  turn from `entries` (after the summary), never from what `catchUp` returned.
- `catchUp(id, { stopBeforeMessage, addressed })` (holder only) reads `chat.message`,
  `chat.reply` and `chat.sent` events past the cursor whose `payload.chat_id` is the
  chat's, from the conversation's connector or from a source that is no configured
  connector (the API, `oa emit`, a task), in `seq` order, records each and moves the
  cursor. A `chat.message` is a person's (role `user`) only from the connector, `manual`
  or `api` (`PERSON_SOURCES`, `isPersonSource()`); from any other source, such as
  `task:<name>`, it is recorded as role `daemon`, kind `message`, with `content.sender` set
  to the source, so no workflow passes itself off as a person. `addressed(event)` judges
  each person's message read and is stored in `addressed`. A person's message with
  `reply_to` gets `content.quoted`, a snapshot of the quoted entry (`role`, `name` or
  `sender`, its first `QUOTE_CHARS` (200) characters) or null when the conversation does
  not hold it: fixed when read, so neither a later `chat.sent` nor retention changes what a
  turn shows. With `stopBeforeMessage` it
  stops before the first unread `chat.message`, which belongs to that message's own run: an
  event turn reads this way, since it may not act on a person's message. A `chat.sent`
  whose `ref` matches an entry a runner appended adds nothing; if its parts were read before
  the runner appended the entry, `entries` and `search` leave them out. `chat.reply` keys on
  the answer's own message id, since its `message_id` is the question's. The read scans the
  chat events past the cursor of every chat: about 130 ms behind 300,000 events of other
  chats, inside the write lock.
- `append(id, entry)` (holder only) returns `{ entry, created }`: an entry under a used key
  comes back with `created: false`, and a different role, kind or text under that key throws.
- `release(id)` lets go; it does nothing when the run does not hold it.
- `quote(id, messageId)` finds the entry of a chat message id: a runner's entry through
  `conversation_message_ids`, else the entry with that `message_id` (a part read before
  the runner appended its entry resolves to that entry).
- `delivered(id, entryId, messageIds)` records the ids a `send` returned for an entry.
- `undelivered(id, from, upto, runId)` lists the assistant texts in `from..upto` of runs
  other than `runId` that have no message id: what the chat never confirmed.
- `setSummary(id, summary, upto, requested)` (holder only) writes the summary and the last
  entry it covers, clears `input_tokens` (it measured the window before), and clears
  `compact_requested_at` only when it still equals `requested`, the value the compaction
  read when it began. `entries(id, { after, upto })` bounds a read on both sides.
- The API's two writes are on the store, not the port. `reset(id, upto)` clears the
  summary, `input_tokens` and the request and moves `summary_upto`; it throws
  `ConversationBusyError` while a `queued`, `running` or `waiting` run holds the
  conversation, checked in the transaction of the write, so it never lands inside a
  turn. `requestCompaction(id, now)` sets `compact_requested_at` to `now`, the newest
  request, so a compaction that began before it does not clear it; it needs no guard, as
  the turn that reads it makes the compaction under its hold.
- `clearOrphanSummaries()` (retention step 3) sets `summary` to null where every entry up
  to `summary_upto` is deleted, unless an active run holds the conversation.
- `keyFor(eventId, connector)` resolves an event to the conversation whose chat event is the
  root of its chain (`events.root_id`), for an event turn.

The `chat` runner's protocol keeps every message answered without a turn lock. A run
told `busy` does not end: it parks through `ctx.suspend` on `task.<holder_task>.*` with
`payload.run_id == '<holder>'`, which the executor publishes however the holder ends
(succeeded, failed, cancelled, failed by recovery), and acquires again when it resumes. The
wait's backlog check covers a holder that ended between the answer and the park. A holder
reads every message that arrived before it calls `catchUp`; the run of such a message
then gets `read` and ends, unless the holder is cancelled or fails without an answer:
then the first such run to resume takes the hold and the others' messages over, and
answers them. A run of such a message that already ended with `read` before the holder
failed is not woken: its message is answered by the next turn in the chat, whose holder
takes it over. A message that arrives after the holder's last `catchUp` stays
unread until its own run takes the hold.

## Model inputs

`store/model-inputs.ts`. A `chat` run records each model call's input through
`ctx.modelInputs` (`bindModelInputs()`, given to `chat` runs only) just before the call;
`GET /v1/runs/{id}/inputs` and `oa chat input` read them back whole (`forRun()`).

The calls of one turn repeat its history, so a `converse` row stores only the delta on
`base`, the newest earlier `converse` row of the same run (never another run's, so a
run's rows can go on their own): its first `keep` messages are
the base's, `messages` holds the rest, and `system` or `tools` is null when equal to the
base's. The prefix is compared message by message, so the rebuild is exact whatever
changed (a moved cache mark makes one message differ, not the window). A `call` row (a
summary) is stored whole and is never a base. Recording a name again replaces the row in
place, and `discard(name)` deletes it (a call a budget refused before it was sent); a row
that used it as base is first rewritten whole. Dependents are looked up by `run_id` and
`base`, on the `(run_id, name)` index. `forRun(run, name?)` rebuilds one call or all.

The port redacts every string with the chat redaction pairs plus the run's secrets before
writing, and logs (`chat.input_not_recorded`) instead of throwing. Rows hold their own
text, not entry ids. They go with their run in retention step 1, and, being the
conversation's text, in step 3 with `retention.conversations` for every finished run
(`deleteForRunsFinishedBefore`, whole runs at a time): whichever is shorter.

Size: a turn's first call is stored whole, about 5 bytes per token of window, so about
150 KB on a full 30000-token window; each further call of the turn adds only its new
messages (its tool calls and results, about 10 KB in a typical turn), and a summary call
its folded entries (at most `MAX_FOLD_TOKENS`, about 250 KB). A hundred turns a day on a
full window is about 15 to 25 MB a day, for as long as the shorter retention keeps it.

## Ids

`ids.ts`: `<prefix>_` plus 26 Crockford base32 characters, 10 from a 48-bit millisecond
timestamp and 16 random. Prefixes `evt`, `run`, `cor`. Ordering holds only to the
millisecond; `seq` orders events, `id` orders ledger and transcript rows.

## Retention

Policy from `retention:` in `agent.yaml` (`config/retention.ts`): `events` 90d, `runs`
90d, `ledger` = `runs`, `workspaces` 7d, `conversations` never, `interval` 1h; `never` keeps a kind forever;
`runs` and `ledger` are at least 1d because the daily cap sums today's ledger rows, and
`ledger` cannot outlive `runs` because a run's rows go with the run.

`retention.ts` runs a pass once at start and every `interval`, never overlapping. Each
step deletes in batches of 500 rows, one `BEGIN IMMEDIATE` transaction per batch with a
`setImmediate` yield between them (`store/retention.ts`), so a large purge never holds
the write lock for long. The order and the conditions:

1. **Runs** older than `runs` (`finished_at < cutoff`), in a terminal status, with no
   `llm_batches` row: for each batch, their `ledger` rows, their `transcripts`, their
   `run_attempts`, their `model_inputs`, their `waits` row, then the runs. Active runs are never selected.
2. **Ledger** rows older than `ledger` whose run is not `queued`, `running` or
   `waiting`.
3. **Conversation entries** older than `conversations` (default `never`, `ts < cutoff`),
   with their search index rows (the delete trigger), except those of a conversation
   whose `held_by` run is `queued`, `running` or `waiting`. The conversation row and its
   cursor stay; its summary stays until every entry it covers is gone
   (`clearOrphanSummaries()`). On the same cutoff go the model inputs of every run
   finished before it. The same text also lives in `events` (`chat.message`,
   `chat.sent`), which `events` governs.
4. **Events** already dispatched (`seq <=` the cursor), older than `events`, referenced
   by no `runs.event_id` and no `waits.event_id`. A kept run therefore keeps its
   trigger event whatever `events` says, and `dedup_key` uniqueness spans only the
   events still kept.
5. **Workspaces**: every `<work_dir>/run_*` directory whose run is unknown and whose
   mtime is past the cutoff, or whose run is terminal and finished past the cutoff
   (`actions/agent-workspace.ts`): a git worktree is removed with `worktree remove
   --force`, the directory deleted, `worktree prune` run and the `agent/<run_id>`
   branch deleted; git failures are ignored. Directories of active runs, and the
   program homes under `<work_dir>/home/`, are left alone. So is a git worktree whose
   `agent/<run_id>` branch holds a commit that no other branch, remote-tracking branch
   or tag holds (`unpushedCommits`, `rev-list --count`): a later run may still push it
   (`push_event_list` in the reference workflow). A `rev-list` that fails for any reason
   but a missing branch keeps the directory too (`reason: unknown`): the sweep fails
   closed. Each pass logs a kept worktree as `retention.workspace_kept` (warn) and sets
   `oa_retention_workspaces_kept` to how many it kept, until the commit is pushed or the
   branch reset. It also publishes the event `retention.workspace_kept` (`source: core`)
   with `dedup_key: retention.workspace_kept:<run_id>`, so a `notify` task hears of a
   worktree once, not every `retention.interval`; the key is free again only after
   retention deletes that event. A publish that throws logs `retention.publish_failed`
   and the sweep goes on.

Counts go to `retention.purged` (info when anything was deleted) and to
`oa_retention_deleted_total{kind}`; a throwing pass logs `retention.failed` and leaves
the rest for the next one.

## Rules a change must keep

- A schema change is a new migration appended to `migrations.ts`; existing ones are
  never edited. `user_version` moves with it. It comes with an entry in `SEEDS` in
  `store/migrations.test.ts`: rows for what it adds, written right after it runs. The
  tests build a database with rows at every earlier version, upgrade it, and fail when a
  row changes, an index is missing, or the schema differs from a new database's. A column
  added to an existing table goes in `ADDED_COLUMNS` with the value older rows read, and a
  new index goes in `INDEXES`.
- A new table that references runs either carries a foreign key to `runs(id)` and is
  deleted in step 1 before the runs, or is kept alive like `llm_batches` and documented
  here, or, like `conversations` and `conversation_entries`, reads a missing run as
  finished and is documented here.
- The retention order stays dependency-first: children before parents, events last,
  and nothing that an active run or a pending wait references.
- Rows the daily cap needs (today's ledger) are never deletable: the 1d floor on `runs`
  and `ledger` is the guard.
- Every write that must be atomic with another goes through `store.transaction`; the
  executor's terminal transaction (status, `state_updates`, lifecycle event, emitted
  events, `waits` delete) is the model.
- Secrets never reach a row: values are resolved per run and redacted from transcripts and
  from the output tails in `run_attempts`;
  `state`, `events` and `runs.result` hold only what tasks and connectors put there.
