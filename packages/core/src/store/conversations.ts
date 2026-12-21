import type { Database, Statement } from 'better-sqlite3';

import { ACTIVE_STATUSES, type EventRecord, type JsonValue, type RunRecord } from './types.js';

/**
 * Conversations of the `chat` action (docs/internal/store.md): one per connector and chat,
 * with the position up to which its chat events were read, a rolling summary and the run
 * that holds it; their entries are append-only and searchable. Runners reach this only
 * through `ConversationsPort` (`ctx.conversations`).
 */

/** The event types a conversation reads, in dispatch order, after its cursor. */
export const CONVERSATION_EVENT_TYPES = ['chat.message', 'chat.reply', 'chat.sent'] as const;

/**
 * Who an entry is from: a person in the chat (`chat.message`, `chat.reply`), the
 * conversation's model, a tool result, or the daemon itself (what other tasks posted to
 * the chat, a note the runner adds).
 */
export type ConversationRole = 'user' | 'assistant' | 'tool' | 'daemon';

/** A conversation is the action's connector plus the chat's id. */
export interface ConversationKey {
  connector: string;
  chat_id: string;
}

export interface ConversationRecord {
  id: number;
  connector: string;
  chat_id: string;
  /** The `seq` of the last event the conversation has read. */
  cursor: number;
  summary: string | null;
  /** The id of the last entry the summary covers; null before the first compaction. */
  summary_upto: number | null;
  /** The run that holds the conversation; null when free. */
  held_by: string | null;
  /**
   * The input size the provider reported for the conversation's last model call; null
   * after a compaction or a reset, until the next call reports one.
   */
  input_tokens: number | null;
  /** When the API asked for a compaction that the next turn makes; null when none is due. */
  compact_requested_at: string | null;
  /** When an entry was last added. */
  last_activity: string;
  created_at: string;
}

export interface ConversationEntry {
  id: number;
  conversation_id: number;
  role: ConversationRole;
  /**
   * What the entry is. The port records `message` (`chat.message`), `reply` (`chat.reply`)
   * and `sent` (`chat.sent` of another sender); a runner names its own (`text`,
   * `tool_call`, `tool_result`, `note`, …).
   */
  kind: string;
  /** The plain text; this is what history search indexes. */
  text: string | null;
  /** Structured details: the event's payload without its text, a tool call's input. */
  content: JsonValue | null;
  /** The provider's raw content, so a turn can be replayed as the provider requires. */
  raw: JsonValue | null;
  /** The chat's message id, as text (Telegram numbers and Matrix ids alike). */
  message_id: string | null;
  /** The idempotency `ref` the message was sent with. */
  ref: string | null;
  /** The event the entry was read from. */
  event_id: string | null;
  /** The run that read or wrote the entry; it may since have been deleted by retention. */
  run_id: string | null;
  tool_call_id: string | null;
  /**
   * For a person's message: `false` when the reading run's task would not have started on
   * it (its trigger `filter`), so it is context, not addressed to the assistant; `true` when
   * it would; null when nobody judged it (the trigger itself, an older entry).
   */
  addressed: boolean | null;
  ts: string;
}

/**
 * The sources whose `chat.message` is a person's: the conversation's own connector, `oa
 * emit` (`manual`) and the API (`api`). A `chat.message` from any other source a
 * conversation reads (a task's run, `task:<name>`) is recorded as the daemon's, kind
 * `message`, with its source in `content.sender`, so no workflow can pass itself off as a
 * person.
 */
export const PERSON_SOURCES: readonly string[] = ['manual', 'api'];

/** Whether a `chat.message` from `source` is a person's in the conversation of `connector`. */
export function isPersonSource(source: string, connector: string): boolean {
  return source === connector || PERSON_SOURCES.includes(source);
}

/** What a runner appends; the port sets the conversation, the run and the time. */
export interface NewConversationEntry {
  role: ConversationRole;
  kind: string;
  text?: string | null | undefined;
  content?: JsonValue | undefined;
  raw?: JsonValue | undefined;
  message_id?: string | number | null | undefined;
  ref?: string | null | undefined;
  event_id?: string | null | undefined;
  tool_call_id?: string | null | undefined;
}

export interface EntryFilter {
  /** Entries with `id > after`. */
  after?: number | undefined;
  /** Entries with `id <= upto`. */
  upto?: number | undefined;
  /** Only the entries this run read or wrote. */
  run_id?: string | undefined;
  /** Capped at 5000; default 1000. */
  limit?: number | undefined;
  /**
   * Only the newest `last` entries after `after` (capped at 5000), still oldest first: how
   * a window finds the end of a long conversation. Without `run_id`; `limit` is ignored.
   */
  last?: number | undefined;
}

export interface SearchOptions {
  /** Capped at 50; default 10. */
  limit?: number | undefined;
  /**
   * Only what was said in the chat: a person's message, the assistant's reply or notice, a
   * message the daemon sent. Never a tool call, a tool result or a model response.
   */
  messages_only?: boolean | undefined;
  /**
   * Only entries from before the turn of run `before_run`: older than the first entry it
   * read, wrote or was handed over. Without one, every entry.
   */
  before_run?: string | undefined;
}

export type AcquireResult =
  | {
      /** The calling run holds the conversation (it took it, or held it already). */
      status: 'held';
      conversation: ConversationRecord;
      /** The run that held it before and is no longer queued, running or waiting (or gone). */
      taken_from?: string | undefined;
      /**
       * Before this call the run read or wrote an entry, or took over messages: an earlier
       * attempt started its turn, and what it did is in `entries(id, { run_id })`. Resume it;
       * do not repeat an effect it already recorded.
       */
      turn_started: boolean;
    }
  | {
      /**
       * Another active run holds it. Park on that run's lifecycle event
       * (`task.<holder_task>.*` with `payload.run_id == holder`) and `acquire` again.
       */
      status: 'busy';
      holder: string;
      holder_task: string;
      conversation: ConversationRecord;
    }
  | {
      /**
       * The caller was absorbed: `by` answers its trigger. That is the run that read it, or
       * the run that took it over from a reader that was cancelled or failed without an
       * answer. `by` is active, succeeded, gone, or failed after it appended an entry that
       * answers the turn (`content.final: true`: a fixed message or a final reply). A run
       * that failed without one (a crash on its last attempt, a failure the executor
       * recorded without the runner) answers nothing: its messages are handed over like a
       * cancelled run's.
       */
      status: 'read';
      by: string;
      conversation: ConversationRecord;
    }
  | {
      /**
       * The trigger is a `chat.message` whose `message_id` the conversation already holds
       * from another event: `entry`, wherever it is (before a summary or a reset too), and
       * read or taken over by another run. The unique `(conversation_id, message_id)` index
       * would never record the trigger, so there is nothing for a turn to answer. Nothing
       * is held. A message without a `message_id` is never a duplicate.
       */
      status: 'duplicate';
      entry: ConversationEntry;
      conversation: ConversationRecord;
    };

