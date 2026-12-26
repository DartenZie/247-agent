/**
 * A thin Messaging API client over `fetch`. A push with an idempotency key carries it as
 * `X-Line-Retry-Key`: LINE runs it once within 24 hours and answers a repeat with 409 and
 * the ids of the messages the first one posted, which counts as success here.
 */
import { createHash } from 'node:crypto';

import {
  createJsonClient,
  HttpTransportError,
  isTransientHttpError,
  type FetchLike,
  type JsonResponse,
} from '@247-agent/connector-sdk';

/** The wait after a rate-limit error without `retry-after`; LINE documents no such header. */
const RATE_LIMIT_WAIT_MS = 1000;
/** What a 429 says when the month's messages are used up, against a passing rate limit. */
const QUOTA = /monthly limit/i;

export class LineError extends Error {
  /** The HTTP status, or 0 for a transport failure. */
  readonly status: number;
  readonly transient: boolean;
  /** The wait a rate limit asks for; undefined for any other error, an exhausted quota included. */
  readonly rateLimitMs: number | undefined;

  constructor(
    what: string,
    status: number,
    description: string,
    opts: { idempotent: boolean; retryAfter?: string | null; cause?: unknown },
  ) {
    super(`${what}: ${description}${status > 0 ? ` (${String(status)})` : ''}`);
    this.name = 'LineError';
    this.status = status;
    const quota = status === 429 && QUOTA.test(description);
    this.transient =
      !quota && isTransientHttpError({ status, idempotent: opts.idempotent, cause: opts.cause });
    const seconds = Number(opts.retryAfter ?? NaN);
    this.rateLimitMs =
      status !== 429 || quota ? undefined : seconds > 0 ? seconds * 1000 : RATE_LIMIT_WAIT_MS;
  }
}

/** A posted message: its id, and the token that quotes it. */
export interface Sent {
  id: string;
  quoteToken: string | undefined;
}

export interface BotInfo {
  userId: string;
  basicId: string;
  displayName: string;
}

export interface LineApi {
  botInfo(): Promise<BotInfo>;
  /** Posts one message object to a user, group or room. Counts toward the monthly quota. */
  push(to: string, message: Record<string, unknown>, idempotencyKey?: string): Promise<Sent>;
  /** Answers a webhook event; free of charge, once per token. */
  reply(replyToken: string, message: Record<string, unknown>): Promise<void>;
  /** Shows the loading animation in a one-to-one chat. */
  loading(userId: string, seconds: number): Promise<void>;
  /** The display name of a user as `chatId` shows it. */
  displayName(chatId: string, userId: string, timeoutMs: number): Promise<string | undefined>;
}

export interface LineClientOptions {
  token: string;
  /** Never sent; redacted should LINE ever echo it. */
  secret: string;
  apiBase: string;
  timeoutMs: number;
  fetch?: FetchLike | undefined;
}

/** `X-Line-Retry-Key` must be a UUID: one derived from the target and the caller's key. */
export function retryKey(to: string, key: string): string {
  const h = createHash('sha256').update(`${to}\n${key}`).digest('hex');
  // Version 8 (custom), RFC 4122 variant.
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

interface Request {
  /** What to call the request in an error. */
  what: string;
  method: 'GET' | 'POST';
  path: string;
  body?: unknown;
  headers?: Record<string, string>;
  idempotent: boolean;
  /** Statuses besides 2xx that are no error. */
  accept?: number;
  timeoutMs?: number;
}

export function createLineApi(opts: LineClientOptions): LineApi {
  const http = createJsonClient({
    secrets: [opts.token, opts.secret],
    headers: { authorization: `Bearer ${opts.token}` },
    ...(opts.fetch === undefined ? {} : { fetch: opts.fetch }),
  });

  const request = async (r: Request): Promise<unknown> => {
    let res: JsonResponse;
    try {
      res = await http.request({
        method: r.method,
        url: `${opts.apiBase}${r.path}`,
        body: r.body,
        headers: r.headers,
        timeoutMs: r.timeoutMs ?? opts.timeoutMs,
      });
    } catch (err) {
      throw err instanceof HttpTransportError
        ? new LineError(r.what, 0, err.message, { idempotent: r.idempotent, cause: err })
        : err;
    }
    if (!res.ok && res.status !== r.accept) {
      throw new LineError(r.what, res.status, http.redact(describe(res.body)), {
        idempotent: r.idempotent,
        retryAfter: res.headers.get('retry-after'),
      });
    }
    return res.body;
  };

  return {
    async botInfo() {
      return (await request({
        what: 'get bot info',
        method: 'GET',
        path: '/v2/bot/info',
        idempotent: true,
      })) as BotInfo;
    },

    async push(to, message, idempotencyKey) {
      const keyed = idempotencyKey !== undefined;
      const body = (await request({
        what: 'push message',
        method: 'POST',
        path: '/v2/bot/message/push',
        body: { to, messages: [message] },
        ...(keyed
          ? { headers: { 'x-line-retry-key': retryKey(to, idempotencyKey) }, accept: 409 }
          : {}),
        idempotent: keyed,
      })) as { sentMessages?: { id?: string | number; quoteToken?: string }[] } | null | undefined;
      const sent = body?.sentMessages?.[0];
      if (sent?.id === undefined) {
        // LINE took the message, so this is final: a retry would hear the same.
        throw new Error('push message: LINE accepted the message but named no message id');
      }
      return { id: String(sent.id), quoteToken: sent.quoteToken };
    },

    async reply(replyToken, message) {
      await request({
        what: 'reply',
        method: 'POST',
        path: '/v2/bot/message/reply',
        body: { replyToken, messages: [message] },
        idempotent: false,
      });
    },

    async loading(userId, seconds) {
      await request({
        what: 'show the loading animation',
        method: 'POST',
        path: '/v2/bot/chat/loading/start',
        body: { chatId: userId, loadingSeconds: seconds },
        idempotent: true,
      });
    },

    async displayName(chatId, userId, timeoutMs) {
      const chat = encodeURIComponent(chatId);
      const user = encodeURIComponent(userId);
      const body = (await request({
        what: 'get profile',
        method: 'GET',
        path: chatId.startsWith('C')
          ? `/v2/bot/group/${chat}/member/${user}`
          : chatId.startsWith('R')
            ? `/v2/bot/room/${chat}/member/${user}`
            : `/v2/bot/profile/${user}`,
        idempotent: true,
        timeoutMs,
      })) as { displayName?: string } | null | undefined;
      return body?.displayName;
    },
  };
}

/** The error text of a LINE error body: `message` and its `details`. */
function describe(body: unknown): string {
  const b = body as
    { message?: unknown; details?: { message?: string; property?: string }[] } | null | undefined;
  if (typeof b?.message !== 'string') {
    return 'request failed';
  }
  const details = (Array.isArray(b.details) ? b.details : [])
    .map((d) => [d.property, d.message].filter((s) => s !== undefined).join(': '))
    .filter((s) => s !== '');
  return details.length === 0 ? b.message : `${b.message}: ${details.join('; ')}`;
}
