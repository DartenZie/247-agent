/**
 * The bot: `send`, `ask`, `typing`, `questions` and `answer` ops, the long-poll loop and the
 * update handler that turns messages into `chat.message` events and answers to questions
 * into `chat.reply` events; what it posts becomes `chat.sent` (`outbox.ts`).
 *
 * All state lives in the core so a restart neither replays updates nor forgets which
 * question a button belongs to: `offset` (the next `update_id`), `pending` (question
 * message id → correlation id and options) and `refs` (`outbox.ts`).
 */
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

import {
  TransientError,
  type EmitInput,
  type EmitResult,
  type JsonValue,
} from '@247-agent/connector-sdk';

import {
  answerResult,
  checkAnswer,
  evictionOrder,
  findByRef,
  keptText,
  openQuestions,
  recordedFor,
  type AnswerArgs,
  type AnswerResult,
  type OpenQuestion,
  type QuestionState,
} from './answers.js';
import { allowedChats, mayAnswer, type TelegramConfig } from './config.js';
import { firstId, Outbox, sentHash, type Outgoing } from './outbox.js';
import { splitText, utf16Length } from './split.js';
import { TelegramError, type TelegramApi } from './telegram.js';
import type { ChatMessagePayload, ChatReplyPayload, From, TgUpdate, TgUser } from './types.js';
import { classifyUpdate, decodeCallback, inlineKeyboard, matchOption } from './updates.js';

/** What the bot needs from the core: the SDK's `CoreClient` or a fake in tests. */
export interface CoreLike {
  emitEvent(input: EmitInput): Promise<EmitResult>;
  getState(key: string): Promise<JsonValue | undefined>;
  putState(key: string, value: JsonValue): Promise<void>;
}

export interface SendArgs {
  text: string;
  parse_mode?: 'HTML' | 'Markdown' | 'MarkdownV2' | undefined;
  /** A Telegram message id, or a Matrix event id (`$…`). */
  reply_to?: number | string | undefined;
  chat_id?: string | number | undefined;
  /** Carried in `chat.sent`, which threads under it. */
  correlation_id?: string | undefined;
  /** Idempotency key: a repeat returns the first result and posts nothing (`outbox.ts`). */
  ref?: string | undefined;
}

export interface AskArgs extends SendArgs {
  options?: string[] | undefined;
  /** Stored with the question and carried in `chat.sent`; the `answer` op refuses it. */
  tap_only?: boolean | undefined;
}

export interface TypingArgs {
  chat_id?: string | number | undefined;
}

export interface QuestionsArgs {
  chat_id?: string | number | undefined;
}

/** The `questions` op's result: the chat's open questions, oldest first. */
export interface QuestionList {
  chat_id: string;
  questions: OpenQuestion[];
  [key: string]: JsonValue;
}

export interface SentMessage {
  message_id: number | string;
  chat_id: string;
  [key: string]: JsonValue;
}

/** `send`'s result: `message_id` is the first part's, `message_ids` every part's. */
export interface SentText extends SentMessage {
  message_ids: (number | string)[];
}

interface Pending extends QuestionState {
  nonce: string;
}

type PendingMap = Record<string, Pending>;

/** What answering a question returns for a user who is not in `approvers`. */
const REFUSED = Symbol('refused');

export const STATE_OFFSET = 'offset';
export const STATE_PENDING = 'pending';
/** Telegram's limit for a message, in UTF-16 code units ("1-4096 characters"). */
export const TELEGRAM_TEXT_LIMIT = 4096;

const BACKOFF_MIN_MS = 1000;
const BACKOFF_MAX_MS = 30_000;
/** A poison update is skipped after this many failed attempts. */
const MAX_UPDATE_ATTEMPTS = 3;
/** Socket errors that mean the core is not listening, as while it starts, stops or restarts. */
const CORE_UNREACHABLE = new Set(['ENOENT', 'ECONNREFUSED', 'ECONNRESET', 'EPIPE']);

/**
 * Whether handling failed because the core's socket was unreachable. Such a failure is not
 * the update's fault, so it never counts toward `MAX_UPDATE_ATTEMPTS`: the update waits
 * for the core however long that takes.
 */
export function coreUnreachable(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && CORE_UNREACHABLE.has(code);
}

