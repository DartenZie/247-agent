/**
 * The LINE backend: a `ChatDriver` over the Messaging API, and the webhook handler that
 * gives messages and postbacks to the engine.
 */
import { CoreApiError } from '@247-agent/connector-sdk';

import { ChatEngine, tapNotice, type ChatDriver, type TapResult } from '../shared/engine.js';
import {
  header,
  HookRefused,
  jsonBody,
  type HookRequest,
  type HookResponse,
} from '../shared/http.js';
import { htmlToPlain } from '../shared/markup.js';
import { decodeCallback } from '../shared/options.js';
import { utf16Length } from '../shared/split.js';
import { errorText } from '../shared/state.js';
import type { CoreLike, From, MessageId, ParseMode } from '../shared/types.js';
import { LineError, type LineApi } from './api.js';
import { LINE_MAX_OPTIONS, type LineConfig } from './config.js';
import { LineMemory } from './memory.js';
import { questionMessage } from './question.js';
import { eventChat, validSignature, type LineEvent } from './webhook.js';

/** LINE's limit for a text message, in UTF-16 code units. */
export const LINE_TEXT_LIMIT = 5000;
/** The shortest the loading animation runs. */
const LOADING_SECONDS = 5;
/** LINE gives up on a webhook after 2 seconds, so a name must come fast or not at all. */
const NAME_TIMEOUT_MS = 1000;
const NAME_TTL_MS = 60 * 60_000;
const NAME_RETRY_MS = 60_000;
const NAMES_LIMIT = 1000;
/** Webhook events remembered, to recognise a repeated delivery. */
const SEEN_LIMIT = 1000;

const NO_USER_NOTICE =
  'LINE did not say who tapped. Reply to the question with the text of an option instead.';

/** Posting on LINE. A quote needs the token `memory` keeps for the message. */
export function lineDriver(
  api: LineApi,
  memory: LineMemory,
  log: (line: string) => void,
): ChatDriver {
  /** LINE renders no markup, so nothing in a plain text can become a mention or a format. */
  const plain = (text: string, mode: ParseMode | undefined): string =>
    mode === 'HTML' ? htmlToPlain(text) : text;

  const quote = async (
    chatId: string,
    messageId: MessageId | undefined,
  ): Promise<{ quoteToken?: string }> => {
    if (messageId === undefined) {
      return {};
    }
    try {
      const quoteToken = await memory.quoteToken(chatId, String(messageId));
      if (quoteToken !== undefined) {
        return { quoteToken };
      }
      log(`chat: no quote token for message ${String(messageId)}; answering without a quote`);
    } catch (err) {
      log(`chat: could not read quote tokens: ${errorText(err)}`);
    }
    return {};
  };

  return {
    textLimit: LINE_TEXT_LIMIT,
    measure: utf16Length,
    maxOptions: LINE_MAX_OPTIONS,
    taps: true,
    numbered: false,
    idName: 'a LINE message id (a string of digits) on the line backend',
    messageId: (id) => {
      // A number beyond 2^53 has lost digits already.
      const text = typeof id === 'string' || Number.isSafeInteger(id) ? String(id) : '';
      return /^\d+$/.test(text) ? text : undefined;
    },
    post: async (m) => {
      const sent = await api.push(
        m.chat_id,
        {
          type: 'text',
          text: plain(m.text, m.parse_mode),
          ...(await quote(m.chat_id, m.reply_to)),
        },
        m.idempotency_key,
      );
      memory.remember(m.chat_id, sent.id, sent.quoteToken);
      return sent.id;
    },
    // A Flex Message cannot quote, so `reply_to` has no effect on a question.
    postQuestion: async (q) => {
      const sent = await api.push(
        q.chat_id,
        questionMessage(plain(q.text, q.parse_mode), q.options, q.nonce),
        q.idempotency_key,
      );
      await memory.addQuestion({
        nonce: q.nonce,
        chat_id: q.chat_id,
        message_id: sent.id,
        quote_token: sent.quoteToken ?? null,
      });
      return sent.id;
    },
    typing: async (chatId) => {
      if (chatId.startsWith('U')) {
        await api.loading(chatId, LOADING_SECONDS);
      }
    },
    // No `closeQuestion`: LINE cannot change a sent message. A late tap is told it is late.
    rateLimitMs: (err) => (err instanceof LineError ? err.rateLimitMs : undefined),
  };
}

export class LineBot extends ChatEngine {
  private readonly config: LineConfig;
  private readonly api: LineApi;
  private readonly memory: LineMemory;
  private readonly names = new Map<string, { name: string; until: number }>();
  /** Handling per `webhookEventId`; a failed one is forgotten, so its redelivery runs. */
  private readonly seen = new Map<string, Promise<void>>();

  constructor(opts: {
    config: LineConfig;
    api: LineApi;
    core: CoreLike;
    log: (line: string) => void;
    sleep?: (ms: number) => Promise<void>;
  }) {
    const memory = new LineMemory(opts.core, opts.config.pending_limit);
    super({ ...opts, driver: lineDriver(opts.api, memory, opts.log) });
    this.config = opts.config;
    this.api = opts.api;
    this.memory = memory;
  }