export interface CatchUpOptions {
  /**
   * Stop before the first unread `chat.message`: it belongs to its own run, which will
   * answer it. An event turn reads this way, since it may not act on a person's message.
   */
  stopBeforeMessage?: boolean | undefined;
  /**
   * Judges each person's `chat.message` read: false records it as not addressed to the
   * assistant (`ConversationEntry.addressed`). The `chat` runner passes its task's trigger.
   */
  addressed?: ((event: EventRecord) => boolean) | undefined;
}

/**
 * `ctx.conversations`: the only way a runner reaches conversations. Bound to the run, so
 * every write names it; reads and writes that need the hold throw when another run has it.
 */
export interface ConversationsPort {
  /**
   * Finds or creates the conversation and takes its hold (docs/internal/store.md). Answers
   * `read` when another run answers the run's trigger, `duplicate` when the trigger is a
   * `chat.message` whose `message_id` another event already gave the conversation, `busy`
   * when another active run holds the conversation, `held` otherwise. A hold left by a run
   * that is no longer queued, running or waiting (or no longer exists) is taken over. A new
   * conversation starts just before the earliest chat event of this chat that triggered an
   * active run of the caller's task, not at the start of the event history. When it holds,
   * the caller's own trigger is recorded if the cursor had already passed it, so it is
   * never skipped.
   * A caller whose trigger is a `chat.message` also takes over every person's message that
   * a cancelled run, or a run that failed without an answer, had read: they are in its
   * window, and it answers them.
   *
   * The trigger may therefore already be in the window when the turn starts, and `catchUp`
   * then returns nothing new: a runner builds its turn from `entries`, never from what
   * `catchUp` returned.
   */
  acquire(key: ConversationKey): AcquireResult;
  /**
   * Holder only. Reads the conversation's chat events after its cursor in dispatch order
   * (`chat.message`, `chat.reply`, `chat.sent` with its `chat_id`, from its connector or
   * from a source that is no configured connector), records them and moves the cursor, in
   * one transaction. Returns the new entries.
   */
  catchUp(conversationId: number, opts?: CatchUpOptions): ConversationEntry[];
  /**
   * Holder only. Appends an entry. Idempotent: when an entry with the same chat message id,
   * the same `ref` (appended by a runner), the same event, or the same tool call id and kind
   * exists, that entry is returned with `created: false`; it throws when that entry's role,
   * kind or text differ. Append a message before sending it: a `chat.sent` with its `ref` is
   * then not recorded. Read either way, an entry read from a `chat.sent` whose `ref` names an
   * entry a runner appended is left out of `entries` and `search`.
   */
  append(
    conversationId: number,
    entry: NewConversationEntry,
  ): { entry: ConversationEntry; created: boolean };
  /** Lets the conversation go. Does nothing when the run does not hold it. */
  release(conversationId: number): void;
  /**
   * The entry of the chat message `messageId`: a message read from the chat, or a message a
   * runner appended and sent under a `ref` (any of its parts' ids). Undefined when the
   * conversation does not have it.
   */
  quote(conversationId: number, messageId: string): ConversationEntry | undefined;
  /**
   * Records that the chat holds entry `entryId` under `messageIds` (what `send` returned):
   * the proof that it was delivered. Idempotent; a `chat.sent` for the entry's `ref` records
   * the same mapping.
   */
  delivered(conversationId: number, entryId: number, messageIds: readonly string[]): void;
  /**
   * The assistant entries with text in `from..upto`, other than `runId`'s, that the chat
   * never confirmed: no message id maps to them.
   */
  undelivered(conversationId: number, from: number, upto: number, runId: string): number[];
  get(conversationId: number): ConversationRecord | undefined;
  /** Entries in order, oldest first. */
  entries(conversationId: number, filter?: EntryFilter): ConversationEntry[];
  /**
   * Full-text search over the entries' text, best match first: case and diacritics are
   * ignored and each word matches as a prefix. The input is words, never query syntax.
   */
  search(conversationId: number, query: string, opts?: SearchOptions): ConversationEntry[];
  /**
   * Holder only. The rolling summary and the id of the last entry it covers. Also clears
   * `input_tokens`, which measured the window before it, and the requested compaction the
   * caller read before it began (`requested`, its `compact_requested_at`): a request made
   * meanwhile stays for the next turn.
   */
  setSummary(
    conversationId: number,
    summary: string | null,
    upto: number | null,
    requested: string | null,
  ): void;
  /** Holder only. The input size the provider reported for the last model call. */
  setInputTokens(conversationId: number, tokens: number): void;
  /**
   * The conversation of `connector` that the chain of `eventId` belongs to: the one whose
   * chat event (`chat.message`, `chat.reply`, `chat.sent`) is the root of the chain, when
   * that root is one `connector`'s conversations read. Undefined otherwise, or when the
   * root is gone. This is how an event turn finds its conversation.
   */
  keyFor(eventId: string, connector: string): ConversationKey | undefined;
}

interface EntryRow extends Omit<ConversationEntry, 'content' | 'raw' | 'addressed'> {
  content: string | null;
  raw: string | null;
  addressed: number | null;
}

function rowToEntry(row: unknown): ConversationEntry {
  const r = row as EntryRow;
  return {
    ...r,
    content: r.content === null ? null : (JSON.parse(r.content) as JsonValue),
    raw: r.raw === null ? null : (JSON.parse(r.raw) as JsonValue),
    addressed: r.addressed === null ? null : r.addressed === 1,
  };
}

function json(value: JsonValue | undefined): string | null {
  return value === undefined || value === null ? null : JSON.stringify(value);
}

function idText(value: unknown): string | null {
  return typeof value === 'number' || typeof value === 'string' ? String(value) : null;
}

/**
 * Turns what a person typed into an FTS5 query: every run of letters, digits and marks
 * becomes a quoted prefix term, the terms joined by AND. Quoting leaves no operator, column
 * filter or parenthesis for the input to smuggle in. Undefined when there is no word.
 */