export class ChatBot {
  private readonly allowed: Set<string>;
  private readonly ignoredChats = new Set<string>();
  private offset: number | undefined;
  private offsetLoaded = false;
  private stopped = false;
  private failing: { update_id: number; attempts: number } | undefined;
  /** Serialises read-modify-write of `pending` between `ask` and the poll loop. */
  private pendingLock: Promise<void> = Promise.resolve();
  private readonly outbox: Outbox;

  constructor(
    private readonly config: TelegramConfig,
    private readonly api: TelegramApi,
    private readonly core: CoreLike,
    private readonly log: (line: string) => void,
    private readonly sleepFn: (ms: number) => Promise<void> = (ms) => sleep(ms),
  ) {
    this.allowed = allowedChats(config);
    this.outbox = new Outbox(core, log, config.emit_sent, { sleep: sleepFn });
  }

  /**
   * Posts a message; `reply_to` quotes an earlier message of the same chat. Plain text
   * over `TELEGRAM_TEXT_LIMIT` goes out in parts (`split.ts`), only the first quoting;
   * text with a `parse_mode` is never split.
   */
  async send(args: SendArgs): Promise<SentText & { message_id: number }> {
    const chat_id = this.targetChat(args.chat_id);
    replyParameters(args.reply_to); // refuse a bad reply_to before anything is posted
    const parts =
      args.parse_mode === undefined
        ? splitText(args.text, TELEGRAM_TEXT_LIMIT, utf16Length)
        : [args.text];
    const out = await this.outbox.once(args.ref, 'send', (stored) =>
      this.outbox.deliver(
        {
          kind: 'message',
          ref: args.ref,
          chat_id,
          parts,
          options: null,
          tap_only: false,
          correlation_id: args.correlation_id,
          reply_to: args.reply_to,
          parse_mode: args.parse_mode,
        },
        stored,
        async (text, i) => {
          const result = await this.api.call<{ message_id: number }>('sendMessage', {
            chat_id,
            text,
            ...(args.parse_mode === undefined ? {} : { parse_mode: args.parse_mode }),
            ...(i === 0 ? replyParameters(args.reply_to) : {}),
          });
          return result.message_id;
        },
        telegramRateLimit,
      ),
    );
    // Telegram message ids are numbers, also those a ref remembered.
    return { message_id: firstId(out.message_ids) as number, ...out };
  }

  /**
   * Posts a question with one inline button per option and remembers it in state, so the
   * tap (or a text reply naming an option) becomes a `chat.reply` carrying `correlation_id`.
   */
  async ask(args: AskArgs): Promise<SentMessage & { message_id: number; options: string[] }> {
    const chat_id = this.targetChat(args.chat_id);
    const options = (args.options ?? this.config.ask_options).map((o) => o.trim());
    if (options.length === 0 || options.some((o) => o === '')) {
      throw new Error('ask: options must be non-empty strings');
    }
    const tap_only = args.tap_only === true;
    return this.outbox.once(args.ref, 'ask', async (stored) => {
      const question: Outgoing = {
        kind: 'question',
        ref: args.ref,
        chat_id,
        parts: [args.text],
        options,
        tap_only,
        correlation_id: args.correlation_id,
        reply_to: args.reply_to,
        parse_mode: args.parse_mode,
      };
      const repeat = this.outbox.repeat(stored, question);
      if (stored !== undefined && repeat !== 'new') {
        const first = firstId(stored.message_ids) as number;
        if (repeat === 'same') {
          await this.outbox.emit(question, first, 0, stored.at);
        }
        return { message_id: first, chat_id: stored.chat_id, options: stored.options ?? [] };
      }
      const nonce = randomBytes(4).toString('hex');
      const at = new Date().toISOString();
      const result = await this.api.call<{ message_id: number }>('sendMessage', {
        chat_id,
        text: args.text,
        ...(args.parse_mode === undefined ? {} : { parse_mode: args.parse_mode }),
        ...replyParameters(args.reply_to),
        reply_markup: { inline_keyboard: inlineKeyboard(options, nonce) },
      });
      // Inside the lock, so an answer the poll loop handles comes after this chat.sent.
      await this.withPending(async (pending) => {
        pending[pendingKey(chat_id, result.message_id)] = {
          correlation_id: args.correlation_id ?? null,
          options,
          nonce,
          chat_id,
          tap_only,
          asked_at: at,
          text: keptText(args.text),
        };
        await this.savePending(pending);
        if (args.ref !== undefined) {
          await this.outbox.remember(args.ref, {
            op: 'ask',
            chat_id,
            message_ids: [result.message_id],
            parts: 1,
            options,
            hash: sentHash(question),
            at,
          });
        }
        await this.outbox.emit(question, result.message_id, 0, at);
      });
      return { message_id: result.message_id, chat_id, options };
    });
  }

