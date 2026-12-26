/**
 * The chat engine: the ops and the event rules every chat connector shares, over a
 * `ChatDriver` that knows one service. The driver posts, shows typing and takes buttons
 * away; the connector's receive loop hands what people do to `message` and `tap`.
 *
 * All state lives in the core, so a restart forgets no question: `pending` (question →
 * correlation id and options) and `refs` (`outbox.ts`). A receive cursor, where the
 * service has one, is the connector's own.
 */
import { randomBytes, createHash } from 'node:crypto';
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
} from './answers.js';
import { allowedChats, mayAnswer, type ChatRules } from './config.js';
import { matchNumbered, matchOption } from './options.js';
import { firstId, Outbox, sentHash, type Outgoing } from './outbox.js';
import { splitText, type Measure } from './split.js';
import { errorText, loadPendingState, savePendingState } from './state.js';
import type {
  AskArgs,
  Bot,
  ChatMessagePayload,
  ChatReplyPayload,
  CloseArgs,
  CoreLike,
  From,
  MessageId,
  ParseMode,
  QuestionList,
  QuestionsArgs,
  SendArgs,
  SentMessage,
  SentText,
  TypingArgs,
} from './types.js';

/** One message to post. */
export interface PostMessage {
  chat_id: string;
  text: string;
  parse_mode: ParseMode | undefined;
  /** Already normalised by `ChatDriver.messageId`. */
  reply_to: MessageId | undefined;
  /**
   * The same for every repeat of this very message, for a service that drops a repeated
   * request by a client-chosen key; undefined when the caller gave no `ref`.
   */
  idempotency_key: string | undefined;
}

export interface PostQuestion extends PostMessage {
  options: string[];
  /** What the buttons carry with the option's index (`encodeCallback`). */
  nonce: string;
}

/** A question that takes no more answers. */
export interface ClosedQuestion {
  chat_id: string;
  message_id: MessageId;
  /** The question's text, cut at `QUESTION_TEXT_CHARS`. */
  text: string;
  options: string[];
  /** The option that was chosen; null when it was closed without one here. */
  choice: string | null;
}

/** One chat service, as the engine needs it. */
export interface ChatDriver {
  /** The longest text one message takes, in `measure`'s unit. */
  readonly textLimit: number;
  readonly measure: Measure;
  /** The most options one question can show. */
  readonly maxOptions: number;
  /** Whether a question's options can be tapped. Without taps `tap_only` is refused. */
  readonly taps: boolean;
  /** Whether a typed answer may be the option's number, since the question lists them numbered. */
  readonly numbered: boolean;
  /**
   * Whether a reply is posted in a thread: then every part of a split message carries
   * `reply_to`, not only the first, or the rest would land outside the thread.
   */
  readonly threads?: boolean;
  /** How to call a message id of this service in an error: `a Telegram message id (a number)`. */
  readonly idName: string;
  /** The id in the type and form the service uses; undefined for one that is not its own. */
  messageId(id: MessageId): MessageId | undefined;
  /** Posts one message, already within `textLimit` unless it has a `parse_mode`. */
  post(message: PostMessage): Promise<MessageId>;
  /** Posts a question with its options. */
  postQuestion(question: PostQuestion): Promise<MessageId>;
  /** Shows the typing indicator for a few seconds; does nothing where a service has none. */
  typing(chatId: string): Promise<void>;
  /** Takes an answered question's buttons away. A failure is logged, never passed on. */
  closeQuestion?(question: ClosedQuestion): Promise<void>;
  /** The wait a rate-limit error asks for, in ms; undefined for any other error. */
  rateLimitMs(err: unknown): number | undefined;
}

export interface EngineConfig extends ChatRules {
  ask_options: readonly string[];
  pending_limit: number;
  emit_sent: boolean;
}

export interface EngineOptions {
  config: EngineConfig;
  driver: ChatDriver;
  core: CoreLike;
  log: (line: string) => void;
  sleep?: ((ms: number) => Promise<void>) | undefined;
}

