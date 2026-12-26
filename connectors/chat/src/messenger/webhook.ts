/**
 * Meta's webhook: the verification request, the signature check, and what each event means
 * for the engine. The answer is a 200 only once the core has the events; Meta repeats a
 * failed delivery, and the core drops what it already has by `message_id`.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

import { CoreApiError } from '@247-agent/connector-sdk';

import { mayAnswer } from '../shared/config.js';
import { tapNotice, type ChatDriver, type ChatEngine, type TapResult } from '../shared/engine.js';
import {
  header,
  HookRefused,
  jsonBody,
  type HookRequest,
  type HookResponse,
} from '../shared/http.js';
import { decodeCallback, matchNumbered } from '../shared/options.js';
import { errorText } from '../shared/state.js';
import type { From } from '../shared/types.js';
import type { MessengerConfig } from './config.js';
import { listsOptions } from './driver.js';
import type { Profiles } from './profiles.js';

/** Taps remembered so a repeated delivery is not told "already answered". */
const TAPS_KEPT = 200;

interface MessagingEvent {
  sender?: { id?: string };
  recipient?: { id?: string };
  timestamp?: number | string;
  message?: {
    mid?: string;
    text?: string;
    is_echo?: boolean;
    quick_reply?: { payload?: unknown };
    reply_to?: { mid?: string };
  };
  postback?: { mid?: string; payload?: unknown };
}

interface Entry {
  id?: string;
  messaging?: MessagingEvent[];
  standby?: unknown[];
}

/** Whether `signature` (`sha256=<hex>`) is the app secret's HMAC of the bytes as received. */
export function signed(raw: Buffer, signature: string | undefined, appSecret: string): boolean {
  const hex = /^sha256=([0-9a-f]{64})$/i.exec(signature ?? '')?.[1];
  return (
    hex !== undefined &&
    timingSafeEqual(createHmac('sha256', appSecret).update(raw).digest(), Buffer.from(hex, 'hex'))
  );
}

function sameSecret(a: string, b: string): boolean {
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && timingSafeEqual(x, y);
}

export class Webhook {
  private readonly taps = new Map<string, Promise<void>>();
  private readonly told = new Set<string>();

  constructor(
    private readonly config: MessengerConfig,
    private readonly engine: ChatEngine,
    private readonly driver: ChatDriver,
    private readonly profiles: Pick<Profiles, 'name'>,
    private readonly log: (line: string) => void,
  ) {}

  /** One HTTP request; throws `HookRefused`, or the core's error for a redelivery. */
  async handle(req: HookRequest): Promise<HookResponse> {
    if (req.method === 'GET') {
      return this.verify(req.query);
    }
    if (!signed(req.raw, header(req.headers, 'x-hub-signature-256'), this.config.app_secret)) {
      throw new HookRefused(401, 'the signature is missing or wrong');
    }
    const body = jsonBody(req.raw);
    if (body.object !== 'page' || !Array.isArray(body.entry)) {
      this.once(`ignoring webhooks for ${JSON.stringify(body.object)}, not for a page`);
      return { status: 200 };
    }
    for (const entry of body.entry as Entry[]) {
      if (entry.id !== this.config.page_id) {
        this.once('ignoring webhooks for a page other than page_id');
        continue;
      }
      if (entry.standby !== undefined) {
        this.once('ignoring messages of conversations another app controls (standby)');
      }
      for (const event of entry.messaging ?? []) {
        try {
          await this.event(event);
        } catch (err) {
          // The core refused this one for good; the rest of the batch must still get in.
          if (!(err instanceof CoreApiError && err.status >= 400 && err.status < 500)) {
            throw err;
          }
          this.log(`chat: the core refused a Messenger event: ${errorText(err)}`);
        }
      }
    }
    return { status: 200, body: 'EVENT_RECEIVED' };
  }

  private verify(query: URLSearchParams): HookResponse {
    const challenge = query.get('hub.challenge');
    if (
      query.get('hub.mode') !== 'subscribe' ||
      challenge === null ||
      !sameSecret(query.get('hub.verify_token') ?? '', this.config.verify_token)
    ) {
      throw new HookRefused(403, 'not a verification request with the right verify_token');
    }
    this.log('chat: Meta verified the webhook');
    return { status: 200, body: challenge };
  }