  /** Shows "typing…" in the chat for about five seconds, or until the bot's next message. */
  async typing(args: TypingArgs): Promise<{ chat_id: string }> {
    const chat_id = this.targetChat(args.chat_id);
    await this.api.call('sendChatAction', { chat_id, action: 'typing' });
    return { chat_id };
  }

  /** The chat's open questions, oldest first: what a tap or the `answer` op can still answer. */
  async questions(args: QuestionsArgs): Promise<QuestionList> {
    const chat_id = this.targetChat(args.chat_id);
    const questions = await this.withPending((pending) =>
      Promise.resolve(openQuestions(pending, chat_id, (key) => splitKey(key)[1])),
    );
    return { chat_id, questions };
  }

  /**
   * Answers an open question on behalf of `args.from`, as a tap of `args.option` would: the
   * first answer wins, `approvers` applies, a tap-only question is refused, the buttons go,
   * the bot confirms in the chat, and `chat.reply` is emitted. A repeated `ref` returns the
   * first outcome and answers nothing (`answers.ts`).
   */
  async answer(args: AnswerArgs): Promise<AnswerResult> {
    const chat_id = this.targetChat(args.chat_id);
    const done = await this.withPending(async (pending) => {
      const known = findByRef(pending, args.ref);
      if (known !== undefined) {
        const [key, question] = known;
        await this.settle(pending, key, question);
        return { result: answerResult(splitKey(key)[1], question), key };
      }
      const id = telegramMessageId(args.message_id);
      const key = id === undefined ? undefined : pendingKey(chat_id, id);
      const question = key === undefined ? undefined : pending[key];
      const choice = checkAnswer(question, chat_id, args, (u) => mayAnswer(this.config, u));
      if (key === undefined || id === undefined || question === undefined) {
        throw new Error('unreachable: checkAnswer passed without a question');
      }
      try {
        question.answered = {
          ref: args.ref ?? null,
          choice,
          from: args.from,
          answer_message_id: args.answer_message_id ?? null,
          at: new Date().toISOString(),
          emitted: false,
        };
        await this.savePending(pending);
      } catch (err) {
        throw new TransientError(`could not record the answer: ${errorText(err)}`, { cause: err });
      }
      await this.settle(pending, key, question);
      return { result: answerResult(id, { ...question, answered: question.answered }), key };
    });
    await this.confirmAnswer(done.key);
    return done.result;
  }

