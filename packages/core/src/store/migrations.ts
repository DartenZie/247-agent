import type { Database } from 'better-sqlite3';

/**
 * Ordered, append-only. `PRAGMA user_version` records how many have been applied.
 * Never edit an entry that has shipped; add a new one.
 */
export const MIGRATIONS: readonly string[] = [
  `
  CREATE TABLE events (
    seq            INTEGER PRIMARY KEY AUTOINCREMENT,
    id             TEXT    NOT NULL UNIQUE,
    type           TEXT    NOT NULL,
    source         TEXT    NOT NULL,
    ts             TEXT    NOT NULL,
    correlation_id TEXT    NOT NULL,
    parent_id      TEXT,
    dedup_key      TEXT    UNIQUE,
    depth          INTEGER NOT NULL DEFAULT 0,
    payload        TEXT    NOT NULL
  );
  CREATE INDEX events_type_seq ON events(type, seq);
  CREATE INDEX events_correlation ON events(correlation_id, seq);

  CREATE TABLE runs (
    id             TEXT PRIMARY KEY,
    task           TEXT NOT NULL,
    event_id       TEXT NOT NULL REFERENCES events(id),
    correlation_id TEXT NOT NULL,
    status         TEXT NOT NULL CHECK (status IN ('queued','running','waiting','succeeded','failed','cancelled')),
    attempt        INTEGER NOT NULL DEFAULT 0,
    created_at     TEXT NOT NULL,
    started_at     TEXT,
    finished_at    TEXT,
    result         TEXT,
    error          TEXT,
    UNIQUE (task, event_id)
  );
  CREATE INDEX runs_task_status ON runs(task, status);
  CREATE INDEX runs_status_created ON runs(status, created_at);

  CREATE TABLE cursors (
    name TEXT PRIMARY KEY,
    seq  INTEGER NOT NULL
  );
  INSERT INTO cursors (name, seq) VALUES ('dispatch', 0);
  `,
  `
  CREATE TABLE state (
    namespace  TEXT NOT NULL,
    key        TEXT NOT NULL,
    value      TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (namespace, key)
  );

  CREATE TABLE waits (
    run_id     TEXT PRIMARY KEY REFERENCES runs(id),
    task       TEXT NOT NULL,
    type       TEXT NOT NULL,
    filter     TEXT,
    expires_at TEXT,
    on_timeout TEXT NOT NULL CHECK (on_timeout IN ('fail','succeed')),
    resume     TEXT NOT NULL,
    created_at TEXT NOT NULL,
    outcome    TEXT,
    event_id   TEXT
  );
  CREATE INDEX waits_type ON waits(type);
  CREATE INDEX waits_expires ON waits(expires_at);
  `,
  `
  CREATE TABLE ledger (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id      TEXT    NOT NULL REFERENCES runs(id),
    task        TEXT    NOT NULL,
    provider    TEXT    NOT NULL,
    model       TEXT    NOT NULL,
    in_tok      INTEGER NOT NULL,
    out_tok     INTEGER NOT NULL,
    cache_read  INTEGER NOT NULL DEFAULT 0,
    cache_write INTEGER NOT NULL DEFAULT 0,
    usd         REAL    NOT NULL,
    priced_by   TEXT    NOT NULL CHECK (priced_by IN ('table','provider','unpriced')),
    ts          TEXT    NOT NULL
  );
  CREATE INDEX ledger_ts ON ledger(ts);
  CREATE INDEX ledger_run ON ledger(run_id);
  CREATE INDEX ledger_task_ts ON ledger(task, ts);
  `,
  `
  -- Retention: an event goes only when no run or wait points at it; without these each
  -- candidate event would scan the whole runs table.
  CREATE INDEX runs_event ON runs(event_id);
  CREATE INDEX waits_event ON waits(event_id);
  `,
  `
  CREATE TABLE transcripts (
    id     INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT    NOT NULL REFERENCES runs(id),
    ts     TEXT    NOT NULL,
    turn   INTEGER NOT NULL,
    kind   TEXT    NOT NULL,
    text   TEXT,
    data   TEXT
  );
  CREATE INDEX transcripts_run ON transcripts(run_id, id);
  `,
  `
  -- In-flight Message Batches requests of \`llm\` actions with \`batch: true\`; a row is
  -- deleted when the batch's result is ledgered and published.
  CREATE TABLE llm_batches (
    batch_id     TEXT    PRIMARY KEY,
    run_id       TEXT    NOT NULL,
    task         TEXT    NOT NULL,
    attempt      INTEGER NOT NULL,
    provider     TEXT    NOT NULL,
    model        TEXT    NOT NULL,
    structured   INTEGER NOT NULL,
    worst_usd    REAL    NOT NULL,
    submitted_at TEXT    NOT NULL
  );
  CREATE INDEX llm_batches_run ON llm_batches(run_id);
  `,
  `
  -- Ids (a JSON array) of the events that ended the run's earlier waits; the backlog check
  -- at arming skips them, so one event never ends two waits of a run.
  ALTER TABLE waits ADD COLUMN consumed TEXT NOT NULL DEFAULT '[]';
  `,
  `
  -- How far the run's action got (a sequence's next step and earlier results), so a retry
  -- or a recovery does not repeat a finished step; cleared when the run finishes.
  ALTER TABLE runs ADD COLUMN progress TEXT;
  `,
  `
  -- The task definition the run's first attempt started with; later attempts and resumes
  -- run under it, so a reload never changes a run in flight. Cleared when the run finishes.
  ALTER TABLE runs ADD COLUMN config TEXT;
  `,
  `
  -- Tasks paused with \`oa tasks pause\`: the dispatcher starts no new run of a task listed
  -- here. Keyed by name, so a pause outlives a reload and a restart.
  CREATE TABLE task_pauses (
    task      TEXT PRIMARY KEY,
    paused_at TEXT NOT NULL
  );
  `,
  `
  -- The causal chain's root event (its own id for a root; NULL on rows older than this
  -- migration): the dispatcher caps the runs one chain starts, \`each\` fan-out included.
  ALTER TABLE events ADD COLUMN root_id TEXT;
  CREATE INDEX events_root ON events(root_id);
  `,
  `
  -- \`priced_by = 'estimate'\`: the worst case of a call aborted while its request was in
  -- flight (#78). SQLite cannot change a CHECK in place, so the table is rebuilt.
  CREATE TABLE ledger_new (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id      TEXT    NOT NULL REFERENCES runs(id),
    task        TEXT    NOT NULL,
    provider    TEXT    NOT NULL,
    model       TEXT    NOT NULL,
    in_tok      INTEGER NOT NULL,
    out_tok     INTEGER NOT NULL,
    cache_read  INTEGER NOT NULL DEFAULT 0,
    cache_write INTEGER NOT NULL DEFAULT 0,
    usd         REAL    NOT NULL,
    priced_by   TEXT    NOT NULL CHECK (priced_by IN ('table','provider','unpriced','estimate')),
    ts          TEXT    NOT NULL
  );
  INSERT INTO ledger_new SELECT * FROM ledger;
  -- Keep the id counter: \`llm.batch.ended\` payloads name ledger ids, and retention may
  -- have removed the newest rows.
  DELETE FROM sqlite_sequence WHERE name = 'ledger_new';
  INSERT INTO sqlite_sequence (name, seq) SELECT 'ledger_new', seq FROM sqlite_sequence WHERE name = 'ledger';
  DROP TABLE ledger;
  ALTER TABLE ledger_new RENAME TO ledger;
  CREATE INDEX ledger_ts ON ledger(ts);
  CREATE INDEX ledger_run ON ledger(run_id);
  CREATE INDEX ledger_task_ts ON ledger(task, ts);
  `,
  `
  -- One row per attempt of a run (#89): its times, status, error and a capped,
  -- secret-redacted tail of what the action printed. Deleted with the run.
  CREATE TABLE run_attempts (
    run_id      TEXT    NOT NULL REFERENCES runs(id),
    attempt     INTEGER NOT NULL,
    status      TEXT    NOT NULL CHECK (status IN ('running','waiting','succeeded','failed','cancelled','interrupted')),
    started_at  TEXT    NOT NULL,
    finished_at TEXT,
    error       TEXT,
    stdout      TEXT,
    stderr      TEXT,
    PRIMARY KEY (run_id, attempt)
  );
  `,
  `
  -- \`chat:<task>\` when the event's causal chain began in that \`chat\` task, inherited
  -- through parent_id; NULL otherwise, and on every row older than this migration.
  ALTER TABLE events ADD COLUMN origin TEXT;
  -- The origin of the first event with one that ended a wait of the run: what the run
  -- publishes afterwards carries it when its trigger has none. Kept until the run is deleted.
  ALTER TABLE runs ADD COLUMN wait_origin TEXT;
  `,
  `
  -- Conversations of the \`chat\` action (#314): one per connector and chat. \`cursor\` is the
  -- seq of the last chat event read; \`held_by\` the run whose turn holds it. No foreign key
  -- to runs: retention deletes runs, and a hold left by a run that is gone can be taken over.
  CREATE TABLE conversations (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    connector     TEXT    NOT NULL,
    chat_id       TEXT    NOT NULL,
    cursor        INTEGER NOT NULL,
    summary       TEXT,
    summary_upto  INTEGER,
    held_by       TEXT,
    input_tokens  INTEGER,
    last_activity TEXT    NOT NULL,
    created_at    TEXT    NOT NULL,
    UNIQUE (connector, chat_id)
  );
  -- Append-only; retention deletes old ones. run_id and event_id may outlive their rows.
  CREATE TABLE conversation_entries (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id INTEGER NOT NULL REFERENCES conversations(id),
    role            TEXT    NOT NULL,
    kind            TEXT    NOT NULL,
    text            TEXT,
    content         TEXT,
    raw             TEXT,
    message_id      TEXT,
    ref             TEXT,
    event_id        TEXT,
    run_id          TEXT,
    tool_call_id    TEXT,
    ts              TEXT    NOT NULL
  );
  CREATE INDEX conversation_entries_conversation ON conversation_entries(conversation_id, id);
  CREATE INDEX conversation_entries_run ON conversation_entries(conversation_id, run_id);
  CREATE INDEX conversation_entries_ts ON conversation_entries(ts);
  -- Recording is idempotent: on the chat message id, on the ref of what a runner appended
  -- (its chat.sent events, one per part, are that entry), on the event read, on a tool call.
  CREATE UNIQUE INDEX conversation_entries_message
    ON conversation_entries(conversation_id, message_id) WHERE message_id IS NOT NULL;
  CREATE UNIQUE INDEX conversation_entries_ref
    ON conversation_entries(conversation_id, ref) WHERE ref IS NOT NULL AND event_id IS NULL;
  CREATE UNIQUE INDEX conversation_entries_event
    ON conversation_entries(conversation_id, event_id) WHERE event_id IS NOT NULL;
  CREATE UNIQUE INDEX conversation_entries_tool
    ON conversation_entries(conversation_id, tool_call_id, kind) WHERE tool_call_id IS NOT NULL;
  CREATE TRIGGER conversation_entries_append_only BEFORE UPDATE ON conversation_entries
  BEGIN
    SELECT RAISE(ABORT, 'conversation entries are append-only');
  END;
  -- Who answers a person's message that a run read and was then cancelled before it could:
  -- the run of a later message that took the hold. Replaced when that one is cancelled too.
  CREATE TABLE conversation_handovers (
    entry_id INTEGER PRIMARY KEY REFERENCES conversation_entries(id) ON DELETE CASCADE,
    run_id   TEXT    NOT NULL
  );
  -- History search: case and diacritics folded, so "zlutoucky kun" finds "žluťoučký kůň".
  CREATE VIRTUAL TABLE conversation_entries_fts USING fts5(
    text, content = 'conversation_entries', content_rowid = 'id',
    tokenize = 'unicode61 remove_diacritics 2'
  );
  CREATE TRIGGER conversation_entries_fts_insert AFTER INSERT ON conversation_entries
  WHEN new.text IS NOT NULL
  BEGIN
    INSERT INTO conversation_entries_fts (rowid, text) VALUES (new.id, new.text);
  END;
  CREATE TRIGGER conversation_entries_fts_delete AFTER DELETE ON conversation_entries
  WHEN old.text IS NOT NULL
  BEGIN
    INSERT INTO conversation_entries_fts (conversation_entries_fts, rowid, text)
      VALUES ('delete', old.id, old.text);
  END;
  `,
  // What the chat action needs to read a conversation. `addressed` says whether a person's
  // message passed the reading task's trigger (0: context only), judged when it was read,
  // since the event may be gone later. `conversation_message_ids` maps the chat's message
  // ids of what a runner sent (each part) to its entry: the proof it was delivered, and how
  // a reply quoting it resolves. What runners appended before it is taken as delivered.
  `
  ALTER TABLE conversation_entries ADD COLUMN addressed INTEGER;
  CREATE TABLE conversation_message_ids (
    conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    message_id      TEXT    NOT NULL,
    entry_id        INTEGER NOT NULL REFERENCES conversation_entries(id) ON DELETE CASCADE,
    PRIMARY KEY (conversation_id, message_id)
  );
  CREATE INDEX conversation_message_ids_entry ON conversation_message_ids(entry_id);
  INSERT INTO conversation_message_ids (conversation_id, message_id, entry_id)
    SELECT conversation_id, 'legacy:' || id, id FROM conversation_entries
    WHERE role = 'assistant' AND event_id IS NULL AND COALESCE(text, '') <> '';
  `,
  // The newest runs, of every task or of one (with a status or not), read in index order
  // with a LIMIT instead of sorting every run: `oa runs ls` and the chat's `list_runs`.
  // The (task, status) index is widened, since it is a prefix of the new one.
  `
  DROP INDEX runs_task_status;
  CREATE INDEX runs_task_status_created ON runs(task, status, created_at, id);
  CREATE INDEX runs_task_created ON runs(task, created_at, id);
  CREATE INDEX runs_created ON runs(created_at, id);
  `,
  // Compaction and inspection of chat conversations (#316). `compact_requested_at`: the API
  // asked for a compaction, which the conversation's next turn makes. `model_inputs`: what
  // each model call of a run was sent, kept with the run. A row holds only the messages
  // past the first `keep` of row `base` (an earlier call of the same run), and its system
  // and tools only when they differ from the base's, so a turn's history is stored once.
  `
  ALTER TABLE conversations ADD COLUMN compact_requested_at TEXT;
  CREATE TABLE model_inputs (
    id     INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT    NOT NULL REFERENCES runs(id),
    name   TEXT    NOT NULL,
    ts     TEXT    NOT NULL,
    base   INTEGER,
    keep   INTEGER NOT NULL DEFAULT 0,
    input  TEXT    NOT NULL,
    UNIQUE (run_id, name)
  );
  `,
];

/**
 * Applies the pending migrations in one transaction, so a failure leaves the file at the
 * version the copy taken before it holds (`db.ts`). A database a newer build has migrated
 * is refused before anything is written: this build cannot know what those migrations
 * changed.
 */
export function migrate(db: Database): void {
  const current = db.pragma('user_version', { simple: true }) as number;
  if (current > MIGRATIONS.length) {
    throw new Error(
      `database schema version ${String(current)} is newer than this build's ` +
        `${String(MIGRATIONS.length)}: run the release that migrated it, or restore the ` +
        `${db.name}.schema-<n>.bak copy taken before it`,
    );
  }
  db.transaction(() => {
    for (const sql of MIGRATIONS.slice(current)) {
      db.exec(sql);
    }
    db.pragma(`user_version = ${String(MIGRATIONS.length)}`);
  })();
}