  /** Deliveries, reads, edits, reactions and echoes have no part here and fall through. */
  private async event(event: MessagingEvent): Promise<void> {
    const chat = event.sender?.id;
    if (
      chat === undefined ||
      chat === this.config.page_id ||
      event.recipient?.id !== this.config.page_id
    ) {
      return;
    }
    const { message, postback } = event;
    if (postback !== undefined) {
      const tap = tapOf(postback.payload);
      if (tap === undefined) {
        this.once('ignoring a postback that answers no question (Get Started, a menu item)');
        return;
      }
      const id = postback.mid ?? '';
      // A template's buttons stay in the chat, so every tap gets a word back.
      await this.tap(`${id}:${String(event.timestamp)}:${tap.nonce}`, chat, tap, true);
      return;
    }
    if (message?.mid === undefined || message.is_echo === true) {
      return;
    }
    const tap = tapOf(message.quick_reply?.payload);
    if (tap !== undefined) {
      await this.tap(message.mid, chat, tap, false);
      return;
    }
    const text = message.text ?? '';
    if (text.trim() === '' || !this.engine.accepts(chat)) {
      return;
    }
    const replyTo = message.reply_to?.mid ?? null;
    await this.engine.message({
      chat_id: chat,
      message_id: message.mid,
      text: replyTo === null ? text : await this.byNumber(chat, replyTo, text),
      from: await this.from(chat),
      date: isoDate(event.timestamp),
      reply_to: replyTo,
      forwarded: false,
    });
  }

  /**
   * One tap, once per delivery: a repeat shares the first one's outcome, and a failed one is
   * forgotten so that the repeat runs. The question is found by its nonce: a quick reply's
   * event does not name it.
   */
  private async tap(
    key: string,
    chat: string,
    tap: { nonce: string; index: number },
    always: boolean,
  ): Promise<void> {
    if (!this.engine.accepts(chat, 'tap')) {
      return;
    }
    const running = this.taps.get(key);
    if (running !== undefined) {
      return running;
    }
    const run = (async () => {
      const result = await this.engine.tap({ chat_id: chat, ...tap, from: await this.from(chat) });
      if (always || result.status !== 'recorded') {
        this.tell(chat, result);
      }
    })();
    this.taps.set(key, run);
    try {
      await run;
    } catch (err) {
      this.taps.delete(key);
      throw err;
    }
    const oldest = this.taps.keys().next();
    if (this.taps.size > TAPS_KEPT && oldest.done !== true) {
      this.taps.delete(oldest.value);
    }
  }

  /** Says what a tap did. Not awaited: Meta wants its answer within five seconds. */
  private tell(chat: string, result: TapResult): void {
    this.driver
      .post({
        chat_id: chat,
        text: tapNotice(result),
        parse_mode: undefined,
        reply_to: undefined,
        idempotency_key: undefined,
      })
      .catch((err: unknown) => {
        this.log(`chat: could not say what a tap did: ${errorText(err)}`);
      });
  }

  /** A reply's text, or the option it names by number when the question listed them numbered. */
  private async byNumber(chat: string, replyTo: string, text: string): Promise<string> {
    if (!/^\s*\d{1,2}\s*$/.test(text) || !mayAnswer(this.config, chat)) {
      return text;
    }
    const { questions } = await this.engine.questions({ chat_id: chat });
    const options = questions.find((q) => q.message_id === replyTo)?.options;
    return options !== undefined && listsOptions(options)
      ? (matchNumbered(text, options) ?? text)
      : text;
  }

  private async from(psid: string): Promise<From> {
    return { id: psid, name: await this.profiles.name(psid), username: null };
  }

  private once(line: string): void {
    if (!this.told.has(line)) {
      this.told.add(line);
      this.log(`chat: ${line}`);
    }
  }
}

function tapOf(payload: unknown): { nonce: string; index: number } | undefined {
  return typeof payload === 'string' ? decodeCallback(payload) : undefined;
}

function isoDate(timestamp: number | string | undefined): string {
  const date = new Date(Number(timestamp));
  return (Number.isNaN(date.getTime()) ? new Date() : date).toISOString();
}
