/**
 * What both backends share about posting: the `ref` store that makes `send` and `ask`
 * idempotent, the delivery of a split message part by part, and the `chat.sent` event.
 *
 * Order per part: post, remember the ref's progress in the core, emit `chat.sent`. A
 * crash after the post and before the ref is stored is the window a retry can post
 * again in (Telegram; Matrix reuses the transaction id). A crash after the ref is stored
 * loses at most the `chat.sent`, which the retry with the same ref emits again under the
 * same `dedup_key`.
 */
import type { JsonValue } from '@247-agent/connector-sdk';

import type { CoreLike } from './bot.js';
import type { ChatSentPayload } from './types.js';

/** State key of the remembered refs: ref → `SentRef`. */
export const STATE_REFS = 'refs';
/** Refs remembered, newest kept; a repeat older than this many sends posts again. */
export const REF_LIMIT = 500;

export type MessageId = number | string;

/** What a ref remembers: enough to answer a repeat and to resume a split message. */
export interface SentRef {
  op: 'send' | 'ask';
  chat_id: string;
  /** The parts posted so far, in order. */
  message_ids: MessageId[];
  parts: number;
  /** The question's options (`ask`); null for `send`. */
  options: string[] | null;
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
}

export class Outbox {
  private refs: Map<string, SentRef> | undefined;
  private loading: Promise<Map<string, SentRef>> | undefined;
  /** The tail of the calls per ref, so a second call with a ref waits for the first. */
  private readonly inFlight = new Map<string, Promise<void>>();
  /** Writes of `refs` in order, so an older snapshot never lands after a newer one. */
  private writes: Promise<void> = Promise.resolve();

  constructor(
    private readonly core: CoreLike,
    private readonly log: (line: string) => void,
    private readonly emitSent: boolean,
    private readonly limit = REF_LIMIT,
  ) {}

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
   * Posts the parts `stored` does not have yet, remembering each as it goes out, and
   * emits `chat.sent` for every part, again for those posted before (the core drops the
   * duplicates). Without a ref, a failure after a part went out is final: a retry would
   * post that part twice.
   */
  async deliver(
    m: Outgoing,
    stored: SentRef | undefined,
    post: (text: string, index: number) => Promise<MessageId>,
  ): Promise<{ chat_id: string; message_ids: MessageId[] }> {
    if (m.parts.length === 0) {
      throw new Error('text is only whitespace');
    }
    const chat_id = stored?.chat_id ?? m.chat_id;
    const ids = [...(stored?.message_ids ?? [])];
    const at = stored?.at ?? new Date().toISOString();
    const out = { ...m, chat_id };
    // Only when the text splits as it did: a split that changed (an upgrade between the
    // attempts) would put the wrong text on the event.
    if (stored === undefined || stored.parts === m.parts.length) {
      for (const [i, id] of ids.entries()) {
        await this.emit(out, id, i, at);
      }
    }
    for (let i = ids.length; i < m.parts.length; i++) {
      let id: MessageId;
      try {
        id = await post(m.parts[i] ?? '', i);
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

  /** The refs in state, oldest first, read once per process. */
  private load(): Promise<Map<string, SentRef>> {
    if (this.refs !== undefined) {
      return Promise.resolve(this.refs);
    }
    this.loading ??= this.core.getState(STATE_REFS).then(
      (stored) => {
        const entries =
          stored !== null && typeof stored === 'object' && !Array.isArray(stored)
            ? Object.entries(stored as Record<string, SentRef>)
            : [];
        entries.sort(([, a], [, b]) => a.at.localeCompare(b.at));
        this.refs = new Map(entries);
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