/** A message a person wrote, as the connector read it. */
export interface IncomingMessage {
  chat_id: string;
  message_id: MessageId;
  text: string;
  from: From;
  /** ISO 8601. */
  date: string;
  reply_to: MessageId | null;
  forwarded: boolean;
}

/** A tap on an option. Without `message_id` the question is found by its nonce. */
export interface IncomingTap {
  chat_id: string;
  message_id?: MessageId | undefined;
  nonce: string;
  index: number;
  from: From;
}

export type TapResult =
  | { status: 'recorded'; choice: string }
  /** The question is unknown, answered here, or answered in another chat. */
  | { status: 'closed' }
  /** The user is not in `approvers`; the question stays open. */
  | { status: 'refused' }
  /** The chat is not `chat_id` or one of `allowed_chat_ids`. */
  | { status: 'ignored' };

/** What to show the person who tapped, for a service that can answer a tap. */
export function tapNotice(result: TapResult): string {
  switch (result.status) {
    case 'recorded':
      return `Recorded: ${result.choice}`;
    case 'refused':
      return 'You may not answer this question.';
    default:
      return 'This question has already been answered.';
  }
}

interface Pending extends QuestionState {
  nonce: string;
}

type PendingMap = Record<string, Pending>;

/**
 * What a question's buttons carry. With a ref it is always the same, so when a service that
 * drops repeats hands back the first post of an `ask` made again, its buttons still match.
 */
function nonceFor(chatId: string, ref: string | undefined): string {
  return ref === undefined
    ? randomBytes(4).toString('hex')
    : createHash('sha256').update(`${chatId}\n${ref}`).digest('hex').slice(0, 8);
}

/** Answers in words remembered, so a service's repeat of one is not relayed as a message. */
const ANSWERS_SEEN = 200;

export class ChatEngine implements Bot {
  protected readonly allowed: Set<string>;
  protected readonly core: CoreLike;
  protected readonly log: (line: string) => void;
  protected readonly sleepFn: (ms: number) => Promise<void>;
  private readonly rules: EngineConfig;
  private readonly driver: ChatDriver;
  private readonly ignoredChats = new Set<string>();
  /** The messages that answered a question lately, oldest first. */
  private readonly answerMessages = new Set<string>();
  /** Serialises read-modify-write of `pending` between the ops and the receive loop. */
  private pendingLock: Promise<void> = Promise.resolve();
  private readonly outbox: Outbox;

  constructor(opts: EngineOptions) {
    this.rules = opts.config;
    this.driver = opts.driver;
    this.core = opts.core;
    this.log = opts.log;
    this.sleepFn = opts.sleep ?? ((ms) => sleep(ms));
    this.allowed = allowedChats(opts.config);
    this.outbox = new Outbox(opts.core, opts.log, opts.config.emit_sent, { sleep: this.sleepFn });
  }

