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
  /** The input size the provider reported for the conversation's last model call. */
  input_tokens: number | null;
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
  ts: string;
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
  /** Only the entries this run read or wrote. */
  run_id?: string | undefined;
  /** Capped at 5000; default 1000. */
  limit?: number | undefined;
}

export type AcquireResult =
  | {
      /** The calling run holds the conversation (it took it, or held it already). */
      status: 'held';
      conversation: ConversationRecord;
      /** The run that held it before, no longer active. */
      taken_from?: string | undefined;
    }
  | {
      /** Another active run holds it and reads the caller's trigger before it lets go. */
      status: 'busy';
      holder: string;
      conversation: ConversationRecord;
    }
  | {
      /** The caller's trigger was already read, by `by` (null when that entry is gone). */
      status: 'read';
      by: string | null;
      conversation: ConversationRecord;
    };

export type ReleaseResult =
  | { released: true }
  /** Messages arrived that no turn has answered: still held, and these are now read. */
  | { released: false; entries: ConversationEntry[] };

/**
 * `ctx.conversations`: the only way a runner reaches conversations. Bound to the run, so
 * every write names it; reads and writes that need the hold throw when another run has it.
 */
export interface ConversationsPort {
  /**
   * Finds or creates the conversation and takes its hold. A new conversation starts just
   * before the run's trigger, not at the start of the event history. A hold left by a run
   * that is no longer queued, running or waiting (or no longer exists) is taken over.
   */
  acquire(key: ConversationKey): AcquireResult;
  /**
   * Holder only. Reads the conversation's chat events after its cursor in dispatch order
   * (`chat.message`, `chat.reply`, `chat.sent` with its `chat_id`, from its connector or
   * from a source that is no configured connector), records them and moves the cursor, in
   * one transaction. Returns the new entries. A `chat.sent` whose `ref` names an entry a
   * runner appended is that entry and adds none.
   */
  catchUp(conversationId: number): ConversationEntry[];
  /**
   * Holder only. Appends an entry and returns it. Idempotent: an entry with the same chat
   * message id, the same `ref` (appended by a runner), the same event, or the same tool call
   * id and kind is returned as it is. Append a message before sending it, so its
   * `chat.sent` events are recognised as the same entry.
   */
  append(conversationId: number, entry: NewConversationEntry): ConversationEntry;
  /**
   * Lets the conversation go, unless a person's message or answer arrived that the holder
   * has not read: then it is read (returned) and the hold stays, in the same transaction, so
   * a message sent as the holder finishes is never left to a run that was told it is busy.
   * Other unread events are recorded and do not keep the hold. `force` lets go without
   * reading; what is unread stays for the next turn. Releasing a conversation the run does
   * not hold does nothing.
   */
  release(conversationId: number, opts?: { force?: boolean | undefined }): ReleaseResult;
  get(conversationId: number): ConversationRecord | undefined;
  /** Entries in order, oldest first. */
  entries(conversationId: number, filter?: EntryFilter): ConversationEntry[];
  /**
   * Full-text search over the entries' text, best match first: case and diacritics are
   * ignored and each word matches as a prefix. The input is words, never query syntax.
   */
  search(
    conversationId: number,
    query: string,
    opts?: { limit?: number | undefined },
  ): ConversationEntry[];
  /** Holder only. The rolling summary and the id of the last entry it covers. */
  setSummary(conversationId: number, summary: string | null, upto: number | null): void;
  /** Holder only. The input size the provider reported for the last model call. */
  setInputTokens(conversationId: number, tokens: number): void;
}

interface EntryRow extends Omit<ConversationEntry, 'content' | 'raw'> {
  content: string | null;
  raw: string | null;
}

