/**
 * The Matrix backend: the same `send`, `ask`, `typing`, `questions` and `answer` ops and the
 * same `chat.message`, `chat.reply` and `chat.sent` events as the Telegram bot, over the
 * Client-Server API.
 *
 * Matrix has no inline buttons, so `ask` lists the options with a keycap each (1️⃣ 2️⃣ …)
 * and reacts to its own question with those keycaps: tapping one is the answer. A reply to
 * the question naming an option (its text, its number or its keycap) answers too.
 *
 * All state lives in the core so a restart neither replays the timeline nor forgets which
 * question a reaction belongs to: `since` (the `/sync` token) and `pending` (question event
 * id → correlation id and options). Encrypted rooms are not supported: the bot sees only
 * `m.room.encrypted` there, which it reports once per room and otherwise ignores.
 */
import { createHash, randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

import { TransientError, type JsonValue } from '@247-agent/connector-sdk';

import {
  answeredBefore,
  answerResult,
  checkAnswer,
  findByRef,
  isOpen,
  keptText,
  openQuestions,
  recordedFor,
  replyDedupKey,
  tookReply,
  type AnswerArgs,
  type AnswerResult,
  type QuestionState,
} from '../shared/answers.js';
import { allowedChats, mayAnswer } from '../shared/config.js';
import { matchNumbered } from '../shared/options.js';
import { firstId, Outbox, sentHash, type Outgoing } from '../shared/outbox.js';
import { jsonBytes, splitText } from '../shared/split.js';
import {
  coreUnreachable,
  errorText,
  loadPendingState,
  savePendingState,
  STATE_PENDING,
} from '../shared/state.js';
import type {
  AskArgs,
  Bot,
  ChatMessagePayload,
  ChatReplyPayload,
  CloseArgs,
  CoreLike,
  From,
  QuestionList,
  QuestionsArgs,
  SendArgs,
  SentMessage,
  SentText,
  TypingArgs,
} from '../shared/types.js';
import type { MatrixConfig } from './config.js';
import { MatrixError, seg, type MatrixApi } from './matrix.js';

export const STATE_SINCE = 'since';
export { STATE_PENDING };

/** Reaction keys for options 1..10, in order. */
export const OPTION_KEYS = ['1️⃣', '2️⃣', '3️⃣', '4️⃣', '5️⃣', '6️⃣', '7️⃣', '8️⃣', '9️⃣', '🔟'];
/** `OPTION_KEYS` without the variation selector, for matching what clients send. */
const OPTION_KEYS_NORMALIZED = OPTION_KEYS.map(normalizeKey);

const BACKOFF_MIN_MS = 1000;
const BACKOFF_MAX_MS = 30_000;
/** A poison event is skipped after this many failed attempts. */
const MAX_EVENT_ATTEMPTS = 3;
const TIMELINE_LIMIT = 50;
/** Events per `/messages` page when filling the gap a limited timeline left. */
const GAP_PAGE_LIMIT = 100;
/** Pages fetched for one gap at most; a longer gap keeps only its newest part. */
const GAP_MAX_PAGES = 20;
/** A whole event may be 65,536 bytes of JSON; Synapse refuses more with `M_TOO_LARGE`. */
const MATRIX_EVENT_LIMIT = 65_536;
/**
 * Left for what the homeserver adds around the content: room, sender, ids, depth,
 * hashes, signatures, prev and auth events. Synapse adds about 1 KiB in a small room;
 * prev events grow it in a busy one.
 */
const ENVELOPE_MARGIN = 4096;
/** Left for the content around the body: `msgtype` and a reply relation with its event id. */
const CONTENT_MARGIN = 256;
/**
 * A message's text limit, measured as its JSON string (`jsonBytes`): the event fits
 * whenever the text does.
 */
export const MATRIX_TEXT_LIMIT = MATRIX_EVENT_LIMIT - ENVELOPE_MARGIN - CONTENT_MARGIN;
/** How long one `typing` call shows the indicator, as on Telegram. */
const TYPING_MS = 5000;
/** The event types the bot reads, for the sync filter and for `/messages`. */
const EVENT_TYPES = ['m.room.message', 'm.reaction', 'm.room.encrypted'];

export interface MxEvent {
  type: string;
  event_id: string;
  sender: string;
  origin_server_ts: number;
  content: Record<string, unknown>;
}

export interface MxSync {
  next_batch: string;
  rooms?: {
    join?: Record<
      string,
      { timeline?: { events?: MxEvent[]; limited?: boolean; prev_batch?: string } } | undefined
    >;
  };
}

type Pending = QuestionState;

/** Question event id → the open question. */
type PendingMap = Record<string, Pending>;

interface Relation {
  rel_type?: string;
  event_id?: string;
  key?: string;
  /** On a thread relation: `m.in_reply_to` is only the fallback for thread-unaware clients. */
  is_falling_back?: boolean;
  'm.in_reply_to'?: { event_id?: string };
}

export class MatrixBot implements Bot {
  private me = '';
  /** Configured alias or id → room id, filled by `init`. */
  private readonly rooms = new Map<string, string>();
  private readonly allowed = new Set<string>();
  private since: string | undefined;
  private sinceLoaded = false;
  private stopped = false;
  /** Events of the batch being handled, so a retried batch does not handle one twice. */
  private readonly handled = new Set<string>();
  private failing: { event_id: string; attempts: number } | undefined;
  /** The gap whose fetch keeps failing (room and `since`), and how often it failed. */
  private gapFailing: { key: string; attempts: number } | undefined;
  private readonly names = new Map<string, string>();
  private readonly warnedEncrypted = new Set<string>();
  /** Serialises read-modify-write of `pending` between `ask` and the sync loop. */
  private pendingLock: Promise<void> = Promise.resolve();
  private readonly outbox: Outbox;
  /** Room → when the typing indicator the bot set there runs out (ms since the epoch). */
  private readonly typingUntil = new Map<string, number>();

  constructor(
    private readonly config: MatrixConfig,
    private readonly api: MatrixApi,
    private readonly core: CoreLike,
    private readonly log: (line: string) => void,
    private readonly sleepFn: (ms: number) => Promise<void> = (ms) => sleep(ms),
  ) {
    this.outbox = new Outbox(core, log, config.emit_sent, { sleep: sleepFn });
  }

  /**
   * Who the bot is, and joins every configured room (a no-op when already joined), which
   * also resolves aliases. Throws on a bad token or a room the bot cannot join.
   */
  async init(): Promise<string> {
    const who = await this.api.call<{ user_id: string }>('GET', '/account/whoami');
    this.me = who.user_id;
    for (const room of allowedChats(this.config)) {
      const joined = await this.api.call<{ room_id: string }>('POST', `/join/${seg(room)}`, {
        body: {},
      });
      this.rooms.set(room, joined.room_id);
      this.rooms.set(joined.room_id, joined.room_id);
      this.allowed.add(joined.room_id);
    }
    return this.me;
  }

  /**
   * Posts a message; `reply_to` (an event id) quotes an earlier message of the same room.
   * Plain text over `MATRIX_TEXT_LIMIT` goes out in parts (`split.ts`), only the first
   * quoting; text with a `parse_mode` is never split. With a `ref`, each part's
   * transaction id derives from it.
   */
  async send(args: SendArgs): Promise<SentText> {
    const room = this.targetRoom(args.chat_id);
    const replyTo = replyTarget(args.reply_to);
    const parts =
      args.parse_mode === undefined
        ? splitText(args.text, MATRIX_TEXT_LIMIT, jsonBytes)
        : [args.text];
    const out = await this.outbox.once(args.ref, 'send', (stored) =>
      this.outbox.deliver(
        {
          kind: 'message',
          ref: args.ref,
          chat_id: room,
          parts,
          options: null,
          tap_only: false,
          correlation_id: args.correlation_id,
          reply_to: replyTo,
          parse_mode: args.parse_mode,
        },
        stored,
        async (text, i) => {
          const target = room;
          const content = messageContent(text, args.parse_mode, 'm.text');
          if (replyTo !== undefined && i === 0) {
            content['m.relates_to'] = { 'm.in_reply_to': { event_id: replyTo } };
          }
          const eventId = await this.sendEvent(
            target,
            'm.room.message',
            content,
            refTxn(args.ref, `p${String(i)}`),
          );
          await this.stopTyping(target);
          return eventId;
        },
        (err) => (err instanceof MatrixError && err.status === 429 ? err.retryAfterMs : undefined),
      ),
    );
    return { message_id: firstId(out.message_ids), ...out };
  }

  /**
   * Shows "typing…" in the room for five seconds; the bot's next message through `send`
   * or `ask` clears it, as on Telegram.
   */
  async typing(args: TypingArgs): Promise<{ chat_id: string }> {
    const room = this.targetRoom(args.chat_id);
    await this.api.call('PUT', `/rooms/${seg(room)}/typing/${seg(this.me)}`, {
      body: { typing: true, timeout: TYPING_MS },
    });
    this.typingUntil.set(room, Date.now() + TYPING_MS);
    return { chat_id: room };
  }

  /**
   * Posts a question listing the options with a keycap each, reacts to it with those keycaps
   * and remembers it in state, so a tap on a keycap (or a reply naming an option) becomes
   * a `chat.reply` carrying `correlation_id`.
   */
  async ask(args: AskArgs): Promise<SentMessage & { options: string[] }> {
    const room = this.targetRoom(args.chat_id);
    const options = (args.options ?? this.config.ask_options).map((o) => o.trim());
    if (options.length === 0 || options.some((o) => o === '')) {
      throw new Error('ask: options must be non-empty strings');
    }
    if (options.length > OPTION_KEYS.length) {
      throw new Error(`ask: Matrix questions take at most ${String(OPTION_KEYS.length)} options`);
    }
    const replyTo = replyTarget(args.reply_to);
    const tap_only = args.tap_only === true;
    return this.outbox.once(args.ref, 'ask', async (stored) => {
      const question: Outgoing = {
        kind: 'question',
        ref: args.ref,
        chat_id: room,
        parts: [args.text],
        options,
        tap_only,
        correlation_id: args.correlation_id,
        reply_to: replyTo,
        parse_mode: args.parse_mode,
      };
      const repeat = this.outbox.repeat(stored, question);
      if (stored === undefined || repeat === 'new') {
        return this.postQuestion(room, args, options, tap_only, question);
      }
      const first = firstId(stored.message_ids) as string;
      if (repeat === 'same') {
        await this.outbox.emit(question, first, 0, stored.at);
        // A crash may have come before the keycaps; their transaction ids make adding them
        // again a no-op for those that are there.
        const open = await this.withPending((pending) => Promise.resolve(pending[first]));
        if (open !== undefined && open.answered === undefined) {
          await this.addKeycaps(room, first, options.length, args.ref);
        }
      }
      return { message_id: first, chat_id: stored.chat_id, options: stored.options ?? [] };
    });
  }

  /** `ask` past the ref check: posts, stores the question, emits, then adds the keycaps. */
  private async postQuestion(
    room: string,
    args: AskArgs,
    options: string[],
    tap_only: boolean,
    question: Outgoing,
  ): Promise<SentMessage & { options: string[] }> {
    const at = new Date().toISOString();
    const listing = options.map((o, i) => `${OPTION_KEYS[i] ?? ''} ${o}`).join('\n');
    const hint = 'React with an option, or reply with its text.';
    const plain = `${args.text}\n\n${listing}\n${hint}`;
    const content: Record<string, unknown> =
      args.parse_mode === 'HTML'
        ? {
            msgtype: 'm.text',
            body: `${stripTags(args.text)}\n\n${listing}\n${hint}`,
            format: 'org.matrix.custom.html',
            formatted_body: `${args.text}<br><br>${options
              .map((o, i) => `${OPTION_KEYS[i] ?? ''} ${escapeHtml(o)}`)
              .join('<br>')}<br><i>${hint}</i>`,
          }
        : { msgtype: 'm.text', body: plain };
    if (question.reply_to !== undefined) {
      content['m.relates_to'] = { 'm.in_reply_to': { event_id: question.reply_to } };
    }
    const eventId = await this.sendEvent(room, 'm.room.message', content, refTxn(args.ref, 'p0'));
    await this.stopTyping(room);
    // Inside the lock, so an answer the sync loop handles comes after this chat.sent.
    await this.withPending(async (pending) => {
      pending[eventId] = {
        correlation_id: args.correlation_id ?? null,
        options,
        chat_id: room,
        tap_only,
        asked_at: at,
        text: keptText(args.text),
        ...(args.question_id === undefined ? {} : { question_id: args.question_id }),
      };
      await this.savePending(pending);
      if (args.ref !== undefined) {
        await this.outbox.remember(args.ref, {
          op: 'ask',
          chat_id: room,
          message_ids: [eventId],
          parts: 1,
          options,
          hash: sentHash(question),
          at,
        });
      }
      await this.outbox.emit(question, eventId, 0, at);
    });
    await this.addKeycaps(room, eventId, options.length, args.ref);
    return { message_id: eventId, chat_id: room, options };
  }

  /** Reacts to the question with its keycaps; best effort, ref-derived ids with a ref. */
  private async addKeycaps(
    room: string,
    eventId: string,
    count: number,
    ref: string | undefined,
  ): Promise<void> {
    for (const [i, key] of OPTION_KEYS.slice(0, count).entries()) {
      try {
        await this.sendEvent(
          room,
          'm.reaction',
          { 'm.relates_to': { rel_type: 'm.annotation', event_id: eventId, key } },
          refTxn(ref, `r${String(i)}`),
        );
      } catch (err) {
        this.log(`chat: could not add the ${key} reaction: ${errorText(err)}`);
      }
    }
  }

  /** The room's open questions, oldest first: what a reaction or the `answer` op can still answer. */
  async questions(args: QuestionsArgs): Promise<QuestionList> {
    const room = this.targetRoom(args.chat_id);
    const questions = await this.withPending((pending) =>
      Promise.resolve(openQuestions(pending, room, (key) => key)),
    );
    return { chat_id: room, questions };
  }

  /**
   * Answers an open question on behalf of `args.from`, as a reaction with `args.option`
   * would: the first answer wins, `approvers` applies, a tap-only question is refused, the
   * bot confirms in the room, and `chat.reply` is emitted. A repeated `ref` returns the first
   * outcome and answers nothing (`answers.ts`).
   */
  async answer(args: AnswerArgs): Promise<AnswerResult> {
    const room = this.targetRoom(args.chat_id);
    const done = await this.withPending(async (pending) => {
      const known = findByRef(pending, args.ref);
      if (known !== undefined) {
        const [key, question] = known;
        const took = await this.settle(pending, key, question);
        return { result: answerResult(key, question), key, took };
      }
      const key = String(args.message_id);
      const question = pending[key];
      const choice = checkAnswer(question, room, args, (u) => mayAnswer(this.config, u));
      if (question === undefined) {
        throw new Error('unreachable: checkAnswer passed without a question');
      }
      const answered = {
        ref: args.ref ?? null,
        choice,
        from: args.from,
        answer_message_id: args.answer_message_id ?? null,
        at: new Date().toISOString(),
        emitted: false,
      };
      try {
        question.answered = answered;
        await this.savePending(pending);
      } catch (err) {
        throw new TransientError(`could not record the answer: ${errorText(err)}`, { cause: err });
      }
      const took = await this.settle(pending, key, question);
      return { result: answerResult(key, { ...question, answered }), key, took };
    });
    if (!done.took) {
      throw answeredBefore(done.key);
    }
    await this.confirmAnswer(done.key);
    return done.result;
  }

  /**
   * Closes the open question with `question_id`, answered in another chat: reactions no
   * longer answer it and `text` is posted in reply. The keycaps stay, as after a tap.
   */
  async close(args: CloseArgs): Promise<{ closed: number }> {
    const closed = await this.withPending(async (pending) => {
      const found = Object.entries(pending).filter(
        ([, q]) => q.question_id === args.question_id && isOpen(q),
      );
      for (const [key] of found) {
        // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
        delete pending[key];
      }
      if (found.length > 0) {
        await this.savePending(pending);
      }
      return found;
    });
    for (const [key, q] of closed) {
      if (args.text !== undefined) {
        await this.confirm(q.chat_id, key, args.text);
      }
    }
    return { closed: closed.length };
  }

  /**
   * Posts the confirmation of an answer the `answer` op recorded on question `key`, unless
   * it was posted already (`confirmed`); then marks it posted. Its transaction id derives
   * from the op's `ref`, so a stop between the post and the mark does not post it twice
   * while the homeserver remembers the id. A failed post leaves it for the repeat or the
   * next reaction or reply. The keycap reactions stay, as after a tap.
   */
  private async confirmAnswer(key: string): Promise<void> {
    const due = await this.withPending((pending) => {
      const q = pending[key];
      return Promise.resolve(
        q?.answered === undefined || q.answered.confirmed === true || !q.answered.emitted
          ? undefined
          : { room: q.chat_id, answered: q.answered },
      );
    });
    if (due === undefined) {
      return;
    }
    const posted = await this.confirm(
      due.room,
      key,
      recordedFor(due.answered.choice, due.answered.from),
      refTxn(due.answered.ref ?? undefined, 'c'),
    );
    if (!posted) {
      return;
    }
    await this.withPending(async (pending) => {
      const answered = pending[key]?.answered;
      if (answered !== undefined) {
        answered.confirmed = true;
        try {
          await this.savePending(pending);
        } catch (err) {
          this.log(`chat: could not store that the answer was confirmed: ${errorText(err)}`);
        }
      }
    });
  }

  /**
   * Emits the `chat.reply` of an answer the `answer` op recorded on `question`, unless it
   * went out already; true when it emitted it now. A failure is transient: the answer is
   * recorded, so a repeat emits it under the same `dedup_key`.
   */
  private async settle(
    pending: PendingMap,
    questionId: string,
    question: Pending,
  ): Promise<boolean> {
    const answered = question.answered;
    if (answered === undefined || answered.emitted) {
      return true;
    }
    const payload: ChatReplyPayload = {
      correlation_id: question.correlation_id,
      approved: question.options[0] === answered.choice,
      choice: answered.choice,
      text: answered.choice,
      from: answered.from,
      message_id: questionId,
      chat_id: question.chat_id,
      answer_message_id: answered.answer_message_id,
      ref: answered.ref,
      ...(question.question_id === undefined ? {} : { question_id: question.question_id }),
    };
    let took: boolean;
    try {
      const out = await this.core.emitEvent({
        type: 'chat.reply',
        ...(question.correlation_id === null ? {} : { correlation_id: question.correlation_id }),
        dedup_key: replyDedupKey(question, questionId),
        payload: payload as JsonValue,
      });
      took = tookReply(out, payload);
    } catch (err) {
      throw new TransientError(
        `the answer to question ${questionId} is recorded, but its chat.reply is not out yet: ${errorText(err)}`,
        { cause: err },
      );
    }
    if (took) {
      answered.emitted = true;
    } else {
      // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
      delete pending[questionId];
    }
    try {
      await this.savePending(pending);
    } catch (err) {
      // The event is out; a later settle emits it again under its dedup_key, which the core drops.
      this.log(`chat: could not store that question ${questionId} was answered: ${errorText(err)}`);
    }
    this.log(
      took
        ? `chat: question ${questionId} answered for user ${String(answered.from.id)}: ${answered.choice}`
        : `chat: question ${questionId} was already answered`,
    );
    return took;
  }

  /** Runs the sync loop until `stop()`; every failure is logged and backed off, never thrown. */
  async start(): Promise<void> {
    let backoff = BACKOFF_MIN_MS;
    while (!this.stopped) {
      try {
        await this.pollOnce();
        backoff = BACKOFF_MIN_MS;
      } catch (err) {
        const wait =
          err instanceof MatrixError && err.retryAfterMs !== undefined ? err.retryAfterMs : backoff;
        this.log(`chat: sync failed: ${errorText(err)}; retrying in ${String(wait / 1000)}s`);
        await this.sleepFn(wait);
        backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
      }
    }
  }

  stop(): void {
    this.stopped = true;
  }

  /**
   * One `/sync` round: handles every timeline event of the allowed rooms in order, then
   * persists `since`. A failure leaves `since` where it was, so the next round delivers the
   * batch again; events already handled in this process are skipped, the rest are
   * deduplicated by the core. Returns the number of events received.
   */
  async pollOnce(): Promise<number> {
    const since = await this.loadSince();
    let sync: MxSync;
    try {
      sync = await this.api.call<MxSync>('GET', '/sync', {
        query: {
          ...(since === undefined ? {} : { since }),
          timeout: this.config.poll_timeout * 1000,
          filter: this.filter(TIMELINE_LIMIT),
        },
        timeoutMs: this.config.timeout + this.config.poll_timeout * 1000,
      });
    } catch (err) {
      if (since !== undefined && (await this.tokenRejected(err))) {
        this.log(
          `chat: the homeserver rejected the sync token: ${errorText(err)}; syncing again as on a first start`,
        );
        this.since = undefined;
        this.sinceLoaded = false;
        await this.core.putState(STATE_SINCE, null);
      }
      throw err;
    }
    let count = 0;
    for (const [roomId, room] of Object.entries(sync.rooms?.join ?? {})) {
      const timeline = room?.timeline;
      const events =
        timeline?.limited === true && since !== undefined
          ? [
              ...(await this.fillGap(roomId, since, timeline.prev_batch)),
              ...(timeline.events ?? []),
            ]
          : (timeline?.events ?? []);
      for (const event of events) {
        count++;
        if (this.handled.has(event.event_id)) {
          continue;
        }
        try {
          await this.handleEvent(roomId, event);
        } catch (err) {
          if (coreUnreachable(err)) {
            throw new Error(`event ${event.event_id} waits, core unreachable: ${errorText(err)}`, {
              cause: err,
            });
          }
          const attempts =
            this.failing?.event_id === event.event_id ? this.failing.attempts + 1 : 1;
          this.failing = { event_id: event.event_id, attempts };
          if (attempts < MAX_EVENT_ATTEMPTS) {
            throw new Error(
              `event ${event.event_id} failed (attempt ${String(attempts)}): ${errorText(err)}`,
              { cause: err },
            );
          }
          this.log(
            `chat: giving up on event ${event.event_id} after ${String(attempts)} attempts: ${errorText(err)}`,
          );
        }
        this.failing = undefined;
        this.handled.add(event.event_id);
      }
    }
    await this.setSince(sync.next_batch);
    this.handled.clear();
    this.gapFailing = undefined;
    return count;
  }

  /**
   * The events a limited timeline left out: `/messages` backwards from the timeline's
   * `prev_batch` to the previous sync's token, oldest first. A transient failure throws,
   * so the batch is synced again from the same token; a gap longer than
   * `GAP_MAX_PAGES` pages, or one the homeserver refuses to page through, keeps what
   * was fetched and logs that the older events were skipped.
   */
  private async fillGap(
    roomId: string,
    since: string,
    prevBatch: string | undefined,
  ): Promise<MxEvent[]> {
    const skipped = (why: string): void => {
      this.log(
        `chat: room ${roomId} had more new events than could be fetched (${why}); older ones were skipped`,
      );
    };
    if (prevBatch === undefined) {
      skipped('no prev_batch');
      return [];
    }
    const newestFirst: MxEvent[] = [];
    let from = prevBatch;
    for (let page = 0; ; page++) {
      if (page === GAP_MAX_PAGES) {
        skipped(`more than ${String(GAP_MAX_PAGES * GAP_PAGE_LIMIT)} events`);
        break;
      }
      let res: { chunk?: MxEvent[]; end?: string };
      try {
        res = await this.api.call('GET', `/rooms/${seg(roomId)}/messages`, {
          query: {
            from,
            to: since,
            dir: 'b',
            limit: GAP_PAGE_LIMIT,
            filter: JSON.stringify({ types: EVENT_TYPES }),
          },
        });
      } catch (err) {
        if (err instanceof MatrixError && !err.transient) {
          skipped(errorText(err));
          break;
        }
        // A rate limit is waited out, not counted; another failure holds up every room,
        // so the gap is given up after MAX_EVENT_ATTEMPTS rounds.
        if (!(err instanceof MatrixError && err.retryAfterMs !== undefined)) {
          const key = `${roomId} ${since}`;
          const attempts = this.gapFailing?.key === key ? this.gapFailing.attempts + 1 : 1;
          this.gapFailing = { key, attempts };
          if (attempts >= MAX_EVENT_ATTEMPTS) {
            skipped(`${errorText(err)}, after ${String(attempts)} attempts`);
            break;
          }
        }
        throw err;
      }
      const chunk = res.chunk ?? [];
      newestFirst.push(...chunk);
      // An empty chunk may only mean the server filtered a page out; `end` says whether
      // more follows.
      if (res.end === undefined || res.end === from) {
        break;
      }
      from = res.end;
    }
    return newestFirst.reverse();
  }

  /**
   * Whether a failed sync with a token failed because of the token: a 400 that a sync
   * without the token does not get. A 400 the probe gets too (a bad filter, a broken
   * server) keeps the token.
   */
  private async tokenRejected(err: unknown): Promise<boolean> {
    if (!(err instanceof MatrixError) || err.status !== 400) {
      return false;
    }
    try {
      await this.api.call<MxSync>('GET', '/sync', {
        query: { timeout: 0, filter: this.filter(1) },
      });
      return true;
    } catch {
      return false;
    }
  }

  /** Routes one timeline event; exported for tests and for the sync loop. */
  async handleEvent(roomId: string, event: MxEvent): Promise<void> {
    if (!this.allowed.has(roomId) || event.sender === this.me) {
      return;
    }
    if (event.type === 'm.room.encrypted') {
      if (!this.warnedEncrypted.has(roomId)) {
        this.warnedEncrypted.add(roomId);
        this.log(
          `chat: room ${roomId} is encrypted; the Matrix backend reads unencrypted rooms only, its messages are ignored`,
        );
      }
      return;
    }
    const relation = event.content['m.relates_to'] as Relation | undefined;
    if (event.type === 'm.reaction') {
      if (relation?.rel_type === 'm.annotation' && relation.event_id !== undefined) {
        await this.handleReaction(event, relation.event_id, relation.key ?? '');
      }
      return;
    }
    if (event.type !== 'm.room.message') {
      return;
    }
    const msgtype = event.content.msgtype;
    const body = event.content.body;
    if ((msgtype !== 'm.text' && msgtype !== 'm.emote') || typeof body !== 'string') {
      return;
    }
    if (relation?.rel_type === 'm.replace') {
      return; // an edit; Telegram's edited messages are ignored too
    }
    const text = stripReplyFallback(body);
    const thread = relation?.rel_type === 'm.thread' ? relation.event_id : undefined;
    // In a thread, `m.in_reply_to` with `is_falling_back` points at the thread's latest
    // event, not at what the user answered: the thread root is the question then.
    const inReplyTo =
      thread !== undefined && relation?.is_falling_back === true
        ? undefined
        : relation?.['m.in_reply_to']?.event_id;
    const replyTo = inReplyTo ?? thread ?? null;
    const from = await this.fromOf(event.sender);
    const candidates = [replyTo, thread].filter(
      (id): id is string => id !== null && id !== undefined,
    );
    // A reply to an open question that names no option leaves the question open and is
    // relayed with the question's correlation id, so a `wait` can take it as feedback.
    let replyToQuestion: string | null = null;
    if (candidates.length > 0) {
      const closed: string[] = [];
      const answered = await this.withPending(async (pending) => {
        for (const questionId of candidates) {
          const question = pending[questionId];
          if (question === undefined) {
            continue;
          }
          if (question.answered !== undefined) {
            // Answered through the `answer` op; a crash may have kept its chat.reply in.
            await this.settle(pending, questionId, question);
            closed.push(questionId);
            continue;
          }
          if (!mayAnswer(this.config, event.sender)) {
            this.logRefused(questionId, event.sender);
            break;
          }
          const choice = matchAnswer(text, question.options);
          if (choice === undefined) {
            replyToQuestion ??= question.correlation_id;
          } else {
            const first = await this.record(pending, questionId, question, choice, {
              text,
              from,
              answer_message_id: event.event_id,
            });
            return { questionId, chat_id: question.chat_id, choice, first };
          }
        }
        return undefined;
      });
      for (const questionId of closed) {
        await this.confirmAnswer(questionId);
      }
      if (answered !== undefined) {
        await this.confirm(answered.chat_id, answered.questionId, outcome(answered));
        return;
      }
    }
    const payload: ChatMessagePayload = {
      text,
      from,
      message_id: event.event_id,
      chat_id: roomId,
      date: new Date(event.origin_server_ts).toISOString(),
      reply_to: replyTo,
      reply_to_question: replyToQuestion,
      // Matrix marks no forward: a forwarded message is a new message of the sender's.
      forwarded: false,
    };
    await this.core.emitEvent({
      type: 'chat.message',
      dedup_key: `chat:message:${roomId}:${event.event_id}`,
      payload: payload as JsonValue,
    });
  }

  private async handleReaction(event: MxEvent, questionId: string, key: string): Promise<void> {
    const seen = { closed: false };
    const answered = await this.withPending(async (pending) => {
      const question = pending[questionId];
      if (question === undefined) {
        return undefined; // a reaction to anything else, or to a question already answered
      }
      if (question.answered !== undefined) {
        // Answered through the `answer` op; a crash may have kept its chat.reply in.
        await this.settle(pending, questionId, question);
        seen.closed = true;
        return undefined;
      }
      if (!mayAnswer(this.config, event.sender)) {
        this.logRefused(questionId, event.sender);
        return undefined;
      }
      const choice = question.options[OPTION_KEYS_NORMALIZED.indexOf(normalizeKey(key))];
      if (choice === undefined) {
        return undefined;
      }
      const first = await this.record(pending, questionId, question, choice, {
        text: choice,
        from: await this.fromOf(event.sender),
        answer_message_id: null,
      });
      return { chat_id: question.chat_id, choice, first };
    });
    if (seen.closed) {
      await this.confirmAnswer(questionId);
    }
    if (answered !== undefined) {
      await this.confirm(answered.chat_id, questionId, outcome(answered));
    }
  }

  private async record(
    pending: PendingMap,
    questionId: string,
    question: Pending,
    choice: string,
    answer: { text: string; from: From; answer_message_id: string | null },
  ): Promise<boolean> {
    const payload: ChatReplyPayload = {
      correlation_id: question.correlation_id,
      approved: question.options[0] === choice,
      choice,
      text: answer.text,
      from: answer.from,
      message_id: questionId,
      chat_id: question.chat_id,
      answer_message_id: answer.answer_message_id,
      ref: null,
      ...(question.question_id === undefined ? {} : { question_id: question.question_id }),
    };
    const out = await this.core.emitEvent({
      type: 'chat.reply',
      ...(question.correlation_id === null ? {} : { correlation_id: question.correlation_id }),
      dedup_key: replyDedupKey(question, questionId),
      payload: payload as JsonValue,
    });
    // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
    delete pending[questionId];
    await this.savePending(pending);
    const first = tookReply(out, payload);
    this.log(
      first
        ? `chat: question ${questionId} answered: ${choice}`
        : `chat: question ${questionId} was already answered`,
    );
    return first;
  }

  private logRefused(questionId: string, userId: string): void {
    this.log(
      `chat: ignoring an answer to question ${questionId} from user ${userId} (not in approvers)`,
    );
  }

  /** The `Recorded: …` notice in reply to an answered question; best effort, true once posted. */
  private async confirm(
    room: string,
    questionId: string,
    body: string,
    txn?: string,
  ): Promise<boolean> {
    try {
      await this.sendEvent(
        room,
        'm.room.message',
        {
          msgtype: 'm.notice',
          body,
          'm.relates_to': { 'm.in_reply_to': { event_id: questionId } },
        },
        txn,
      );
      return true;
    } catch (err) {
      this.log(`chat: could not confirm the answer: ${errorText(err)}`);
      return false;
    }
  }

  /** Runs `fn` on the stored questions, one caller at a time, so no save loses another's change. */
  private withPending<T>(fn: (pending: PendingMap) => Promise<T>): Promise<T> {
    const run = this.pendingLock.then(async () => fn(await loadPendingState<Pending>(this.core)));
    this.pendingLock = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * Sends one event. `txn` (from `refTxn`) makes a repeat of the request one the
   * homeserver answers with the first event instead of posting again; without it the
   * transaction id is new.
   */
  private async sendEvent(
    room: string,
    type: string,
    content: Record<string, unknown>,
    txn?: string,
  ): Promise<string> {
    const id = txn ?? `oa${Date.now().toString(36)}${randomBytes(6).toString('hex')}`;
    const r = await this.api.call<{ event_id: string }>(
      'PUT',
      `/rooms/${seg(room)}/send/${seg(type)}/${id}`,
      { body: content, idempotent: txn !== undefined },
    );
    return r.event_id;
  }

  /** Clears the typing indicator the bot set in `room`, if it still shows; best effort. */
  private async stopTyping(room: string): Promise<void> {
    const until = this.typingUntil.get(room);
    if (until === undefined) {
      return;
    }
    this.typingUntil.delete(room);
    if (until <= Date.now()) {
      return;
    }
    try {
      await this.api.call('PUT', `/rooms/${seg(room)}/typing/${seg(this.me)}`, {
        body: { typing: false },
      });
    } catch (err) {
      this.log(`chat: could not clear the typing indicator: ${errorText(err)}`);
    }
  }

  private targetRoom(chatId: string | number | undefined): string {
    const wanted = chatId === undefined ? this.config.chat_id : String(chatId);
    const room = this.rooms.get(wanted);
    if (room === undefined) {
      throw new Error(
        chatId === undefined
          ? 'chat: the connector has not joined its room yet'
          : 'chat_id is not the configured chat_id or one of allowed_chat_ids',
      );
    }
    return room;
  }

  /** The sync filter: the allowed rooms' messages and reactions, nothing else. */
  private filter(limit: number): string {
    return JSON.stringify({
      presence: { types: [] },
      account_data: { types: [] },
      room: {
        rooms: [...this.allowed],
        timeline: { types: EVENT_TYPES, limit },
        state: { types: [] },
        ephemeral: { types: [] },
        account_data: { types: [] },
      },
    });
  }

  /** `{ id, name, username }`: the user id, their display name (cached), the user id. */
  private async fromOf(userId: string): Promise<From> {
    let name = this.names.get(userId);
    if (name === undefined) {
      try {
        const profile = await this.api.call<{ displayname?: string }>(
          'GET',
          `/profile/${seg(userId)}/displayname`,
        );
        name = profile.displayname ?? localpart(userId);
        this.names.set(userId, name);
      } catch {
        // Not cached: a transient failure should not pin the fallback name for good.
        name = localpart(userId);
      }
    }
    return { id: userId, name, username: userId };
  }

  private async loadSince(): Promise<string | undefined> {
    if (this.sinceLoaded) {
      return this.since;
    }
    const stored = await this.core.getState(STATE_SINCE);
    if (typeof stored === 'string') {
      this.since = stored;
    } else if (this.config.initial === 'none') {
      // No cursor yet: start from now, without what the rooms said before the bot existed.
      const first = await this.api.call<MxSync>('GET', '/sync', {
        query: { timeout: 0, filter: this.filter(1) },
      });
      await this.setSince(first.next_batch);
      this.log('chat: skipped the room history up to now');
    }
    this.sinceLoaded = true;
    return this.since;
  }

  private async setSince(since: string): Promise<void> {
    this.since = since;
    await this.core.putState(STATE_SINCE, since);
  }

  private async savePending(pending: PendingMap): Promise<void> {
    await savePendingState(this.core, pending, this.config.pending_limit);
  }
}

/**
 * A transaction id derived from `ref` and the event's place in the op (`p0`, `p1` for
 * parts, `r0` for reactions), so a repeat after a crash reuses it; undefined without a ref.
 */
function refTxn(ref: string | undefined, slot: string): string | undefined {
  if (ref === undefined) {
    return undefined;
  }
  return `oaref${createHash('sha256').update(ref).digest('hex').slice(0, 32)}${slot}`;
}

/** The option a typed answer names: its text (as on Telegram), its number, or its keycap. */
export function matchAnswer(text: string, options: string[]): string | undefined {
  const named = matchNumbered(text, options);
  if (named !== undefined) {
    return named;
  }
  const index = OPTION_KEYS_NORMALIZED.indexOf(normalizeKey(text));
  return index < 0 ? undefined : options[index];
}

/** What the bot says after an answer: recorded, or too late when another chat was first. */
function outcome(answered: { choice: string; first: boolean }): string {
  return answered.first
    ? `Recorded: ${answered.choice}`
    : 'This question has already been answered.';
}

/** Keycaps arrive with or without the emoji variation selector; compare without it. */
function normalizeKey(key: string): string {
  return key.replace(/\uFE0F/g, '').trim();
}

/**
 * The reply fallback some clients still put in front of a reply's body (`> <@a:b> quoted`
 * lines, then a blank line) is not part of what the user typed.
 */
export function stripReplyFallback(body: string): string {
  return body.replace(/^(?:>[^\n]*\n)+\n/, '');
}

function messageContent(
  text: string,
  parseMode: SendArgs['parse_mode'],
  msgtype: string,
): Record<string, unknown> {
  if (parseMode === 'HTML') {
    return {
      msgtype,
      body: stripTags(text),
      format: 'org.matrix.custom.html',
      formatted_body: text,
    };
  }
  // Markdown is sent as typed: Matrix clients show `body` verbatim.
  return { msgtype, body: text };
}

function replyTarget(replyTo: SendArgs['reply_to']): string | undefined {
  if (replyTo === undefined) {
    return undefined;
  }
  if (typeof replyTo !== 'string' || !replyTo.startsWith('$')) {
    throw new Error('reply_to must be a Matrix event id ($…) on the matrix backend');
  }
  return replyTo;
}

function stripTags(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function localpart(userId: string): string {
  return userId.replace(/^@/, '').split(':')[0] ?? userId;
}