export function ftsQuery(input: string): string | undefined {
  const words = input.normalize('NFC').match(/[\p{L}\p{N}\p{M}]+/gu) ?? [];
  if (words.length === 0) {
    return undefined;
  }
  return words
    .slice(0, 32)
    .map((w) => `"${w.replaceAll('"', '""')}"*`)
    .join(' ');
}

const ACTIVE = ACTIVE_STATUSES.map((s) => `'${s}'`).join(',');
const TYPES = CONVERSATION_EVENT_TYPES.map((t) => `'${t}'`).join(',');

/** The chat events of one conversation: its chat, from its connector or from no configured one. */
const BELONGS = (e: string): string => `${e}.type IN (${TYPES})
  AND CAST(json_extract(${e}.payload, '$.chat_id') AS TEXT) = @chat_id
  AND (${e}.source = @connector OR ${e}.source NOT IN (SELECT value FROM json_each(@connectors)))`;

/**
 * Leaves out an entry read from a `chat.sent` whose `ref` names an entry a runner appended:
 * the runner's entry is that message (its parts were read before it was appended).
 */
const VISIBLE = `NOT (e.event_id IS NOT NULL AND e.ref IS NOT NULL AND EXISTS (
  SELECT 1 FROM conversation_entries o
  WHERE o.conversation_id = e.conversation_id AND o.ref = e.ref AND o.event_id IS NULL))`;

/** The (role, kind) pairs of what was said in the chat, as SQL row values. */
const CHAT_MESSAGE_KINDS = [
  ['user', 'message'],
  ['assistant', 'reply'],
  ['assistant', 'notice'],
  ['daemon', 'message'],
  ['daemon', 'sent'],
]
  .map(([role, kind]) => `('${role ?? ''}', '${kind ?? ''}')`)
  .join(', ');

/**
 * Whether run `run` appended an entry that answers its turn in conversation `conv`: an
 * assistant entry with `content.final: true` (a fixed message or a final reply).
 */
const ANSWERED = (conv: string, run: string): string => `EXISTS (
  SELECT 1 FROM conversation_entries a
  WHERE a.conversation_id = ${conv} AND a.run_id = ${run} AND a.role = 'assistant'
    AND json_extract(a.content, '$.final') = 1
    AND EXISTS (SELECT 1 FROM conversation_message_ids m WHERE m.entry_id = a.id))`;

/** Characters of a quoted message kept with the message that quotes it. */
export const QUOTE_CHARS = 200;

/**
 * What a person's message quotes, as stored with it when it is read (`content.quoted`): the
 * quoted entry's role, the sender's name or source, and its first `QUOTE_CHARS` characters.
 * Fixed at read time, so the model input of a turn never changes under it.
 */
export interface QuotedMessage {
  role: ConversationRole;
  name?: string;
  sender?: string;
  text: string;
}

/** An active run holds the conversation, so the change would race its turn. */
export class ConversationBusyError extends Error {
  constructor(
    readonly conversationId: number,
    readonly holder: string,
  ) {
    super(
      `conversation ${String(conversationId)} is held by run ${holder}, whose turn is not over; try again when it ends`,
    );
    this.name = 'ConversationBusyError';
  }
}

/** The run a port is bound to. */
export interface BoundRun {
  id: string;
  task: string;
  event_id: string;
}

interface EventRow {
  seq: number;
  id: string;
  type: string;
  source: string;
  ts: string;
  correlation_id: string;
  parent_id: string | null;
  dedup_key: string | null;
  depth: number;
  origin: string | null;
  payload: string;
}

function eventRecord(row: EventRow): EventRecord {
  const { root_id: _root, ...r } = row as EventRow & { root_id?: unknown };
  return { ...r, payload: JSON.parse(r.payload) as JsonValue };
}