  /**
   * Posts a message; `reply_to` quotes an earlier message of the same chat. Plain text
   * over the driver's `textLimit` goes out in parts (`split.ts`), only the first quoting;
   * text with a `parse_mode` is never split.
   */
  async send(args: SendArgs): Promise<SentText> {
    const chat_id = this.targetChat(args.chat_id);
    const replyTo = this.replyTarget(args.reply_to);
    const parts =
      args.parse_mode === undefined
        ? splitText(args.text, this.driver.textLimit, this.driver.measure)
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
        (text, i) =>
          this.driver.post({
            chat_id,
            text,
            parse_mode: args.parse_mode,
            reply_to: i === 0 || this.driver.threads === true ? replyTo : undefined,
            idempotency_key: partKey(args.ref, i),
          }),
        (err) => this.driver.rateLimitMs(err),
      ),
    );
    return { message_id: firstId(out.message_ids), ...out };
  }

  /**
   * Posts a question with its options and remembers it in state, so a tap (or a text reply
   * naming an option) becomes a `chat.reply` carrying `correlation_id`.
   */
  async ask(args: AskArgs): Promise<SentMessage & { options: string[] }> {
    const chat_id = this.targetChat(args.chat_id);
    const options = (args.options ?? this.rules.ask_options).map((o) => o.trim());
    if (options.length === 0 || options.some((o) => o === '')) {
      throw new Error('ask: options must be non-empty strings');
    }
    if (options.length > this.driver.maxOptions) {
      throw new Error(
        `ask: a question takes at most ${String(this.driver.maxOptions)} options here`,
      );
    }
    const tap_only = args.tap_only === true;
    if (tap_only && !this.driver.taps) {
      throw new Error('ask: tap_only needs options to tap, which this service does not have');
    }
    const replyTo = this.replyTarget(args.reply_to);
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
        const first = firstId(stored.message_ids);
        if (repeat === 'same') {
          await this.outbox.emit(question, first, 0, stored.at);
        }
        return { message_id: first, chat_id: stored.chat_id, options: stored.options ?? [] };
      }
      const nonce = nonceFor(chat_id, args.ref);
      const at = new Date().toISOString();
      const message_id = await this.outbox.patiently(
        () =>
          this.driver.postQuestion({
            chat_id,
            text: args.text,
            parse_mode: args.parse_mode,
            reply_to: replyTo,
            idempotency_key: partKey(args.ref, 0),
            options,
            nonce,
          }),
        (err) => this.driver.rateLimitMs(err),
        'the question',
      );
      // Inside the lock, so an answer the receive loop handles comes after this chat.sent.
      await this.withPending(async (pending) => {
        pending[pendingKey(chat_id, message_id)] = {
          correlation_id: args.correlation_id ?? null,
          options,
          nonce,
          chat_id,
          tap_only,
          asked_at: at,
          text: keptText(args.text),
          ...(args.question_id === undefined ? {} : { question_id: args.question_id }),
        };
        await this.savePending(pending);
        if (args.ref !== undefined) {
          await this.outbox.remember(args.ref, {
            op: 'ask',
            chat_id,
            message_ids: [message_id],
            parts: 1,
            options,
            hash: sentHash(question),
            at,
          });
        }
        await this.outbox.emit(question, message_id, 0, at);
      });
      return { message_id, chat_id, options };
    });
  }

  /** Shows the typing indicator in the chat for a few seconds, or until the next message. */
  async typing(args: TypingArgs): Promise<{ chat_id: string }> {
    const chat_id = this.targetChat(args.chat_id);
    await this.driver.typing(chat_id);
    return { chat_id };
  }

  /** The chat's open questions, oldest first: what a tap or the `answer` op can still answer. */
  async questions(args: QuestionsArgs): Promise<QuestionList> {
    const chat_id = this.targetChat(args.chat_id);
    const questions = await this.withPending((pending) =>
      Promise.resolve(openQuestions(pending, chat_id, (key) => this.idOf(chat_id, key))),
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
        const id = this.idOf(question.chat_id, key);
        const took = await this.settle(pending, key, question);
        return { result: answerResult(id, question), key, id, question, took };
      }
      const id = this.driver.messageId(args.message_id);
      const key = id === undefined ? undefined : pendingKey(chat_id, id);
      const question = key === undefined ? undefined : pending[key];
      const choice = checkAnswer(question, chat_id, args, (u) => mayAnswer(this.rules, u));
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
      const { answered } = question;
      const took = await this.settle(pending, key, question);
      return { result: answerResult(id, { ...question, answered }), key, id, question, took };
    });
    if (!done.took) {
      await this.takeButtons(done.question, done.id, null);
      throw answeredBefore(done.id);
    }
    await this.confirmAnswer(done.key);
    return done.result;
  }

  /**
   * Closes the open question with `question_id`, answered in another chat: it takes no more
   * answers, its buttons go, and `text` is posted in reply to it. A question that is not
   * open here is none of its business, so a repeat does nothing.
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
      const id = this.idOf(q.chat_id, key);
      await this.takeButtons(q, id, null);
      if (args.text !== undefined) {
        try {
          await this.notice(q.chat_id, id, args.text);
        } catch (err) {
          this.log(`chat: could not say that a question was closed: ${errorText(err)}`);
        }
      }
    }
    return { closed: closed.length };
  }

  /** Whether the connector listens to `chatId`; logs a chat it ignores once. */
  accepts(chatId: string, what = 'message'): boolean {
    if (this.allowed.has(chatId)) {
      return true;
    }
    if (!this.ignoredChats.has(chatId)) {
      this.ignoredChats.add(chatId);
      this.log(`chat: ignoring ${what} from chat ${chatId} (not chat_id or allowed_chat_ids)`);
    }
    return false;
  }

  /**
   * Takes a message a person wrote: an answer when it replies to an open question naming an
   * option, else a `chat.message`. Throws when the core cannot take the event, so the
   * receive loop hands the message in again; the `dedup_key` makes that safe.
   */
  async message(incoming: IncomingMessage): Promise<void> {
    if (!this.accepts(incoming.chat_id)) {
      return;
    }
    const messageKey = pendingKey(incoming.chat_id, incoming.message_id);
    if (this.answerMessages.has(messageKey)) {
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
        if (this.answerMessages.has(messageKey)) {
          return 'repeat'; // delivered twice at once: the first took it while this one waited
        }
        const question = pending[key];
        if (question === undefined) {
          return undefined;
        }
        if (question.answered !== undefined) {
          await this.settle(pending, key, question);
          seen.closed = true;
          return undefined;
        }
        if (!mayAnswer(this.rules, incoming.from.id)) {
          this.logRefused(questionId, incoming.from.id);
          return undefined;
        }
        const match = this.driver.numbered ? matchNumbered : matchOption;
        const choice = match(incoming.text, question.options);
        if (choice === undefined) {
          replyToQuestion = question.correlation_id;
          return undefined;
        }
        const first = await this.record(pending, key, question, choice, {
          text: incoming.text,
          from: incoming.from,
          answer_message_id: incoming.message_id,
        });
        this.rememberAnswer(messageKey);
        return { question, choice: first ? choice : null };
      });
      if (answered === 'repeat') {
        return;
      }
      if (seen.closed) {
        // An answer the `answer` op recorded: finish what a stop interrupted.
        await this.confirmAnswer(key);
      }
      if (answered !== undefined) {
        await this.takeButtons(answered.question, questionId, answered.choice);
        if (answered.choice === null) {
          // Another answer came first: the person must not think theirs counted.
          try {
            await this.notice(
              incoming.chat_id,
              incoming.message_id,
              tapNotice({ status: 'closed' }),
            );
          } catch (err) {
            this.log(`chat: could not say that a question was closed: ${errorText(err)}`);
          }
        }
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

  /**
   * Takes a tap on an option. The caller shows the person the outcome (`tapNotice`); the
   * buttons are already gone when it was recorded, unless `afterRecord` is to come first.
   */
  async tap(
    incoming: IncomingTap,
    afterRecord?: (result: TapResult) => Promise<void>,
  ): Promise<TapResult> {
    if (!this.accepts(incoming.chat_id, 'callback')) {
      return { status: 'ignored' };
    }
    const seen: { closed?: string } = {};
    const out = await this.withPending(
      async (pending): Promise<{ result: TapResult; question?: Pending; id?: MessageId }> => {
        const key = this.tappedKey(pending, incoming);
        const question = key === undefined ? undefined : pending[key];
        if (key === undefined || question === undefined) {
          return { result: { status: 'closed' } };
        }
        if (question.answered !== undefined) {
          // Answered through the `answer` op; a crash may have kept its chat.reply in.
          if (!(await this.settle(pending, key, question))) {
            return {
              result: { status: 'closed' },
              question,
              id: this.idOf(question.chat_id, key),
            };
          }
          seen.closed = key;
          return { result: { status: 'closed' } };
        }
        const choice =
          question.nonce === incoming.nonce ? question.options[incoming.index] : undefined;
        if (choice === undefined) {
          return { result: { status: 'closed' } };
        }
        const id = this.idOf(question.chat_id, key);
        if (!mayAnswer(this.rules, incoming.from.id)) {
          this.logRefused(id, incoming.from.id);
          return { result: { status: 'refused' } };
        }
        const first = await this.record(pending, key, question, choice, {
          text: choice,
          from: incoming.from,
          answer_message_id: null,
        });
        // Another chat's answer came first: this one changed nothing.
        const result: TapResult = first ? { status: 'recorded', choice } : { status: 'closed' };
        return { result, question, id };
      },
    );
    await afterRecord?.(out.result);
    if (seen.closed !== undefined) {
      await this.confirmAnswer(seen.closed);
    }
    if (out.question !== undefined && out.id !== undefined) {
      const choice = out.result.status === 'recorded' ? out.result.choice : null;
      await this.takeButtons(out.question, out.id, choice);
    }
    return out.result;
  }

  private rememberAnswer(messageKey: string): void {
    this.answerMessages.add(messageKey);
    for (const oldest of this.answerMessages) {
      if (this.answerMessages.size <= ANSWERS_SEEN) {
        break;
      }
      this.answerMessages.delete(oldest);
    }
  }

  /** The `pending` key a tap means: its message's, or the one with its nonce. */
  private tappedKey(pending: PendingMap, tap: IncomingTap): string | undefined {
    if (tap.message_id !== undefined) {
      return pendingKey(tap.chat_id, tap.message_id);
    }
    return Object.entries(pending).find(
      ([, q]) => q.nonce === tap.nonce && q.chat_id === tap.chat_id,
    )?.[0];
  }

  /**
   * Posts the confirmation of an answer the `answer` op recorded under `key` and removes
   * the question's buttons, unless that was done already (`confirmed`); then marks it done.
   * Best effort: a failed post leaves it unconfirmed, for the repeat or the next tap. A stop
   * between the post and the mark posts the confirmation again, unless the service drops a
   * repeated idempotency key.
   */
  private async confirmAnswer(key: string): Promise<void> {
    const due = await this.withPending((pending) => {
      const q = pending[key];
      return Promise.resolve(
        q?.answered === undefined || q.answered.confirmed === true || !q.answered.emitted
          ? undefined
          : { q, answered: q.answered },
      );
    });
    if (due === undefined) {
      return;
    }
    const { q, answered } = due;
    const messageId = this.idOf(q.chat_id, key);
    await this.takeButtons(q, messageId, answered.choice);
    try {
      await this.notice(
        q.chat_id,
        messageId,
        recordedFor(answered.choice, answered.from),
        answered.ref === null ? undefined : `${answered.ref}#confirm`,
      );
    } catch (err) {
      this.log(`chat: could not confirm the answer: ${errorText(err)}`);
      return;
    }
    await this.withPending(async (pending) => {
      const stored = pending[key]?.answered;
      if (stored !== undefined) {
        stored.confirmed = true;
        try {
          await this.savePending(pending);
        } catch (err) {
          this.log(`chat: could not store that the answer was confirmed: ${errorText(err)}`);
        }
      }
    });
  }

  /** Posts a line of the connector's own in reply to a question. */
  private async notice(
    chatId: string,
    replyTo: MessageId,
    text: string,
    key?: string,
  ): Promise<void> {
    await this.driver.post({
      chat_id: chatId,
      text,
      parse_mode: undefined,
      reply_to: replyTo,
      idempotency_key: key,
    });
  }

  /** Takes the buttons off a question; best effort. */
  private async takeButtons(
    q: QuestionState,
    messageId: MessageId,
    choice: string | null,
  ): Promise<void> {
    try {
      await this.driver.closeQuestion?.({
        chat_id: q.chat_id,
        message_id: messageId,
        text: q.text ?? '',
        options: [...q.options],
        choice,
      });
    } catch (err) {
      this.log(`chat: could not remove the buttons: ${errorText(err)}`);
    }
  }

  /**
   * Emits the `chat.reply` of an answer the `answer` op recorded on `question`, unless it
   * went out already. A failure is transient: the answer is recorded, so a repeat emits it
   * under the same `dedup_key`. False when another answer had reached the core before it:
   * the question is then forgotten.
   */
  private async settle(pending: PendingMap, key: string, question: Pending): Promise<boolean> {
    const answered = question.answered;
    if (answered === undefined || answered.emitted) {
      return true;
    }
    const messageId = this.idOf(question.chat_id, key);
    let took: boolean;
    try {
      took = await this.emitReply(question, messageId, answered.choice, {
        text: answered.choice,
        from: answered.from,
        answer_message_id: answered.answer_message_id,
        ref: answered.ref,
      });
    } catch (err) {
      throw new TransientError(
        `the answer to question ${String(messageId)} is recorded, but its chat.reply is not out yet: ${errorText(err)}`,
        { cause: err },
      );
    }
    if (took) {
      answered.emitted = true;
    } else {
      // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
      delete pending[key];
    }
    try {
      await this.savePending(pending);
    } catch (err) {
      // The event is out; a later settle emits it again under its dedup_key, which the core drops.
      this.log(
        `chat: could not store that question ${String(messageId)} was answered: ${errorText(err)}`,
      );
    }
    this.log(
      took
        ? `chat: question ${String(messageId)} answered for user ${String(answered.from.id)}: ${answered.choice}`
        : `chat: question ${String(messageId)} was already answered`,
    );
    return took;
  }

  /** Emits the answer and forgets the question; false when the core had another answer already. */
  private async record(
    pending: PendingMap,
    key: string,
    question: Pending,
    choice: string,
    answer: { text: string; from: From; answer_message_id: MessageId | null },
  ): Promise<boolean> {
    const messageId = this.idOf(question.chat_id, key);
    const first = await this.emitReply(question, messageId, choice, { ...answer, ref: null });
    // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
    delete pending[key];
    await this.savePending(pending);
    this.log(
      first
        ? `chat: question ${String(messageId)} answered: ${choice}`
        : `chat: question ${String(messageId)} was already answered`,
    );
    return first;
  }

  /** Emits the `chat.reply`; false when another answer has its place (`tookReply`). */
  private async emitReply(
    question: Pending,
    messageId: MessageId,
    choice: string,
    answer: {
      text: string;
      from: From;
      answer_message_id: MessageId | null;
      ref: string | null;
    },
  ): Promise<boolean> {
    const payload: ChatReplyPayload = {
      correlation_id: question.correlation_id,
      approved: question.options[0] === choice,
      choice,
      text: answer.text,
      from: answer.from,
      message_id: messageId,
      chat_id: question.chat_id,
      answer_message_id: answer.answer_message_id,
      ref: answer.ref,
      ...(question.question_id === undefined ? {} : { question_id: question.question_id }),
    };
    const out = await this.core.emitEvent({
      type: 'chat.reply',
      ...(question.correlation_id === null ? {} : { correlation_id: question.correlation_id }),
      dedup_key: replyDedupKey(question, messageId),
      payload: payload as JsonValue,
    });
    return tookReply(out, payload);
  }

  private logRefused(questionId: MessageId, userId: number | string | null): void {
    this.log(
      `chat: ignoring an answer to question ${String(questionId)} from user ${String(userId)} (not in approvers)`,
    );
  }

  private targetChat(chatId: string | number | undefined): string {
    if (chatId === undefined) {
      return this.rules.chat_id;
    }
    const id = String(chatId);
    if (!this.allowed.has(id)) {
      throw new Error('chat_id is not the configured chat_id or one of allowed_chat_ids');
    }
    return id;
  }

  /** `reply_to` as the service knows it; refuses another service's id before anything is posted. */
  private replyTarget(replyTo: MessageId | undefined): MessageId | undefined {
    if (replyTo === undefined) {
      return undefined;
    }
    const id = this.driver.messageId(replyTo);
    if (id === undefined) {
      throw new Error(`reply_to must be ${this.driver.idName}`);
    }
    return id;
  }

  /** The message id in a `pending` key, in the service's own type. */
  private idOf(chatId: string, key: string): MessageId {
    const id = key.slice(chatId.length + 1);
    return this.driver.messageId(id) ?? id;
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
    await savePendingState(this.core, pending, this.rules.pending_limit);
  }
}

function pendingKey(chatId: string, messageId: MessageId): string {
  return `${chatId}:${String(messageId)}`;
}

/** A key for one part of the message `ref` names; undefined without a ref. */
function partKey(ref: string | undefined, part: number): string | undefined {
  return ref === undefined ? undefined : `${ref}#${String(part)}`;
}
