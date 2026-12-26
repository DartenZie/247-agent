/**
 * What every chat connector shares about posting: the `ref` store that makes `send` and `ask`
 * idempotent, the delivery of a split message part by part, and the `chat.sent` event.
 *
 * Order per part: post, remember the ref's progress in the core, emit `chat.sent`. A
 * crash after the post and before the ref is stored is the window a retry can post
 * again in, unless the service drops a repeated idempotency key. A crash after the ref is stored
 * loses at most the `chat.sent`, which the retry with the same ref emits again under the
 * same `dedup_key`.
 *
 * A ref also remembers a hash of what it sent (`sentHash`: the parts as split, the chat,
 * the options, every field `chat.sent` carries), never the text. A repeat with the same
 * hash resumes and re-emits; a repeat with another hash never posts a part of a second
 * text next to the first one's.
 */
import { createHash } from 'node:crypto';

import type { JsonValue } from '@247-agent/connector-sdk';

import type { ChatSentPayload, CoreLike, MessageId } from './types.js';

/** State key of the remembered refs: ref → `SentRef`. */
export const STATE_REFS = 'refs';
/** Refs remembered, newest kept; a repeat older than this many sends posts again. */
export const REF_LIMIT = 500;
/** Attempts per part when the backend rate-limits it (the first included). */
export const RATE_LIMIT_ATTEMPTS = 4;
/**
 * The most an op waits on rate limits in all, so it ends well inside the core's default
 * 60 s per call; a longer `retry_after` fails the op at once.
 */
export const RATE_LIMIT_BUDGET_MS = 20_000;

/** What a ref remembers: enough to answer a repeat and to resume a split message. */
export interface SentRef {
  op: 'send' | 'ask';
  chat_id: string;
  /** The parts posted so far, in order. */
  message_ids: MessageId[];
  parts: number;
  /** The question's options (`ask`); null for `send`. */
  options: string[] | null;
  /** `sentHash` of the message the ref was first used for. */
  hash: string;
  /** When the first part went out. */
  at: string;
  [key: string]: JsonValue;
}

/** One outgoing message as `chat.sent` describes it, before it has ids. */
export interface Outgoing {
  kind: 'message' | 'question';
  ref: string | undefined;
  chat_id: string;
  /** The text of each part, in order; one element unless the message was split. */
  parts: string[];
  options: string[] | null;
  tap_only: boolean;
  correlation_id: string | undefined;
  reply_to: MessageId | undefined;
  parse_mode: string | undefined;
}

/** What to do with a call whose ref is known. */
export type Repeat =
  /** Nothing stored: post. */
  | 'new'
  /** The same message: post what is missing, re-emit what was posted. */
  | 'same'
  /** Another message under a ref whose message is complete: return it, do nothing. */
  | 'other';

/** Seconds-to-wait of a rate-limit error, in ms; undefined for any other error. */
export type RateLimitWait = (err: unknown) => number | undefined;

export interface OutboxOptions {
  limit?: number;
  sleep?: (ms: number) => Promise<void>;
}