export class ConversationStore {
  private readonly byKeyStmt: Statement;
  private readonly byIdStmt: Statement;
  private readonly listStmt: Statement;
  private readonly createStmt: Statement;
  private readonly holdStmt: Statement;
  private readonly releaseStmt: Statement;
  private readonly cursorStmt: Statement;
  private readonly activityStmt: Statement;
  private readonly summaryStmt: Statement;
  private readonly resetStmt: Statement;
  private readonly orphanSummaryStmt: Statement;
  private readonly requestStmt: Statement;
  private readonly inputStmt: Statement;
  private readonly runStmt: Statement;
  private readonly answererStmt: Statement;
  private readonly answeredStmt: Statement;
  private readonly didStmt: Statement;
  private readonly orphansStmt: Statement;
  private readonly handOverStmt: Statement;
  private readonly eventStmt: Statement;
  private readonly rootStmt: Statement;
  private readonly maxSeqStmt: Statement;
  private readonly startStmt: Statement;
  private readonly unreadStmt: Statement;
  private readonly insertEntryStmt: Statement;
  private readonly entryByIdStmt: Statement;
  private readonly entryByRefStmt: Statement;
  private readonly mapIdStmt: Statement;
  private readonly mappedStmt: Statement;
  private readonly undeliveredStmt: Statement;
  private readonly entryByMessageStmt: Statement;
  private readonly entryByEventStmt: Statement;
  private readonly entryByToolStmt: Statement;
  private readonly entriesStmt: Statement;
  private readonly entriesOfRunStmt: Statement;
  private readonly lastEntriesStmt: Statement;
  private readonly searchStmt: Statement;
  private readonly turnStartStmt: Statement;
  private readonly purgeStmt: Statement;
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
    this.byKeyStmt = db.prepare('SELECT * FROM conversations WHERE connector = ? AND chat_id = ?');
    this.byIdStmt = db.prepare('SELECT * FROM conversations WHERE id = ?');
    this.listStmt = db.prepare(
      'SELECT * FROM conversations ORDER BY last_activity DESC, id DESC LIMIT ?',
    );
    this.createStmt = db.prepare(
      `INSERT INTO conversations (connector, chat_id, cursor, last_activity, created_at)
       VALUES (@connector, @chat_id, @cursor, @now, @now)`,
    );
    this.holdStmt = db.prepare('UPDATE conversations SET held_by = ? WHERE id = ?');
    this.releaseStmt = db.prepare(
      'UPDATE conversations SET held_by = NULL WHERE id = ? AND held_by = ?',
    );
    this.cursorStmt = db.prepare('UPDATE conversations SET cursor = ? WHERE id = ?');
    this.activityStmt = db.prepare('UPDATE conversations SET last_activity = ? WHERE id = ?');
    this.summaryStmt = db.prepare(
      `UPDATE conversations
       SET summary = @summary, summary_upto = @upto, input_tokens = NULL,
           compact_requested_at = CASE WHEN compact_requested_at IS @requested
                                       THEN NULL ELSE compact_requested_at END
       WHERE id = @id`,
    );
    this.resetStmt = db.prepare(
      `UPDATE conversations
       SET summary = NULL, summary_upto = ?, input_tokens = NULL, compact_requested_at = NULL
       WHERE id = ?`,
    );
    this.requestStmt = db.prepare('UPDATE conversations SET compact_requested_at = ? WHERE id = ?');
    this.inputStmt = db.prepare('UPDATE conversations SET input_tokens = ? WHERE id = ?');
    this.runStmt = db.prepare('SELECT task, status FROM runs WHERE id = ?');
    this.answererStmt = db.prepare('SELECT run_id FROM conversation_handovers WHERE entry_id = ?');
    this.didStmt = db.prepare(
      `SELECT EXISTS (SELECT 1 FROM conversation_entries WHERE conversation_id = @id AND run_id = @run)
           OR EXISTS (SELECT 1 FROM conversation_handovers h
                      JOIN conversation_entries e ON e.id = h.entry_id
                      WHERE e.conversation_id = @id AND h.run_id = @run) AS did`,
    );
    // A person's message whose answering run (the reader, or the run it was handed to) was
    // cancelled, or failed without an answer: nobody answers it unless the next holder
    // takes it over.
    this.orphansStmt = db
      .prepare(
        `SELECT e.id FROM conversation_entries e
       LEFT JOIN conversation_handovers h ON h.entry_id = e.id
       JOIN runs r ON r.id = COALESCE(h.run_id, e.run_id)
       WHERE e.conversation_id = ? AND e.role = 'user' AND e.kind = 'message'
         AND (r.status = 'cancelled' OR (r.status = 'failed' AND NOT ${ANSWERED('e.conversation_id', 'r.id')}))`,
      )
      .pluck();
    this.answeredStmt = db.prepare(`SELECT ${ANSWERED('?', '?')}`).pluck();
    this.handOverStmt = db.prepare(
      `INSERT INTO conversation_handovers (entry_id, run_id) VALUES (?, ?)
       ON CONFLICT (entry_id) DO UPDATE SET run_id = excluded.run_id`,
    );
    this.eventStmt = db.prepare('SELECT * FROM events WHERE id = ?');
    this.rootStmt = db.prepare('SELECT COALESCE(root_id, id) AS root FROM events WHERE id = ?');
    this.maxSeqStmt = db.prepare('SELECT MAX(seq) AS seq FROM events');
    // Where a new conversation starts: the earliest of its chat events that started an
    // active run of the caller's task, so a run adopted before an earlier one loses nothing.
    this.startStmt = db.prepare(
      `SELECT MIN(e.seq) AS seq FROM runs r JOIN events e ON e.id = r.event_id
       WHERE r.task = @task AND r.status IN (${ACTIVE}) AND ${BELONGS('e')}`,
    );
    // `events_type_seq` serves the type and seq range; the chat and the source are checked
    // on those rows, so a read behind many events of other chats costs a scan of them.
    this.unreadStmt = db.prepare(
      `SELECT * FROM events e
       WHERE e.seq > @cursor AND ${BELONGS('e')} ORDER BY e.seq`,
    );
    this.insertEntryStmt = db.prepare(
      `INSERT INTO conversation_entries
         (conversation_id, role, kind, text, content, raw, message_id, ref, event_id, run_id, tool_call_id, addressed, ts)
       VALUES (@conversation_id, @role, @kind, @text, @content, @raw, @message_id, @ref, @event_id, @run_id, @tool_call_id, @addressed, @ts)
       ON CONFLICT DO NOTHING`,
    );
    this.entryByIdStmt = db.prepare('SELECT * FROM conversation_entries WHERE id = ?');
    this.entryByRefStmt = db.prepare(
      `SELECT * FROM conversation_entries
       WHERE conversation_id = ? AND ref = ? AND event_id IS NULL`,
    );
    this.mapIdStmt = db.prepare(
      `INSERT INTO conversation_message_ids (conversation_id, message_id, entry_id)
       VALUES (?, ?, ?) ON CONFLICT DO NOTHING`,
    );
    this.mappedStmt = db.prepare(
      `SELECT e.* FROM conversation_message_ids m JOIN conversation_entries e ON e.id = m.entry_id
       WHERE m.conversation_id = ? AND m.message_id = ?`,
    );
    this.undeliveredStmt = db
      .prepare(
        `SELECT e.id FROM conversation_entries e
         WHERE e.conversation_id = ? AND e.id BETWEEN ? AND ? AND e.role = 'assistant'
           AND e.event_id IS NULL AND COALESCE(e.text, '') <> '' AND e.run_id IS NOT ?
           AND NOT EXISTS (SELECT 1 FROM conversation_message_ids m WHERE m.entry_id = e.id)
         ORDER BY e.id`,
      )
      .pluck();
    this.entryByMessageStmt = db.prepare(
      'SELECT * FROM conversation_entries WHERE conversation_id = ? AND message_id = ?',
    );
    this.entryByEventStmt = db.prepare(
      'SELECT * FROM conversation_entries WHERE conversation_id = ? AND event_id = ?',
    );
    this.entryByToolStmt = db.prepare(
      `SELECT * FROM conversation_entries
       WHERE conversation_id = ? AND tool_call_id = ? AND kind = ?`,
    );
    this.entriesStmt = db.prepare(
      `SELECT * FROM conversation_entries e
       WHERE e.conversation_id = ? AND e.id > ? AND e.id <= ? AND ${VISIBLE}
       ORDER BY e.id LIMIT ?`,
    );
    this.entriesOfRunStmt = db.prepare(
      `SELECT * FROM conversation_entries e
       WHERE e.conversation_id = ? AND e.id > ? AND e.id <= ? AND e.run_id = ? AND ${VISIBLE}
       ORDER BY e.id LIMIT ?`,
    );
    this.lastEntriesStmt = db.prepare(
      `SELECT * FROM (
         SELECT * FROM conversation_entries e
         WHERE e.conversation_id = ? AND e.id > ? AND e.id <= ? AND ${VISIBLE}
         ORDER BY e.id DESC LIMIT ?)
       ORDER BY id`,
    );
    this.searchStmt = db.prepare(
      `SELECT e.* FROM conversation_entries_fts f
       JOIN conversation_entries e ON e.id = f.rowid
       WHERE conversation_entries_fts MATCH @query AND e.conversation_id = @conversation_id
         AND ${VISIBLE} AND e.id < @upto
         AND (@messages = 0 OR (e.role, e.kind) IN (VALUES ${CHAT_MESSAGE_KINDS}))
       ORDER BY f.rank, e.id DESC LIMIT @limit`,
    );
    // The first entry of a run's turn: the first it read or wrote, or one handed to it.
    this.turnStartStmt = db.prepare(
      `SELECT MIN(id) AS id FROM (
         SELECT MIN(id) AS id FROM conversation_entries
         WHERE conversation_id = @conversation_id AND run_id = @run
         UNION ALL
         SELECT MIN(h.entry_id) FROM conversation_handovers h
         JOIN conversation_entries e ON e.id = h.entry_id
         WHERE e.conversation_id = @conversation_id AND h.run_id = @run)`,
    );
    // Never the entries of a conversation an active run holds: its turn may be reading them.
    this.purgeStmt = db.prepare(
      `DELETE FROM conversation_entries WHERE id IN (
         SELECT e.id FROM conversation_entries e
         WHERE e.ts < @before
           AND e.conversation_id NOT IN (
             SELECT c.id FROM conversations c JOIN runs r ON r.id = c.held_by
             WHERE r.status IN (${ACTIVE}))
         ORDER BY e.id LIMIT @limit)`,
    );
    // A summary is made from the entries up to summary_upto: once retention deleted every one
    // of them, it goes too. The window still starts after summary_upto.
    this.orphanSummaryStmt = db.prepare(
      `UPDATE conversations SET summary = NULL
       WHERE summary IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM conversation_entries e
                         WHERE e.conversation_id = conversations.id AND e.id <= conversations.summary_upto)
         AND id NOT IN (
           SELECT c.id FROM conversations c JOIN runs r ON r.id = c.held_by
           WHERE r.status IN (${ACTIVE}))`,
    );
  }

  private tx<T>(fn: () => T): T {
    return this.db.transaction(fn).immediate();
  }

  find(key: ConversationKey): ConversationRecord | undefined {
    return this.byKeyStmt.get(key.connector, key.chat_id) as ConversationRecord | undefined;
  }

  getById(id: number): ConversationRecord | undefined {
    return this.byIdStmt.get(id) as ConversationRecord | undefined;
  }

  /** Most recently active first. Capped at 1000; default 100. */
  list(limit = 100): ConversationRecord[] {
    return this.listStmt.all(Math.min(Math.max(limit, 1), 1000)) as ConversationRecord[];
  }

  /** The task of `runId` when it is queued, running or waiting; undefined otherwise or when gone. */
  private activeTask(runId: string): string | undefined {
    const row = this.runStmt.get(runId) as { task: string; status: string } | undefined;
    return row !== undefined && (ACTIVE_STATUSES as readonly string[]).includes(row.status)
      ? row.task
      : undefined;
  }

  private params(key: ConversationKey, connectors: readonly string[]): Record<string, string> {
    return {
      chat_id: key.chat_id,
      connector: key.connector,
      connectors: JSON.stringify(connectors),
    };
  }

  /** See `ConversationsPort.acquire`. */
  acquire(
    key: ConversationKey,
    run: BoundRun,
    connectors: readonly string[],
    now: string,
  ): AcquireResult {
    return this.tx(() => {
      const trigger = this.eventStmt.get(run.event_id) as EventRow | undefined;
      let conv = this.find(key) ?? this.create(key, run, trigger, connectors, now);
      const by = trigger === undefined ? undefined : this.answeredBy(conv.id, trigger.id, run.id);
      const same =
        by === undefined && trigger !== undefined
          ? this.sameMessage(conv, trigger, run.id, connectors)
          : undefined;
      if (conv.held_by !== run.id) {
        if (by !== undefined) {
          return { status: 'read', by, conversation: conv };
        }
        if (same !== undefined) {
          return { status: 'duplicate', entry: rowToEntry(same), conversation: conv };
        }
        const previous = conv.held_by;
        const holderTask = previous === null ? undefined : this.activeTask(previous);
        if (previous !== null && holderTask !== undefined) {
          return { status: 'busy', holder: previous, holder_task: holderTask, conversation: conv };
        }
        this.holdStmt.run(run.id, conv.id);
        conv = { ...conv, held_by: run.id };
        if (previous !== null) {
          return { ...this.held(conv, run, trigger, connectors, now), taken_from: previous };
        }
      } else if (by !== undefined) {
        // Held already, yet another run answers the trigger: it is that run's, not this turn's.
        this.releaseStmt.run(conv.id, run.id);
        return { status: 'read', by, conversation: conv };
      } else if (same !== undefined) {
        this.releaseStmt.run(conv.id, run.id);
        return { status: 'duplicate', entry: rowToEntry(same), conversation: conv };
      }
      return this.held(conv, run, trigger, connectors, now);
    });
  }

  /**
   * The run other than `runId` that answers the trigger's entry: the run it was handed over
   * to, or else the run that read it, unless that run was cancelled or failed without an
   * answer. Undefined when there is no entry, or nobody else answers it.
   */
  private answeredBy(conversationId: number, eventId: string, runId: string): string | undefined {
    const entry = this.entryByEvent(conversationId, eventId);
    if (entry === undefined) {
      return undefined;
    }
    const handedTo = (this.answererStmt.get(entry.id) as { run_id: string } | undefined)?.run_id;
    const answerer = handedTo ?? entry.run_id;
    if (answerer === null || answerer === runId) {
      return undefined;
    }
    const status = (this.runStmt.get(answerer) as { status: string } | undefined)?.status;
    if (status === 'cancelled') {
      return undefined;
    }
    if (status === 'failed' && this.answeredStmt.get(conversationId, answerer) !== 1) {
      return undefined; // it failed before any answer reached the chat: hand it over
    }
    return answerer;
  }

  /**
   * The entry that already holds the `message_id` of the trigger, a `chat.message` of this
   * conversation, when another event gave it and the run that reads or took it over is not
   * `runId`: the trigger can never be recorded (the `(conversation_id, message_id)` index),
   * so its run has nothing to answer. Looked up over every entry, not the window: a reset
   * or a summary does not make the message new. Undefined for a message without an id, and
   * when the caller itself read the entry (it answers that message).
   */
  private sameMessage(
    conv: ConversationRecord,
    trigger: EventRow,
    runId: string,
    connectors: readonly string[],
  ): EntryRow | undefined {
    if (trigger.type !== 'chat.message' || !this.belongs(conv, trigger, connectors)) {
      return undefined;
    }
    const messageId = idText((JSON.parse(trigger.payload) as Record<string, JsonValue>).message_id);
    if (messageId === null) {
      return undefined;
    }
    const entry = this.entryByMessageStmt.get(conv.id, messageId) as EntryRow | undefined;
    if (entry === undefined || entry.event_id === trigger.id) {
      return undefined;
    }
    const handedTo = (this.answererStmt.get(entry.id) as { run_id: string } | undefined)?.run_id;
    return (handedTo ?? entry.run_id) === runId ? undefined : entry;
  }

  /**
   * The `held` answer. Records the trigger when the cursor passed it unread (a run of an
   * earlier message took the hold first), so a holder's own message is never skipped, and,
   * for a person's message, takes over the messages a cancelled run read and never answered.
   */
  private held(
    conv: ConversationRecord,
    run: BoundRun,
    trigger: EventRow | undefined,
    connectors: readonly string[],
    now: string,
  ): Extract<AcquireResult, { status: 'held' }> {
    const started = (this.didStmt.get({ id: conv.id, run: run.id }) as { did: number }).did === 1;
    if (trigger !== undefined && this.belongs(conv, trigger, connectors)) {
      if (
        trigger.seq <= conv.cursor &&
        this.entryByEvent(conv.id, trigger.id) === undefined &&
        this.fromEvent(conv, trigger, run.id) !== undefined
      ) {
        this.activityStmt.run(now, conv.id);
      }
      if (trigger.type === 'chat.message') {
        for (const id of this.orphansStmt.all(conv.id) as number[]) {
          this.handOverStmt.run(id, run.id);
        }
      }
    }
    return {
      status: 'held',
      conversation: this.getById(conv.id) ?? conv,
      turn_started: started,
    };
  }

  private create(
    key: ConversationKey,
    run: BoundRun,
    trigger: EventRow | undefined,
    connectors: readonly string[],
    now: string,
  ): ConversationRecord {
    const earliest = (
      this.startStmt.get({ ...this.params(key, connectors), task: run.task }) as {
        seq: number | null;
      }
    ).seq;
    const at = Math.min(
      trigger?.seq ?? Number.POSITIVE_INFINITY,
      earliest ?? Number.POSITIVE_INFINITY,
    );
    const cursor = Number.isFinite(at)
      ? at - 1
      : ((this.maxSeqStmt.get() as { seq: number | null }).seq ?? 0);
    const id = Number(this.createStmt.run({ ...key, cursor, now }).lastInsertRowid);
    return {
      id,
      connector: key.connector,
      chat_id: key.chat_id,
      cursor,
      summary: null,
      summary_upto: null,
      held_by: null,
      input_tokens: null,
      compact_requested_at: null,
      last_activity: now,
      created_at: now,
    };
  }

  private entryByEvent(conversationId: number, eventId: string): EntryRow | undefined {
    return this.entryByEventStmt.get(conversationId, eventId) as EntryRow | undefined;
  }

  /** Whether `event` is one the conversation reads (the `BELONGS` conditions). */
  private belongs(key: ConversationKey, event: EventRow, connectors: readonly string[]): boolean {
    if (!(CONVERSATION_EVENT_TYPES as readonly string[]).includes(event.type)) {
      return false;
    }
    const p = JSON.parse(event.payload) as JsonValue;
    if (p === null || typeof p !== 'object' || Array.isArray(p)) {
      return false;
    }
    if (idText(p.chat_id) !== key.chat_id) {
      return false;
    }
    return event.source === key.connector || !connectors.includes(event.source);
  }

  /** See `ConversationsPort.keyFor`. */
  keyFor(
    eventId: string,
    connector: string,
    connectors: readonly string[],
  ): ConversationKey | undefined {
    const root = (this.rootStmt.get(eventId) as { root: string } | undefined)?.root;
    const event =
      root === undefined ? undefined : (this.eventStmt.get(root) as EventRow | undefined);
    if (event === undefined) {
      return undefined;
    }
    const p = JSON.parse(event.payload) as JsonValue;
    const chatId =
      p !== null && typeof p === 'object' && !Array.isArray(p) ? idText(p.chat_id) : null;
    if (chatId === null) {
      return undefined;
    }
    const key = { connector, chat_id: chatId };
    return this.belongs(key, event, connectors) ? key : undefined;
  }

  /** Throws unless `runId` holds the conversation; returns it. */
  private holding(conversationId: number, runId: string): ConversationRecord {
    const conv = this.getById(conversationId);
    if (conv === undefined) {
      throw new Error(`conversation ${String(conversationId)} does not exist`);
    }
    if (conv.held_by !== runId) {
      throw new Error(
        `conversation ${String(conversationId)} is held by ${conv.held_by ?? 'no run'}, not ${runId}`,
      );
    }
    return conv;
  }

  /** See `ConversationsPort.catchUp`. */
  catchUp(
    conversationId: number,
    runId: string,
    connectors: readonly string[],
    now: string,
    opts: CatchUpOptions = {},
  ): ConversationEntry[] {
    return this.tx(() => {
      const conv = this.holding(conversationId, runId);
      const rows = this.unreadStmt.all({
        ...this.params(conv, connectors),
        cursor: conv.cursor,
      }) as EventRow[];
      const out: ConversationEntry[] = [];
      let cursor = conv.cursor;
      for (const event of rows) {
        if (opts.stopBeforeMessage === true && event.type === 'chat.message') {
          break;
        }
        cursor = event.seq;
        const entry = this.fromEvent(conv, event, runId, opts.addressed);
        if (entry !== undefined) {
          out.push(entry);
        }
      }
      if (cursor !== conv.cursor) {
        this.cursorStmt.run(cursor, conv.id);
      }
      if (out.length > 0) {
        this.activityStmt.run(now, conv.id);
      }
      return out;
    });
  }

  /** Records one chat event; undefined when it is an entry the conversation already has. */
  private fromEvent(
    conv: ConversationRecord,
    event: EventRow,
    runId: string,
    addressed?: (event: EventRecord) => boolean,
  ): ConversationEntry | undefined {
    const conversationId = conv.id;
    const payload = JSON.parse(event.payload) as Record<string, JsonValue>;
    const { text, ...rest } = payload;
    const person = event.type !== 'chat.message' || isPersonSource(event.source, conv.connector);
    if (!person) {
      rest.sender = event.source;
    }
    const replyTo = event.type === 'chat.message' && person ? idText(payload.reply_to) : null;
    if (replyTo !== null) {
      rest.quoted = this.quotedSnapshot(conversationId, replyTo);
    }
    const base = {
      conversation_id: conversationId,
      text: typeof text === 'string' ? text : null,
      content: JSON.stringify(rest),
      raw: null,
      ref: null as string | null,
      event_id: event.id,
      run_id: runId,
      tool_call_id: null,
      addressed: null as number | null,
      ts: event.ts,
    };
    let row: typeof base & { role: ConversationRole; kind: string; message_id: string | null };
    if (event.type === 'chat.message' && !person) {
      // A workflow's message, whatever name its payload carries: the daemon's, never a person's.
      row = { ...base, role: 'daemon', kind: 'message', message_id: idText(payload.message_id) };
    } else if (event.type === 'chat.message') {
      const judged = addressed === undefined ? null : addressed(eventRecord(event)) ? 1 : 0;
      row = {
        ...base,
        role: 'user',
        kind: 'message',
        message_id: idText(payload.message_id),
        addressed: judged,
      };
    } else if (event.type === 'chat.reply') {
      // `message_id` is the question's (a bot message); the answer's own id, if typed, is ours.
      row = { ...base, role: 'user', kind: 'reply', message_id: idText(payload.answer_message_id) };
    } else {
      const ref = typeof payload.ref === 'string' ? payload.ref : null;
      const own =
        ref === null
          ? undefined
          : (this.entryByRefStmt.get(conversationId, ref) as EntryRow | undefined);
      if (own !== undefined) {
        // What a runner appended and then sent, maybe in parts: remember each part's id, so
        // a person's reply to it can be quoted.
        const id = idText(payload.message_id);
        if (id !== null) {
          this.mapIdStmt.run(conversationId, id, own.id);
        }
        return undefined;
      }
      row = { ...base, role: 'daemon', kind: 'sent', ref, message_id: idText(payload.message_id) };
    }
    const info = this.insertEntryStmt.run(row);
    if (info.changes === 0) {
      return undefined;
    }
    return rowToEntry(this.entryByIdStmt.get(Number(info.lastInsertRowid)));
  }

  /** The quoted message as stored with the message that quotes it; null when unknown. */
  private quotedSnapshot(conversationId: number, messageId: string): JsonValue {
    const entry = this.quote(conversationId, messageId);
    if (entry === undefined) {
      return null;
    }
    const c = entry.content;
    const content = c !== null && typeof c === 'object' && !Array.isArray(c) ? c : {};
    const from = content.from;
    const name =
      from !== null && typeof from === 'object' && !Array.isArray(from) ? from.name : undefined;
    const text = entry.text ?? '';
    const out: QuotedMessage = {
      role: entry.role,
      text:
        text.length <= QUOTE_CHARS
          ? text
          : `${text.slice(0, QUOTE_CHARS)}\n[cut: ${String(text.length - QUOTE_CHARS)} more characters]`,
    };
    if (entry.role === 'user' && typeof name === 'string') {
      out.name = name;
    }
    if (typeof content.sender === 'string') {
      out.sender = content.sender;
    }
    return out as unknown as JsonValue;
  }

  /** See `ConversationsPort.delivered`. */
  delivered(conversationId: number, entryId: number, messageIds: readonly string[]): void {
    for (const id of messageIds) {
      this.mapIdStmt.run(conversationId, id, entryId);
    }
  }

  /** See `ConversationsPort.undelivered`. */
  undelivered(conversationId: number, from: number, upto: number, runId: string): number[] {
    return this.undeliveredStmt.all(conversationId, from, upto, runId) as number[];
  }

  /** See `ConversationsPort.quote`. */
  quote(conversationId: number, messageId: string): ConversationEntry | undefined {
    const mapped = this.mappedStmt.get(conversationId, messageId);
    if (mapped !== undefined) {
      return rowToEntry(mapped);
    }
    const row = this.entryByMessageStmt.get(conversationId, messageId) as EntryRow | undefined;
    if (row === undefined) {
      return undefined;
    }
    // A part read before the runner appended its message: the runner's entry is the message.
    const own =
      row.event_id !== null && row.ref !== null
        ? (this.entryByRefStmt.get(conversationId, row.ref) as EntryRow | undefined)
        : undefined;
    return rowToEntry(own ?? row);
  }

  /** See `ConversationsPort.append`. */
  append(
    conversationId: number,
    runId: string,
    entry: NewConversationEntry,
    now: string,
  ): { entry: ConversationEntry; created: boolean } {
    return this.tx(() => {
      this.holding(conversationId, runId);
      const row = {
        conversation_id: conversationId,
        role: entry.role,
        kind: entry.kind,
        text: entry.text ?? null,
        content: json(entry.content),
        raw: json(entry.raw),
        message_id: idText(entry.message_id),
        ref: entry.ref ?? null,
        event_id: entry.event_id ?? null,
        run_id: runId,
        tool_call_id: entry.tool_call_id ?? null,
        addressed: null,
        ts: now,
      };
      const info = this.insertEntryStmt.run(row);
      if (info.changes === 1) {
        this.activityStmt.run(now, conversationId);
        return {
          entry: rowToEntry(this.entryByIdStmt.get(Number(info.lastInsertRowid))),
          created: true,
        };
      }
      const found =
        (row.message_id === null
          ? undefined
          : this.entryByMessageStmt.get(conversationId, row.message_id)) ??
        (row.ref === null || row.event_id !== null
          ? undefined
          : this.entryByRefStmt.get(conversationId, row.ref)) ??
        (row.event_id === null ? undefined : this.entryByEvent(conversationId, row.event_id)) ??
        (row.tool_call_id === null
          ? undefined
          : this.entryByToolStmt.get(conversationId, row.tool_call_id, row.kind));
      if (found === undefined) {
        throw new Error('conversation entry neither inserted nor found');
      }
      const existing = rowToEntry(found);
      if (existing.role !== row.role || existing.kind !== row.kind || existing.text !== row.text) {
        throw new Error(
          `conversation ${String(conversationId)} already has entry ${String(existing.id)} ` +
            'with the same key but a different role, kind or text',
        );
      }
      return { entry: existing, created: false };
    });
  }

  /** See `ConversationsPort.release`. */
  release(conversationId: number, runId: string): void {
    this.releaseStmt.run(conversationId, runId);
  }

  entries(conversationId: number, filter: EntryFilter = {}): ConversationEntry[] {
    const limit = Math.min(Math.max(filter.limit ?? 1000, 1), 5000);
    const after = filter.after ?? 0;
    const upto = filter.upto ?? Number.MAX_SAFE_INTEGER;
    if (filter.last !== undefined && filter.run_id === undefined) {
      const n = Math.min(Math.max(filter.last, 1), 5000);
      return this.lastEntriesStmt.all(conversationId, after, upto, n).map(rowToEntry);
    }
    const rows =
      filter.run_id === undefined
        ? this.entriesStmt.all(conversationId, after, upto, limit)
        : this.entriesOfRunStmt.all(conversationId, after, upto, filter.run_id, limit);
    return rows.map(rowToEntry);
  }

  /** See `ConversationsPort.search`. */
  search(conversationId: number, query: string, opts: SearchOptions = {}): ConversationEntry[] {
    const q = ftsQuery(query);
    if (q === undefined) {
      return [];
    }
    const start =
      opts.before_run === undefined
        ? null
        : (
            this.turnStartStmt.get({ conversation_id: conversationId, run: opts.before_run }) as {
              id: number | null;
            }
          ).id;
    return this.searchStmt
      .all({
        query: q,
        conversation_id: conversationId,
        upto: start ?? Number.MAX_SAFE_INTEGER,
        messages: opts.messages_only === true ? 1 : 0,
        limit: Math.min(Math.max(opts.limit ?? 10, 1), 50),
      })
      .map(rowToEntry);
  }

  /** See `ConversationsPort.setSummary`: only the run that holds the conversation writes it. */
  setSummaryAs(
    conversationId: number,
    runId: string,
    summary: string | null,
    upto: number | null,
    requested: string | null,
  ): void {
    this.tx(() => {
      this.holding(conversationId, runId);
      this.summaryStmt.run({ summary, upto, requested, id: conversationId });
    });
  }

  /**
   * The API's reset: no summary, the window starts after entry `upto`, no input size and no
   * requested compaction. Refused with `ConversationBusyError` while a queued, running or
   * waiting run holds the conversation, in the same transaction as the write, so a turn
   * either sees the reset whole or makes the reset wait for the next call.
   */
  reset(conversationId: number, upto: number | null): ConversationRecord {
    return this.tx(() => {
      const conv = this.free(conversationId);
      this.resetStmt.run(upto ?? conv.summary_upto, conversationId);
      return this.getById(conversationId) ?? conv;
    });
  }

  /**
   * The API's forced compaction: marks the conversation so its next turn compacts before it
   * calls the model (a compaction is a model call, which needs a run). The newest request's
   * time is kept, so a compaction that began before it does not clear it. Throws when the
   * conversation does not exist.
   */
  requestCompaction(conversationId: number, now: string): ConversationRecord {
    return this.tx(() => {
      const conv = this.getById(conversationId);
      if (conv === undefined) {
        throw new Error(`conversation ${String(conversationId)} does not exist`);
      }
      this.requestStmt.run(now, conversationId);
      return this.getById(conversationId) ?? conv;
    });
  }

  /** The conversation, unless an active run holds it (`ConversationBusyError`). */
  private free(conversationId: number): ConversationRecord {
    const conv = this.getById(conversationId);
    if (conv === undefined) {
      throw new Error(`conversation ${String(conversationId)} does not exist`);
    }
    if (conv.held_by !== null && this.activeTask(conv.held_by) !== undefined) {
      throw new ConversationBusyError(conversationId, conv.held_by);
    }
    return conv;
  }

  setInputTokensAs(conversationId: number, runId: string, tokens: number): void {
    this.tx(() => {
      this.holding(conversationId, runId);
      this.inputStmt.run(tokens, conversationId);
    });
  }

  /**
   * Retention: deletes up to `limit` entries with `ts < beforeIso`, with their search index
   * rows, except those of a conversation an active run holds. Returns how many went.
   */
  deleteEntriesBefore(beforeIso: string, limit: number): number {
    return this.purgeStmt.run({ before: beforeIso, limit }).changes;
  }

  /**
   * Retention, after `deleteEntriesBefore`: clears the summary of every conversation whose
   * summarised entries are all deleted, unless an active run holds it. The number cleared.
   */
  clearOrphanSummaries(): number {
    return this.orphanSummaryStmt.run().changes;
  }
}