  /**
   * One webhook request: checks the signature, then takes every event in it. Throws when an
   * event was not taken, so the answer is a 503 and LINE delivers the webhook again.
   */
  async webhook(req: HookRequest): Promise<HookResponse> {
    if (req.method !== 'POST') {
      return { status: 405 };
    }
    const signature = header(req.headers, 'x-line-signature');
    if (!validSignature(req.raw, signature, this.config.channel_secret)) {
      throw new HookRefused(401, 'the X-Line-Signature is missing or wrong; check channel_secret');
    }
    const { events } = jsonBody(req.raw);
    let failure: unknown;
    // The console's Verify button sends no event at all.
    for (const event of Array.isArray(events) ? (events as LineEvent[]) : []) {
      try {
        await this.once(event);
      } catch (err) {
        // The other events still count. A refusal of the core ends in a 200, so it must
        // not hide a failure that a redelivery can mend.
        this.log(`chat: LINE event ${event.webhookEventId ?? '?'} not taken: ${errorText(err)}`);
        if (failure === undefined || refused(failure)) {
          failure = err;
        }
      }
    }
    if (failure !== undefined) {
      throw failure instanceof Error ? failure : new Error(errorText(failure));
    }
    return { status: 200 };
  }

  /** Handles an event once, however often and however concurrently LINE delivers it. */
  private once(event: LineEvent): Promise<void> {
    const id = event.webhookEventId;
    if (id === undefined) {
      return this.take(event);
    }
    const known = this.seen.get(id);
    if (known !== undefined) {
      return known;
    }
    const run = this.take(event);
    this.seen.set(id, run);
    run.catch(() => this.seen.delete(id));
    trim(this.seen, SEEN_LIMIT);
    return run;
  }

  private async take(event: LineEvent): Promise<void> {
    const chatId = eventChat(event);
    if (event.mode !== 'active' || chatId === undefined) {
      return;
    }
    if (event.type === 'message') {
      await this.takeMessage(event, chatId);
    } else if (event.type === 'postback') {
      await this.takeTap(event, chatId);
    }
  }

  private async takeMessage(event: LineEvent, chatId: string): Promise<void> {
    const m = event.message;
    if (m?.type !== 'text' || m.id === undefined || (m.text ?? '').trim() === '') {
      return;
    }
    if (!this.accepts(chatId)) {
      return;
    }
    this.memory.remember(chatId, m.id, m.quoteToken);
    await this.message({
      chat_id: chatId,
      message_id: m.id,
      text: m.text ?? '',
      from: await this.sender(chatId, event.source?.userId),
      date: new Date(event.timestamp ?? Date.now()).toISOString(),
      reply_to: m.quotedMessageId ?? null,
      // LINE marks no forwards.
      forwarded: false,
    });
  }

  private async takeTap(event: LineEvent, chatId: string): Promise<void> {
    const data = decodeCallback(event.postback?.data ?? '');
    if (data === undefined || !this.accepts(chatId, 'callback')) {
      return;
    }
    const question = await this.memory.question(data.nonce);
    const from = await this.sender(chatId, event.source?.userId);
    const result = await this.tap({
      chat_id: chatId,
      nonce: data.nonce,
      index: data.index,
      from,
    });
    if (result.status === 'closed' && event.deliveryContext?.isRedelivery === true) {
      // Most likely this very tap, recorded at its first delivery.
      return;
    }
    // Not awaited: LINE waits 2 seconds for the webhook's answer.
    void this.notify(event.replyToken, result, from, question?.quote_token);
  }

  /** Tells the person what became of the tap, with a reply, which costs no quota. */
  private async notify(
    replyToken: string | undefined,
    result: TapResult,
    from: From,
    quoteToken: string | null | undefined,
  ): Promise<void> {
    if (replyToken === undefined || result.status === 'ignored') {
      return;
    }
    const text =
      result.status === 'refused' && from.id === null ? NO_USER_NOTICE : tapNotice(result);
    try {
      await this.api.reply(replyToken, {
        type: 'text',
        text,
        ...(typeof quoteToken === 'string' ? { quoteToken } : {}),
      });
    } catch (err) {
      this.log(`chat: could not answer a tap: ${errorText(err)}`);
    }
  }

  /** The user with their display name, or with the id in its place when LINE gives none. */
  private async sender(chatId: string, userId: string | undefined): Promise<From> {
    if (userId === undefined) {
      return { id: null, name: 'unknown', username: null };
    }
    const key = `${chatId}:${userId}`;
    const known = this.names.get(key);
    if (known !== undefined && known.until > Date.now()) {
      return { id: userId, name: known.name, username: null };
    }
    let name: string | undefined;
    try {
      name = await this.api.displayName(chatId, userId, NAME_TIMEOUT_MS);
    } catch (err) {
      this.log(`chat: could not read the name of user ${userId}: ${errorText(err)}`);
    }
    const until = Date.now() + (name === undefined ? NAME_RETRY_MS : NAME_TTL_MS);
    this.names.set(key, { name: name ?? known?.name ?? userId, until });
    trim(this.names, NAMES_LIMIT);
    return { id: userId, name: name ?? known?.name ?? userId, username: null };
  }
}

/** Whether the core refused an event for good. */
function refused(err: unknown): boolean {
  return err instanceof CoreApiError && err.status >= 400 && err.status < 500;
}

/** Drops the oldest entries over `limit`. */
function trim(map: Map<string, unknown>, limit: number): void {
  for (const oldest of map.keys()) {
    if (map.size <= limit) {
      return;
    }
    map.delete(oldest);
  }
}