function rowToEntry(row: unknown): ConversationEntry {
  const r = row as EntryRow;
  return {
    ...r,
    content: r.content === null ? null : (JSON.parse(r.content) as JsonValue),
    raw: r.raw === null ? null : (JSON.parse(r.raw) as JsonValue),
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

export class ConversationStore {
  private readonly db: Database;
  private readonly byKeyStmt: Statement;
  private readonly byIdStmt: Statement;
  private readonly listStmt: Statement;
  private readonly createStmt: Statement;
  private readonly holdStmt: Statement;
  private readonly cursorStmt: Statement;
  private readonly activityStmt: Statement;
  private readonly summaryStmt: Statement;
  private readonly inputStmt: Statement;
  private readonly runStatusStmt: Statement;
  private readonly eventStmt: Statement;
  private readonly unreadStmt: Statement;
  private readonly insertEntryStmt: Statement;
  private readonly entryByIdStmt: Statement;
  private readonly entryByRefStmt: Statement;
  private readonly entryByMessageStmt: Statement;
  private readonly entryByEventStmt: Statement;
  private readonly entryByToolStmt: Statement;
  private readonly entriesStmt: Statement;
  private readonly entriesOfRunStmt: Statement;
  private readonly searchStmt: Statement;
  private readonly purgeStmt: Statement;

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
    this.cursorStmt = db.prepare('UPDATE conversations SET cursor = ? WHERE id = ?');
    this.activityStmt = db.prepare('UPDATE conversations SET last_activity = ? WHERE id = ?');
    this.summaryStmt = db.prepare(
      'UPDATE conversations SET summary = ?, summary_upto = ? WHERE id = ?',
    );
    this.inputStmt = db.prepare('UPDATE conversations SET input_tokens = ? WHERE id = ?');
    this.runStatusStmt = db.prepare('SELECT status FROM runs WHERE id = ?');
    this.eventStmt = db.prepare(
      `SELECT seq, id, type, source, ts, correlation_id, parent_id, dedup_key, depth, payload
       FROM events WHERE id = ?`,
    );
    // `events_type_seq` serves the type and seq range; the chat and the source are checked
    // on those rows. A source that is no configured connector (the API, `oa emit`) counts.
    this.unreadStmt = db.prepare(
      `SELECT * FROM events
       WHERE type IN (${TYPES}) AND seq > @cursor
         AND CAST(json_extract(payload, '$.chat_id') AS TEXT) = @chat_id
         AND (source = @connector OR source NOT IN (SELECT value FROM json_each(@connectors)))
       ORDER BY seq`,
    );
    this.insertEntryStmt = db.prepare(
      `INSERT INTO conversation_entries
         (conversation_id, role, kind, text, content, raw, message_id, ref, event_id, run_id, tool_call_id, ts)
       VALUES (@conversation_id, @role, @kind, @text, @content, @raw, @message_id, @ref, @event_id, @run_id, @tool_call_id, @ts)
       ON CONFLICT DO NOTHING`,
    );
    this.entryByIdStmt = db.prepare('SELECT * FROM conversation_entries WHERE id = ?');
    this.entryByRefStmt = db.prepare(
      `SELECT * FROM conversation_entries
       WHERE conversation_id = ? AND ref = ? AND event_id IS NULL`,
    );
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
      `SELECT * FROM conversation_entries WHERE conversation_id = ? AND id > ?
       ORDER BY id LIMIT ?`,
    );
    this.entriesOfRunStmt = db.prepare(
      `SELECT * FROM conversation_entries WHERE conversation_id = ? AND id > ? AND run_id = ?
       ORDER BY id LIMIT ?`,
    );
    this.searchStmt = db.prepare(
      `SELECT e.* FROM conversation_entries_fts f
       JOIN conversation_entries e ON e.id = f.rowid
       WHERE conversation_entries_fts MATCH @query AND e.conversation_id = @conversation_id
       ORDER BY f.rank, e.id DESC LIMIT @limit`,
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

  /** True when `runId` names a run that is queued, running or waiting. */
  private active(runId: string): boolean {
    const row = this.runStatusStmt.get(runId) as { status: string } | undefined;
    return row !== undefined && (ACTIVE_STATUSES as readonly string[]).includes(row.status);
  }

  /** See `ConversationsPort.acquire`. `triggerId` is the run's trigger event as stored. */
  acquire(
    key: ConversationKey,
    runId: string,
    triggerId: string,
    connectors: readonly string[],
    now: string,
  ): AcquireResult {
    return this.tx(() => {
      const trigger = this.eventById(triggerId);
      let conv = this.find(key);
      if (conv === undefined) {
        const cursor = trigger === undefined ? this.maxSeq() : trigger.seq - 1;
        const id = Number(this.createStmt.run({ ...key, cursor, now }).lastInsertRowid);
        conv = {
          id,
          connector: key.connector,
          chat_id: key.chat_id,
          cursor,
          summary: null,
          summary_upto: null,
          held_by: null,
          input_tokens: null,
          last_activity: now,
          created_at: now,
        };
      }
      if (conv.held_by === runId) {
        return { status: 'held', conversation: conv };
      }
      if (
        trigger !== undefined &&
        trigger.seq <= conv.cursor &&
        this.belongs(conv, trigger, connectors)
      ) {
        const by = this.entryByEventStmt.get(conv.id, trigger.id) as EntryRow | undefined;
        return { status: 'read', by: by?.run_id ?? null, conversation: conv };
      }
      const previous = conv.held_by;
      if (previous !== null && this.active(previous)) {
        return { status: 'busy', holder: previous, conversation: conv };
      }
      this.holdStmt.run(runId, conv.id);
      const held = { ...conv, held_by: runId };
      return previous === null
        ? { status: 'held', conversation: held }
        : { status: 'held', conversation: held, taken_from: previous };
    });
  }

  private eventById(id: string): EventRecord | undefined {
    const row = this.eventStmt.get(id) as
      (Omit<EventRecord, 'payload'> & { payload: string }) | undefined;
    return row === undefined
      ? undefined
      : { ...row, payload: JSON.parse(row.payload) as JsonValue };
  }

  private maxSeq(): number {
    const row = this.db.prepare('SELECT MAX(seq) AS seq FROM events').get() as {
      seq: number | null;
    };
    return row.seq ?? 0;
  }

  /** Whether `event` is one the conversation reads (the `unreadStmt` conditions). */
  private belongs(
    conv: ConversationRecord,
    event: EventRecord,
    connectors: readonly string[],
  ): boolean {
    if (!(CONVERSATION_EVENT_TYPES as readonly string[]).includes(event.type)) {
      return false;
    }
    const p = event.payload;
    if (p === null || typeof p !== 'object' || Array.isArray(p)) {
      return false;
    }
    if (idText(p.chat_id) !== conv.chat_id) {
      return false;
    }
    return event.source === conv.connector || !connectors.includes(event.source);
  }

  /** Throws unless `runId` holds the conversation; returns it. */
  private held(conversationId: number, runId: string): ConversationRecord {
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
  ): ConversationEntry[] {
    return this.tx(() => this.readUnread(this.held(conversationId, runId), runId, connectors, now));
  }

  private readUnread(
    conv: ConversationRecord,
    runId: string,
    connectors: readonly string[],
    now: string,
  ): ConversationEntry[] {
    const rows = this.unreadStmt.all({
      cursor: conv.cursor,
      chat_id: conv.chat_id,
      connector: conv.connector,
      connectors: JSON.stringify(connectors),
    });
    if (rows.length === 0) {
      return [];
    }
    const out: ConversationEntry[] = [];
    let cursor = conv.cursor;
    for (const row of rows) {
      const event = row as { seq: number; id: string; type: string; ts: string; payload: string };
      cursor = event.seq;
      const entry = this.fromEvent(conv.id, event, runId);
      if (entry !== undefined) {
        out.push(entry);
      }
    }
    this.cursorStmt.run(cursor, conv.id);
    if (out.length > 0) {
      this.activityStmt.run(now, conv.id);
    }
    return out;
  }

  /** Records one chat event; undefined when it is an entry the conversation already has. */
  private fromEvent(
    conversationId: number,
    event: { id: string; type: string; ts: string; payload: string },
    runId: string,
  ): ConversationEntry | undefined {
    const payload = JSON.parse(event.payload) as Record<string, JsonValue>;
    const { text, ...rest } = payload;
    const base = {
      conversation_id: conversationId,
      text: typeof text === 'string' ? text : null,
      content: JSON.stringify(rest),
      raw: null,
      ref: null as string | null,
      event_id: event.id,
      run_id: runId,
      tool_call_id: null,
      ts: event.ts,
    };
    let row: typeof base & { role: ConversationRole; kind: string; message_id: string | null };
    if (event.type === 'chat.message') {
      row = { ...base, role: 'user', kind: 'message', message_id: idText(payload.message_id) };
    } else if (event.type === 'chat.reply') {
      // `message_id` is the question's (a bot message); the answer's own id, if typed, is ours.
      row = { ...base, role: 'user', kind: 'reply', message_id: idText(payload.answer_message_id) };
    } else {
      const ref = typeof payload.ref === 'string' ? payload.ref : null;
      if (ref !== null && this.entryByRefStmt.get(conversationId, ref) !== undefined) {
        return undefined; // what a runner appended and then sent, maybe in parts
      }
      row = { ...base, role: 'daemon', kind: 'sent', ref, message_id: idText(payload.message_id) };
    }
    const info = this.insertEntryStmt.run(row);
    if (info.changes === 0) {
      return undefined;
    }
    return rowToEntry(this.entryByIdStmt.get(Number(info.lastInsertRowid)));
  }

  /** See `ConversationsPort.append`. */
  append(
    conversationId: number,
    runId: string,
    entry: NewConversationEntry,
    now: string,
  ): ConversationEntry {
    return this.tx(() => {
      this.held(conversationId, runId);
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
        ts: now,
      };
      const info = this.insertEntryStmt.run(row);
      if (info.changes === 1) {
        this.activityStmt.run(now, conversationId);
        return rowToEntry(this.entryByIdStmt.get(Number(info.lastInsertRowid)));
      }
      const existing =
        (row.message_id === null
          ? undefined
          : this.entryByMessageStmt.get(conversationId, row.message_id)) ??
        (row.ref === null || row.event_id !== null
          ? undefined
          : this.entryByRefStmt.get(conversationId, row.ref)) ??
        (row.event_id === null
          ? undefined
          : this.entryByEventStmt.get(conversationId, row.event_id)) ??
        (row.tool_call_id === null
          ? undefined
          : this.entryByToolStmt.get(conversationId, row.tool_call_id, row.kind));
      if (existing === undefined) {
        throw new Error('conversation entry neither inserted nor found');
      }
      return rowToEntry(existing);
    });
  }

  /** See `ConversationsPort.release`. */
  release(
    conversationId: number,
    runId: string,
    connectors: readonly string[],
    now: string,
    force: boolean,
  ): ReleaseResult {
    return this.tx(() => {
      const conv = this.getById(conversationId);
      if (conv?.held_by !== runId) {
        return { released: true };
      }
      if (!force) {
        const entries = this.readUnread(conv, runId, connectors, now);
        if (entries.some((e) => e.role === 'user')) {
          return { released: false, entries };
        }
      }
      this.holdStmt.run(null, conversationId);
      return { released: true };
    });
  }

  entries(conversationId: number, filter: EntryFilter = {}): ConversationEntry[] {
    const limit = Math.min(Math.max(filter.limit ?? 1000, 1), 5000);
    const after = filter.after ?? 0;
    const rows =
      filter.run_id === undefined
        ? this.entriesStmt.all(conversationId, after, limit)
        : this.entriesOfRunStmt.all(conversationId, after, filter.run_id, limit);
    return rows.map(rowToEntry);
  }

  /** See `ConversationsPort.search`. Capped at 50; default 10. */
  search(conversationId: number, query: string, limit = 10): ConversationEntry[] {
    const q = ftsQuery(query);
    if (q === undefined) {
      return [];
    }
    return this.searchStmt
      .all({ query: q, conversation_id: conversationId, limit: Math.min(Math.max(limit, 1), 50) })
      .map(rowToEntry);
  }

  /** The rolling summary and the last entry it covers; no hold check (the API's own). */
  setSummary(conversationId: number, summary: string | null, upto: number | null): void {
    this.summaryStmt.run(summary, upto, conversationId);
  }

  /** Holder-checked `setSummary`, for the port. */
  setSummaryAs(
    conversationId: number,
    runId: string,
    summary: string | null,
    upto: number | null,
  ): void {
    this.tx(() => {
      this.held(conversationId, runId);
      this.setSummary(conversationId, summary, upto);
    });
  }

  setInputTokensAs(conversationId: number, runId: string, tokens: number): void {
    this.tx(() => {
      this.held(conversationId, runId);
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
  const runId = run.id;
  return {
    acquire: (key) =>
      store.acquire(
        { connector: key.connector, chat_id: key.chat_id },
        runId,
        run.event_id,
        opts.connectorNames(),
        opts.now(),
      ),
    catchUp: (id) => store.catchUp(id, runId, opts.connectorNames(), opts.now()),
    append: (id, entry) => store.append(id, runId, entry, opts.now()),
    release: (id, o) =>
      store.release(id, runId, opts.connectorNames(), opts.now(), o?.force === true),
    get: (id) => store.getById(id),
    entries: (id, filter) => store.entries(id, filter),
    search: (id, query, o) => store.search(id, query, o?.limit),
    setSummary: (id, summary, upto) => {
      store.setSummaryAs(id, runId, summary, upto);
    },
    setInputTokens: (id, tokens) => {
      store.setInputTokensAs(id, runId, tokens);
    },
  };
}