export interface BindOptions {
  /** The names of the configured connectors, read at every call (a reload changes them). */
  connectorNames: () => readonly string[];
  /** The time to stamp, as an ISO string. */
  now: () => string;
}

/** The port for one run: every write names `run`, and its trigger decides a new cursor. */
export function bindConversations(
  store: ConversationStore,
  run: RunRecord,
  opts: BindOptions,
): ConversationsPort {
  const bound: BoundRun = { id: run.id, task: run.task, event_id: run.event_id };
  return {
    acquire: (key) =>
      store.acquire(
        { connector: key.connector, chat_id: key.chat_id },
        bound,
        opts.connectorNames(),
        opts.now(),
      ),
    catchUp: (id, o) => store.catchUp(id, bound.id, opts.connectorNames(), opts.now(), o),
    append: (id, entry) => store.append(id, bound.id, entry, opts.now()),
    release: (id) => {
      store.release(id, bound.id);
    },
    quote: (id, messageId) => store.quote(id, messageId),
    delivered: (id, entryId, messageIds) => {
      store.delivered(id, entryId, messageIds);
    },
    undelivered: (id, from, upto, runId) => store.undelivered(id, from, upto, runId),
    get: (id) => store.getById(id),
    entries: (id, filter) => store.entries(id, filter),
    search: (id, query, o) => store.search(id, query, o),
    setSummary: (id, summary, upto, requested) => {
      store.setSummaryAs(id, bound.id, summary, upto, requested);
    },
    setInputTokens: (id, tokens) => {
      store.setInputTokensAs(id, bound.id, tokens);
    },
    keyFor: (eventId, connector) => store.keyFor(eventId, connector, opts.connectorNames()),
  };
}