export class Outbox {
  private refs: Map<string, SentRef> | undefined;
  private loading: Promise<Map<string, SentRef>> | undefined;
  /** The tail of the calls per ref, so a second call with a ref waits for the first. */
  private readonly inFlight = new Map<string, Promise<void>>();
  /** Writes of `refs` in order, so an older snapshot never lands after a newer one. */
  private writes: Promise<void> = Promise.resolve();
  private readonly limit: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    private readonly core: CoreLike,
    private readonly log: (line: string) => void,
    private readonly emitSent: boolean,
    opts: OutboxOptions = {},
  ) {
    this.limit = opts.limit ?? REF_LIMIT;
    this.sleep =
      opts.sleep ??
      ((ms) =>
        new Promise((resolve) => {
          setTimeout(resolve, ms);
        }));
  }

  /**
   * Runs `fn` with what `ref` remembers, one call per ref at a time; without a ref, at
   * once with nothing. A ref another op used is refused before anything is posted.
   */
  async once<T>(
    ref: string | undefined,
    op: SentRef['op'],
    fn: (stored: SentRef | undefined) => Promise<T>,
  ): Promise<T> {
    if (ref === undefined) {
      return fn(undefined);
    }
    const prev = this.inFlight.get(ref) ?? Promise.resolve();
    const run = prev.then(async () => {
      const stored = (await this.load()).get(ref);
      if (stored !== undefined && stored.op !== op) {
        throw new Error(`ref "${ref}" was used by ${stored.op}`);
      }
      return fn(stored);
    });
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.inFlight.set(ref, tail);
    void tail.then(() => {
      if (this.inFlight.get(ref) === tail) {
        this.inFlight.delete(ref);
      }
    });
    return run;
  }

  /**
   * How to treat `m` given what its ref stored. A different message under a ref whose
   * first message is incomplete is refused, without `cause` so it is never transient:
   * posting on would put parts of two texts in the chat.
   */
  repeat(stored: SentRef | undefined, m: Outgoing): Repeat {
    if (stored === undefined) {
      return 'new';
    }
    if (stored.hash === sentHash(m)) {
      return 'same';
    }
    const ref = m.ref ?? '';
    if (stored.message_ids.length < stored.parts) {
      throw new Error(
        `ref "${ref}" names a message of which ${String(stored.message_ids.length)} of ` +
          `${String(stored.parts)} parts were posted, and this call sends another one; ` +
          'nothing was posted',
      );
    }
    this.log(
      `chat: ref "${ref}" was repeated with another message; returning the first result, posting nothing`,
    );
    return 'other';
  }

  /**
   * Posts once more after each wait the service asks for (`rateLimit`), within
   * `RATE_LIMIT_ATTEMPTS`; `spent` counts the op's waits toward `RATE_LIMIT_BUDGET_MS`.
   */
  async patiently<T>(
    post: () => Promise<T>,
    rateLimit: RateLimitWait,
    what: string,
    spent: { ms: number } = { ms: 0 },
  ): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await post();
      } catch (err) {
        const wait = rateLimit(err);
        if (
          wait === undefined ||
          attempt >= RATE_LIMIT_ATTEMPTS ||
          spent.ms + wait > RATE_LIMIT_BUDGET_MS
        ) {
          throw err;
        }
        spent.ms += wait;
        this.log(`chat: ${what} rate-limited; posting it again in ${String(wait)} ms`);
        await this.sleep(wait);
      }
    }
  }

  /**
   * Posts the parts `stored` does not have yet, remembering each as it goes out, and
   * emits `chat.sent` for every part, again for those posted before (the core drops the
   * duplicates). A part the backend rate-limits is posted again after the wait it asks
   * for (`rateLimit`), within `RATE_LIMIT_ATTEMPTS` and `RATE_LIMIT_BUDGET_MS`. Without
   * a ref, any other failure after a part went out is final: a retry would post that
   * part twice.
   */
  async deliver(
    m: Outgoing,
    stored: SentRef | undefined,
    post: (text: string, index: number) => Promise<MessageId>,
    rateLimit: RateLimitWait,
  ): Promise<{ chat_id: string; message_ids: MessageId[] }> {
    if (m.parts.length === 0) {
      throw new Error('text is only whitespace');
    }
    const repeat = this.repeat(stored, m);
    if (stored !== undefined && repeat === 'other') {
      return { chat_id: stored.chat_id, message_ids: [...stored.message_ids] };
    }
    const chat_id = stored?.chat_id ?? m.chat_id;
    const ids = [...(stored?.message_ids ?? [])];
    const at = stored?.at ?? new Date().toISOString();
    const hash = sentHash(m);
    const out = { ...m, chat_id };
    for (const [i, id] of ids.entries()) {
      await this.emit(out, id, i, at);
    }
    const spent = { ms: 0 };
    for (let i = ids.length; i < m.parts.length; i++) {
      let id: MessageId;
      try {
        id = await this.patiently(
          () => post(m.parts[i] ?? '', i),
          rateLimit,
          `part ${String(i + 1)} of ${String(m.parts.length)}`,
          spent,
        );
      } catch (err) {
        if (i > 0 && m.ref === undefined) {
          // No `cause`: `isTransient` follows the chain, and a retry would repeat part 1.
          // eslint-disable-next-line preserve-caught-error
          throw new Error(
            `posted ${String(i)} of ${String(m.parts.length)} parts, then: ${errorText(err)}`,
          );
        }
        throw err;
      }
      ids.push(id);
      if (m.ref !== undefined) {
        await this.remember(m.ref, {
          op: 'send',
          chat_id,
          message_ids: ids,
          parts: m.parts.length,
          options: null,
          hash,
          at,
        });
      }
      await this.emit(out, id, i, at);
    }
    return { chat_id, message_ids: ids };
  }

  /**
   * Stores what `ref` did. A failure is logged, not thrown: the message is out, and
   * failing the call would make a retry post it again.
   */
  async remember(ref: string, record: SentRef): Promise<void> {
    const refs = await this.load();
    refs.delete(ref);
    refs.set(ref, { ...record, message_ids: [...record.message_ids] });
    for (const oldest of refs.keys()) {
      if (refs.size <= this.limit) {
        break;
      }
      refs.delete(oldest);
    }
    const snapshot = Object.fromEntries(refs);
    const write = this.writes.then(() => this.core.putState(STATE_REFS, snapshot));
    this.writes = write.catch(() => undefined);
    try {
      await write;
    } catch (err) {
      this.log(`chat: could not store ref "${ref}": ${errorText(err)}`);
    }
  }

  /**
   * Emits `chat.sent` for part `index` of `m`, when `emit_sent` is on. A failure is
   * logged, never thrown: the message is already in the chat.
   */
  async emit(m: Outgoing, messageId: MessageId, index: number, date: string): Promise<void> {
    if (!this.emitSent) {
      return;
    }
    const payload: ChatSentPayload = {
      kind: m.kind,
      text: m.parts[index] ?? '',
      message_id: messageId,
      chat_id: m.chat_id,
      options: m.options,
      tap_only: m.tap_only,
      correlation_id: m.correlation_id ?? null,
      ref: m.ref ?? null,
      reply_to: index === 0 ? (m.reply_to ?? null) : null,
      part: index + 1,
      parts: m.parts.length,
      date,
    };
    try {
      await this.core.emitEvent({
        type: 'chat.sent',
        ...(m.correlation_id === undefined ? {} : { correlation_id: m.correlation_id }),
        dedup_key: `chat:sent:${m.chat_id}:${String(messageId)}`,
        payload: payload as JsonValue,
      });
    } catch (err) {
      this.log(
        `chat: could not emit chat.sent for message ${String(messageId)}: ${errorText(err)}`,
      );
    }
  }

  /**
   * The refs in state, oldest first, read once per process. An entry that is not a
   * `SentRef` is dropped with a log line, so it cannot fail every call with a ref.
   */
  private load(): Promise<Map<string, SentRef>> {
    if (this.refs !== undefined) {
      return Promise.resolve(this.refs);
    }
    this.loading ??= this.core.getState(STATE_REFS).then(
      (stored) => {
        const entries =
          stored !== null && typeof stored === 'object' && !Array.isArray(stored)
            ? Object.entries(stored)
            : [];
        const valid: [string, SentRef][] = [];
        for (const [ref, value] of entries) {
          if (isSentRef(value)) {
            valid.push([ref, value]);
          } else {
            this.log(`chat: dropping the malformed entry for ref "${ref}" in state refs`);
          }
        }
        valid.sort(([, a], [, b]) => a.at.localeCompare(b.at));
        this.refs = new Map(valid);
        return this.refs;
      },
      (err: unknown) => {
        this.loading = undefined;
        throw err;
      },
    );
    return this.loading;
  }
}

