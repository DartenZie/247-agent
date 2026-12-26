/**
 * A thin client of the WhatsApp Business Cloud API (Graph API) for one business number.
 * The token goes in a header and is redacted from every error.
 */
import {
  createJsonClient,
  HttpTransportError,
  isTransientHttpError,
  type FetchLike,
  type JsonResponse,
} from '@247-agent/connector-sdk';

import type { WhatsAppConfig } from './config.js';

/** "More than 24 hours have passed since the recipient last replied to the sender number." */
export const WINDOW_CLOSED = 131047;
/** Too many messages to one person: one every 6 seconds is the steady pace. */
const PAIR_LIMIT = 131056;
const THROUGHPUT_LIMIT = 130429;
/** App and account request limits count over an hour. */
const RATE_LIMITS = new Set([4, 80007, PAIR_LIMIT, THROUGHPUT_LIMIT]);
/** The service is temporarily unavailable. */
const UNAVAILABLE = new Set([131016, 133004]);

export const WINDOW_HINT =
  'WhatsApp delivers a free-form message only within 24 hours of the last message the person wrote. Ask them to write to the business number, or configure `template`';

/** An error object of the Graph API, in a response or in a webhook. */
export interface GraphError {
  code?: number | undefined;
  title?: string | undefined;
  message?: string | undefined;
  error_data?: { details?: string | undefined } | undefined;
}

/** One line for a Graph API error, with what to do about a closed window. */
export function describeError(e: GraphError): string {
  const what = e.message ?? e.title ?? 'request failed';
  const details = e.error_data?.details;
  const code = e.code === undefined ? '' : ` (${String(e.code)})`;
  return (
    what +
    (details === undefined || details === what ? '' : `: ${details}`) +
    code +
    (e.code === WINDOW_CLOSED ? `. ${WINDOW_HINT}` : '')
  );
}

export class WhatsAppError extends Error {
  /** The Graph API's error code; 0 without one. */
  readonly code: number;
  /** Worth retrying. The API has no idempotency key, so a send that may have gone out is not. */
  readonly transient: boolean;
  /** How long to wait after a rate limit, when the answer or the documented pace says. */
  readonly retryAfterMs: number | undefined;

  constructor(
    message: string,
    opts: {
      status: number;
      idempotent: boolean;
      code?: number | undefined;
      retryAfter?: string | null;
      cause?: unknown;
    },
  ) {
    super(message);
    this.name = 'WhatsAppError';
    this.code = opts.code ?? 0;
    const limited = opts.status === 429 || RATE_LIMITS.has(this.code);
    this.transient = isTransientHttpError({
      status: limited ? 429 : UNAVAILABLE.has(this.code) ? 503 : opts.status,
      idempotent: opts.idempotent,
      cause: opts.cause,
    });
    const seconds = Number(opts.retryAfter ?? '');
    this.retryAfterMs = !limited
      ? undefined
      : seconds > 0
        ? seconds * 1000
        : this.code === PAIR_LIMIT
          ? 6000
          : this.code === THROUGHPUT_LIMIT
            ? 1000
            : undefined;
  }
}

export interface WhatsAppApi {
  /** The business number, for the startup log line; fails on a bad token or id. */
  whoAmI(): Promise<string>;
  /** Posts a message object to a person and returns its id. */
  send(to: string, message: Record<string, unknown>): Promise<string>;
  /** Shows typing as an answer to `messageId`, which also marks it as read. */
  typing(messageId: string): Promise<void>;
}

export function createWhatsAppApi(
  config: Pick<
    WhatsAppConfig,
    'access_token' | 'api_base' | 'api_version' | 'phone_number_id' | 'timeout'
  >,
  fetch?: FetchLike,
): WhatsAppApi {
  const http = createJsonClient({
    secrets: [config.access_token],
    placeholder: '<token>',
    headers: { authorization: `Bearer ${config.access_token}` },
    ...(fetch === undefined ? {} : { fetch }),
  });
  const base = `${config.api_base}/${config.api_version}/${config.phone_number_id}`;

  async function call(
    what: string,
    req: { method: string; path: string; body?: unknown; idempotent: boolean },
  ): Promise<Record<string, unknown>> {
    const { idempotent } = req;
    let res: JsonResponse;
    try {
      res = await http.request({
        method: req.method,
        url: base + req.path,
        body: req.body,
        timeoutMs: config.timeout,
      });
    } catch (err) {
      throw err instanceof HttpTransportError
        ? new WhatsAppError(`${what}: ${err.message}`, { status: 0, idempotent, cause: err })
        : err;
    }
    const body = (typeof res.body === 'object' ? res.body : null) as
      (Record<string, unknown> & { error?: GraphError }) | null;
    if (!res.ok || body === null || body.error !== undefined) {
      const text =
        body?.error === undefined
          ? `unexpected answer (HTTP ${String(res.status)})`
          : describeError(body.error);
      throw new WhatsAppError(`${what}: ${http.redact(text)}`, {
        status: res.status,
        idempotent,
        code: body?.error?.code,
        retryAfter: res.headers.get('retry-after'),
      });
    }
    return body;
  }

  return {
    async whoAmI() {
      const me = await call('phone number', {
        method: 'GET',
        path: '?fields=display_phone_number,verified_name',
        idempotent: true,
      });
      return [me.verified_name, me.display_phone_number]
        .filter((v) => typeof v === 'string')
        .join(' ');
    },
    async send(to, message) {
      const sent = (await call('send', {
        method: 'POST',
        path: '/messages',
        body: {
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          ...(/^\d+$/.test(to) ? { to } : { recipient: to }),
          ...message,
        },
        idempotent: false,
      })) as { messages?: { id?: string }[] };
      const id = sent.messages?.[0]?.id;
      if (id === undefined) {
        throw new Error('send: WhatsApp returned no message id');
      }
      return id;
    },
    async typing(messageId) {
      await call('typing', {
        method: 'POST',
        path: '/messages',
        body: {
          messaging_product: 'whatsapp',
          status: 'read',
          message_id: messageId,
          typing_indicator: { type: 'text' },
        },
        idempotent: true,
      });
    },
  };
}
