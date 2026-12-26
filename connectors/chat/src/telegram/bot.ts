/**
 * The Telegram backend: a `ChatDriver` over the Bot API and the long-poll loop that hands
 * messages and button taps to the engine. Its cursor is `offset`, the next `update_id`.
 */
import { ChatEngine, tapNotice, type ChatDriver } from '../shared/engine.js';
import { decodeCallback } from '../shared/options.js';
import { utf16Length } from '../shared/split.js';
import { coreUnreachable, errorText } from '../shared/state.js';
import type { CoreLike, MessageId, ParseMode } from '../shared/types.js';
import type { TelegramConfig } from './config.js';
import { TelegramError, type TelegramApi } from './telegram.js';
import type { TgUpdate, TgUser } from './types.js';
import { classifyUpdate, inlineKeyboard } from './updates.js';

export const STATE_OFFSET = 'offset';
/** Telegram's limit for a message, in UTF-16 code units ("1-4096 characters"). */
export const TELEGRAM_TEXT_LIMIT = 4096;

const BACKOFF_MIN_MS = 1000;
const BACKOFF_MAX_MS = 30_000;
/** A poison update is skipped after this many failed attempts. */
const MAX_UPDATE_ATTEMPTS = 3;

/** Posting on Telegram. The Bot API has no idempotency key, so `idempotency_key` is unused. */
export function telegramDriver(api: TelegramApi): ChatDriver {
  const sendMessage = async (
    m: {
      chat_id: string;
      text: string;
      parse_mode: ParseMode | undefined;
      reply_to: MessageId | undefined;
    },
    extra: Record<string, unknown> = {},
  ): Promise<MessageId> => {
    const sent = await api.call<{ message_id: number }>('sendMessage', {
      chat_id: m.chat_id,
      text: m.text,
      ...(m.parse_mode === undefined ? {} : { parse_mode: m.parse_mode }),
      ...(m.reply_to === undefined ? {} : { reply_parameters: { message_id: m.reply_to } }),
      ...extra,
    });
    return sent.message_id;
  };
  return {
    textLimit: TELEGRAM_TEXT_LIMIT,
    measure: utf16Length,
    maxOptions: 20,
    taps: true,
    numbered: false,
    idName: 'a Telegram message id (a number) on the telegram backend',
    messageId: (id) => {
      const n = typeof id === 'number' ? id : /^\d+$/.test(id) ? Number(id) : NaN;
      return Number.isSafeInteger(n) ? n : undefined;
    },
    post: (m) => sendMessage(m),
    postQuestion: (q) =>
      sendMessage(q, { reply_markup: { inline_keyboard: inlineKeyboard(q.options, q.nonce) } }),
    typing: async (chat_id) => {
      await api.call('sendChatAction', { chat_id, action: 'typing' });
    },
    closeQuestion: async (q) => {
      await api.call('editMessageReplyMarkup', {
        chat_id: q.chat_id,
        message_id: q.message_id,
        reply_markup: { inline_keyboard: [] },
      });
    },
    rateLimitMs: (err) =>
      err instanceof TelegramError && err.code === 429 && err.retryAfter !== undefined
        ? err.retryAfter * 1000
        : undefined,
  };
}

export class ChatBot extends ChatEngine {
  private offset: number | undefined;
  private offsetLoaded = false;
  private stopped = false;
  private failing: { update_id: number; attempts: number } | undefined;

  constructor(
    private readonly config: TelegramConfig,
    private readonly api: TelegramApi,
    core: CoreLike,
    log: (line: string) => void,
    sleepFn?: (ms: number) => Promise<void>,
  ) {
    super({ config, driver: telegramDriver(api), core, log, sleep: sleepFn });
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
    if (incoming.kind === 'message') {
      await this.message(incoming);
    } else if (incoming.kind === 'callback' && this.accepts(incoming.chat_id, 'callback')) {
      const { nonce, index } = decodeCallback(incoming.data) ?? { nonce: '', index: -1 };
      await this.tap(
        {
          chat_id: incoming.chat_id,
          message_id: incoming.message_id,
          nonce,
          index,
          from: incoming.from,
        },
        // Before the buttons go: the tapped one shows a spinner until it is answered.
        (result) => this.ack(incoming.query_id, tapNotice(result)),
      );
    }
  }

  private async ack(queryId: string, text: string): Promise<void> {
    try {
      await this.api.call('answerCallbackQuery', { callback_query_id: queryId, text });
    } catch (err) {
      this.log(`chat: answerCallbackQuery failed: ${errorText(err)}`);
    }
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
}

/** The bot's own identity, for the startup log line (never the token). */
export async function whoAmI(api: TelegramApi): Promise<string> {
  const me = await api.call<TgUser>('getMe');
  return me.username === undefined ? me.first_name : `@${me.username}`;
}