/**
 * A digest of everything a message's `chat.sent` events say but its ids and date: the
 * parts as split (so a changed split limit counts as another message), the chat, the
 * options, `tap_only`, the correlation id, `reply_to` and the parse mode.
 */
export function sentHash(m: Outgoing): string {
  const what = [
    m.kind,
    m.chat_id,
    m.parts,
    m.options,
    m.tap_only,
    m.correlation_id ?? null,
    m.reply_to ?? null,
    m.parse_mode ?? null,
  ];
  return createHash('sha256').update(JSON.stringify(what)).digest('hex');
}

function isSentRef(v: unknown): v is SentRef {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) {
    return false;
  }
  const r = v as Record<string, unknown>;
  return (
    (r.op === 'send' || r.op === 'ask') &&
    typeof r.chat_id === 'string' &&
    Array.isArray(r.message_ids) &&
    r.message_ids.every((id) => typeof id === 'number' || typeof id === 'string') &&
    Number.isInteger(r.parts) &&
    (r.options === null ||
      (Array.isArray(r.options) && r.options.every((o) => typeof o === 'string'))) &&
    typeof r.hash === 'string' &&
    typeof r.at === 'string'
  );
}

/** The first part's id: what `send` returns as `message_id`. */
export function firstId(ids: readonly MessageId[]): MessageId {
  const [first] = ids;
  if (first === undefined) {
    throw new Error('no part was posted');
  }
  return first;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