  /**
   * Posts the confirmation of an answer the `answer` op recorded under `key` and removes
   * the question's buttons, unless that was done already (`confirmed`); then marks it done.
   * Best effort: a failed post leaves it unconfirmed, for the repeat or the next tap. A stop
   * between the post and the mark posts the confirmation again: the Bot API has no
   * idempotency key.
   */
  private async confirmAnswer(key: string): Promise<void> {
    const due = await this.withPending((pending) => {
      const q = pending[key];
      return Promise.resolve(
        q?.answered === undefined || q.answered.confirmed === true || !q.answered.emitted
          ? undefined
          : { chat_id: q.chat_id, choice: q.answered.choice, from: q.answered.from },
      );
    });
    if (due === undefined) {
      return;
    }
    const messageId = splitKey(key)[1];
    await this.removeButtons(due.chat_id, messageId);
    try {
      await this.api.call('sendMessage', {
        chat_id: due.chat_id,
        text: recordedFor(due.choice, due.from),
        reply_parameters: { message_id: messageId },
      });
    } catch (err) {
      this.log(`chat: could not confirm the answer: ${errorText(err)}`);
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

  /** Runs the long-poll loop until `stop()`; every failure is logged and backed off, never thrown. */
  async start(): Promise<void> {
    let backoff = BACKOFF_MIN_MS;
    while (!this.stopped) {
      try {
        await this.pollOnce();
        backoff = BACKOFF_MIN_MS;
      } catch (err) {
        const wait =
          err instanceof TelegramError && err.retryAfter !== undefined
            ? err.retryAfter * 1000
            : backoff;
        this.log(
          `chat: poll failed: ${err instanceof Error ? err.message : String(err)}; retrying in ${String(wait / 1000)}s`,
        );
        await this.sleepFn(wait);
        backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
      }
    }
  }

  stop(): void {
    this.stopped = true;
  }

  /**
   * One `getUpdates` round: handles each update in order and persists `offset` after each,
   * so a crash mid-batch replays at most one update (whose events are deduplicated anyway).
   * Returns the number of updates received.
   */
  async pollOnce(): Promise<number> {
    const offset = await this.loadOffset();
    const updates = await this.api.call<TgUpdate[]>(
      'getUpdates',
      {
        ...(offset === undefined ? {} : { offset }),
        timeout: this.config.poll_timeout,
        allowed_updates: ['message', 'channel_post', 'callback_query'],
      },
      { timeoutMs: this.config.timeout + this.config.poll_timeout * 1000 },
    );
    for (const update of updates) {
      try {
        await this.handleUpdate(update);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (coreUnreachable(err)) {
          // Leave the offset and the attempt count alone: the core comes back.
          throw new Error(
            `update ${String(update.update_id)} waits, core unreachable: ${message}`,
            { cause: err },
          );
        }
        const attempts =
          this.failing?.update_id === update.update_id ? this.failing.attempts + 1 : 1;
        this.failing = { update_id: update.update_id, attempts };
        if (attempts < MAX_UPDATE_ATTEMPTS) {
          // Leave the offset where it is: the next poll delivers this update again.
          throw new Error(
            `update ${String(update.update_id)} failed (attempt ${String(attempts)}): ${message}`,
            { cause: err },
          );
        }
        this.log(
          `chat: giving up on update ${String(update.update_id)} after ${String(attempts)} attempts: ${message}`,
        );
      }
      this.failing = undefined;
      await this.setOffset(update.update_id + 1);
    }
    return updates.length;
  }

  /** Routes one update; exported for tests and for the poll loop. */
  async handleUpdate(update: TgUpdate): Promise<void> {
    const incoming = classifyUpdate(update);
    if (incoming.kind === 'ignored') {
      return;
    }
    if (!this.allowed.has(incoming.chat_id)) {
      if (!this.ignoredChats.has(incoming.chat_id)) {
        this.ignoredChats.add(incoming.chat_id);
        this.log(
          `chat: ignoring ${incoming.kind} from chat ${incoming.chat_id} (not chat_id or allowed_chat_ids)`,
        );
      }
      return;
    }
    if (incoming.kind === 'callback') {
      await this.handleCallback(incoming);
      return;
    }
    // A reply to an open question that names no option leaves the question open and is
    // relayed with the question's correlation id, so a `wait` can take it as feedback.
    let replyToQuestion: string | null = null;
    const questionId = incoming.reply_to;
    if (questionId !== null) {
      const key = pendingKey(incoming.chat_id, questionId);
      const seen = { closed: false };
      const answered = await this.withPending(async (pending) => {
        const question = pending[key];
        if (question === undefined) {
          return false;
        }
        if (question.answered !== undefined) {
          await this.settle(pending, key, question);
          seen.closed = true;
          return false;
        }
        if (!mayAnswer(this.config, incoming.from.id)) {
          this.logRefused(questionId, incoming.from.id);
          return false;
        }
        const choice = matchOption(incoming.text, question.options);
        if (choice === undefined) {
          replyToQuestion = question.correlation_id;
          return false;
        }
        await this.record(pending, key, question, choice, {
          text: incoming.text,
          from: incoming.from,
          answer_message_id: incoming.message_id,
        });
        return true;
      });
      if (seen.closed) {
        // An answer the `answer` op recorded: finish what a stop interrupted.
        await this.confirmAnswer(key);
      }
      if (answered) {
        return;
      }
    }
    const payload: ChatMessagePayload = {
      text: incoming.text,
      from: incoming.from,
      message_id: incoming.message_id,
      chat_id: incoming.chat_id,
      date: incoming.date,
      reply_to: incoming.reply_to,
      reply_to_question: replyToQuestion,
      forwarded: incoming.forwarded,
    };
    await this.core.emitEvent({
      type: 'chat.message',
      dedup_key: `chat:message:${incoming.chat_id}:${String(incoming.message_id)}`,
      payload: payload as JsonValue,
    });
  }

  private async handleCallback(
    incoming: Extract<ReturnType<typeof classifyUpdate>, { kind: 'callback' }>,
  ): Promise<void> {
    const key = pendingKey(incoming.chat_id, incoming.message_id);
    const seen = { closed: false };
    const choice = await this.withPending(async (pending) => {
      const question = pending[key];
      if (question?.answered !== undefined) {
        // Answered through the `answer` op; a crash may have kept its chat.reply in.
        await this.settle(pending, key, question);
        seen.closed = true;
        return undefined;
      }
      const chosen = chosenOption(question, decodeCallback(incoming.data));
      if (question === undefined || chosen === undefined) {
        return undefined;
      }
      if (!mayAnswer(this.config, incoming.from.id)) {
        this.logRefused(incoming.message_id, incoming.from.id);
        return REFUSED;
      }
      await this.record(pending, key, question, chosen, {
        text: chosen,
        from: incoming.from,
        answer_message_id: null,
      });
      return chosen;
    });
    if (choice === undefined) {
      await this.ack(incoming.query_id, 'This question has already been answered.');
      if (seen.closed) {
        await this.confirmAnswer(key);
      }
      return;
    }
    if (choice === REFUSED) {
      await this.ack(incoming.query_id, 'You may not answer this question.');
      return;
    }
    await this.ack(incoming.query_id, `Recorded: ${choice}`);
    await this.removeButtons(incoming.chat_id, incoming.message_id);
  }

  /** Takes the buttons off an answered question; best effort. */
  private async removeButtons(chatId: string, messageId: number): Promise<void> {
    try {
      await this.api.call('editMessageReplyMarkup', {
        chat_id: chatId,
        message_id: messageId,
        reply_markup: { inline_keyboard: [] },
      });
    } catch (err) {
      this.log(`chat: could not remove the buttons: ${errorText(err)}`);
    }
  }

  /**
   * Emits the `chat.reply` of an answer the `answer` op recorded on `question`, unless it
   * went out already; true when it emitted it now. A failure is transient: the answer is
   * recorded, so a repeat emits it under the same `dedup_key`.
   */
  private async settle(pending: PendingMap, key: string, question: Pending): Promise<boolean> {
    const answered = question.answered;
    if (answered === undefined || answered.emitted) {
      return false;
    }
    const [, messageId] = splitKey(key);
    const payload: ChatReplyPayload = {
      correlation_id: question.correlation_id,
      approved: question.options[0] === answered.choice,
      choice: answered.choice,
      text: answered.choice,
      from: answered.from,
      message_id: messageId,
      chat_id: question.chat_id,
      answer_message_id: answered.answer_message_id,
      ref: answered.ref,
    };
    try {
      await this.core.emitEvent({
        type: 'chat.reply',
        ...(question.correlation_id === null ? {} : { correlation_id: question.correlation_id }),
        dedup_key: `chat:reply:${question.chat_id}:${String(messageId)}`,
        payload: payload as JsonValue,
      });
    } catch (err) {
      throw new TransientError(
        `the answer to question ${String(messageId)} is recorded, but its chat.reply is not out yet: ${errorText(err)}`,
        { cause: err },
      );
    }
    answered.emitted = true;
    try {
      await this.savePending(pending);
    } catch (err) {
      // The event is out; a later settle emits it again under its dedup_key, which the core drops.
      this.log(
        `chat: could not store that question ${String(messageId)} was answered: ${errorText(err)}`,
      );
    }
    this.log(
      `chat: question ${String(messageId)} answered for user ${String(answered.from.id)}: ${answered.choice}`,
    );
    return true;
  }

  private async record(
    pending: PendingMap,
    key: string,
    question: Pending,
    choice: string,
    answer: { text: string; from: From; answer_message_id: number | null },
  ): Promise<void> {
    const [, messageId] = splitKey(key);
    const payload: ChatReplyPayload = {
      correlation_id: question.correlation_id,
      approved: question.options[0] === choice,
      choice,
      text: answer.text,
      from: answer.from,
      message_id: messageId,
      chat_id: question.chat_id,
      answer_message_id: answer.answer_message_id,
      ref: null,
    };
    await this.core.emitEvent({
      type: 'chat.reply',
      ...(question.correlation_id === null ? {} : { correlation_id: question.correlation_id }),
      dedup_key: `chat:reply:${question.chat_id}:${String(messageId)}`,
      payload: payload as JsonValue,
    });
    // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
    delete pending[key];
    await this.savePending(pending);
    this.log(`chat: question ${String(messageId)} answered: ${choice}`);
  }

  private logRefused(questionId: number, userId: number | string | null): void {
    this.log(
      `chat: ignoring an answer to question ${String(questionId)} from user ${String(userId)} (not in approvers)`,
    );
  }

  private async ack(queryId: string, text: string): Promise<void> {
    try {
      await this.api.call('answerCallbackQuery', { callback_query_id: queryId, text });
    } catch (err) {
      this.log(
        `chat: answerCallbackQuery failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private targetChat(chatId: string | number | undefined): string {
    if (chatId === undefined) {
      return this.config.chat_id;
    }
    const id = String(chatId);
    if (!this.allowed.has(id)) {
      throw new Error('chat_id is not the configured chat_id or one of allowed_chat_ids');
    }
    return id;
  }

  private async loadOffset(): Promise<number | undefined> {
    if (this.offsetLoaded) {
      return this.offset;
    }
    const stored = await this.core.getState(STATE_OFFSET);
    if (typeof stored === 'number') {
      this.offset = stored;
    } else if (this.config.initial === 'none') {
      // No cursor yet: skip whatever Telegram kept for us while nobody was polling.
      const last = await this.api.call<TgUpdate[]>('getUpdates', { offset: -1, timeout: 0 });
      const newest = last[last.length - 1];
      if (newest !== undefined) {
        await this.setOffset(newest.update_id + 1);
        this.log(`chat: skipped the update backlog up to ${String(newest.update_id)}`);
      }
    }
    this.offsetLoaded = true;
    return this.offset;
  }

  private async setOffset(offset: number): Promise<void> {
    this.offset = offset;
    await this.core.putState(STATE_OFFSET, offset);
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

  private async savePending(pending: PendingMap): Promise<void> {
    await savePendingState(this.core, pending, this.config.pending_limit);
  }
}

/** The open questions in state (`pending`), shared by both backends. */
export async function loadPendingState<T>(core: CoreLike): Promise<Record<string, T>> {
  const stored = await core.getState(STATE_PENDING);
  return stored !== null && typeof stored === 'object' && !Array.isArray(stored)
    ? (stored as Record<string, T>)
    : {};
}

/**
 * Stores the questions, the open ones and those the `answer` op closed (`answers.ts`).
 * Over `limit`, the closed ones are dropped first, then the oldest (`evictionOrder`).
 */
export async function savePendingState<T extends { asked_at: string; answered?: unknown }>(
  core: CoreLike,
  pending: Record<string, T>,
  limit: number,
): Promise<void> {
  const keys = Object.keys(pending);
  if (keys.length > limit) {
    evictionOrder(pending)
      .slice(0, keys.length - limit)
      .forEach((k) => {
        // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
        delete pending[k];
      });
  }
  await core.putState(STATE_PENDING, pending as unknown as JsonValue);
}

/** A Telegram message id from the op's argument; undefined for anything else. */
function telegramMessageId(id: number | string): number | undefined {
  const n = typeof id === 'number' ? id : /^\d+$/.test(id) ? Number(id) : NaN;
  return Number.isSafeInteger(n) ? n : undefined;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The option a button tap names, when the tap belongs to this (still open) question. */
function chosenOption(
  question: Pending | undefined,
  decoded: { nonce: string; index: number } | undefined,
): string | undefined {
  if (question === undefined || decoded === undefined) {
    return undefined;
  }
  if (question.nonce !== decoded.nonce) {
    return undefined;
  }
  return question.options[decoded.index];
}

/** The wait a 429 asks for (`retry_after`), in ms; undefined for any other error. */
function telegramRateLimit(err: unknown): number | undefined {
  return err instanceof TelegramError && err.code === 429 && err.retryAfter !== undefined
    ? err.retryAfter * 1000
    : undefined;
}

/** Telegram's `reply_parameters`; a Matrix-style event id is refused. */
function replyParameters(replyTo: SendArgs['reply_to']): Record<string, unknown> {
  if (replyTo === undefined) {
    return {};
  }
  const id = typeof replyTo === 'number' ? replyTo : /^\d+$/.test(replyTo) ? Number(replyTo) : NaN;
  if (!Number.isInteger(id)) {
    throw new Error('reply_to must be a Telegram message id (a number) on the telegram backend');
  }
  return { reply_parameters: { message_id: id } };
}

function pendingKey(chatId: string, messageId: number): string {
  return `${chatId}:${String(messageId)}`;
}

function splitKey(key: string): [string, number] {
  const at = key.lastIndexOf(':');
  return [key.slice(0, at), Number(key.slice(at + 1))];
}

/** The bot's own identity, for the startup log line (never the token). */
export async function whoAmI(api: TelegramApi): Promise<string> {
  const me = await api.call<TgUser>('getMe');
  return me.username === undefined ? me.first_name : `@${me.username}`;
}
