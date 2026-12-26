/**
 * A thin Graph API client for one Page. The token travels in the `Authorization` header and
 * every call carries `appsecret_proof`, so an app that requires it works and a wrong app
 * secret shows at start. Errors never carry a credential and say what Meta's code means.
 */
import { createHmac } from 'node:crypto';

import {
  createJsonClient,
  HttpTransportError,
  isTransientHttpError,
  type FetchLike,
  type JsonResponse,
} from '@247-agent/connector-sdk';

/** Rate limits come as an HTTP 400 with one of these codes, not as a 429. */
const RATE_LIMIT_CODES = new Set([4, 17, 32, 613, 80001, 80006]);
/** The wait for a rate limit whose answer names none. */
const RATE_LIMIT_WAIT_MS = 5000;

const OUTSIDE_WINDOW =
  "outside Messenger's messaging window: a Page may write to a person only within 24 hours of " +
  "that person's last message or tap; they must write to the Page first";

/** What to do about an error, by subcode; Meta's own text often does not say. */
const BY_SUBCODE: Readonly<Record<number, string>> = {
  2018278: OUTSIDE_WINDOW,
  2018065: OUTSIDE_WINDOW,
  2534022: OUTSIDE_WINDOW,
  2018001: 'chat_id is not the page-scoped id (PSID) of a person who wrote to this Page',
  2018028:
    'without Advanced Access to pages_messaging the app may write only to people with a role on it',
  2018108: 'the person cannot receive messages from this Page now',
  1545041: 'the person cannot receive messages from this Page now',
  2018300: 'another app controls the conversation (Page settings, Conversation Routing)',
};

const BY_CODE: Readonly<Record<number, string>> = {
  190: 'page_access_token is not valid (expired, revoked or of another app)',
  551: 'the person cannot receive messages from this Page now',
};

interface GraphFailure {
  code?: number;
  error_subcode?: number;
  message?: string;
  is_transient?: boolean;
}

export class MessengerError extends Error {
  /** The HTTP status; 0 for a transport failure. */
  readonly status: number;
  /** Graph's own `code` and `error_subcode`; 0 when it gave none. */
  readonly code: number;
  readonly subcode: number;
  /** Worth retrying: a post only when Meta surely did not take it, as it has no idempotency key. */
  readonly transient: boolean;
  /** How long a rate limit asks to wait, in ms; undefined for any other error. */
  readonly rateLimitMs: number | undefined;

  constructor(
    what: string,
    failure: {
      status: number;
      idempotent: boolean;
      message: string;
      graph?: GraphFailure;
      headers?: Headers;
      cause?: unknown;
    },
  ) {
    const code = failure.graph?.code ?? 0;
    const subcode = failure.graph?.error_subcode ?? 0;
    const hint = BY_SUBCODE[subcode] ?? hintByText(failure.message) ?? BY_CODE[code];
    const id = code > 0 ? ` (code ${String(code)}${subcode > 0 ? `/${String(subcode)}` : ''})` : '';
    super(`${what}: ${hint === undefined ? '' : `${hint}. Meta says: `}${failure.message}${id}`);
    this.name = 'MessengerError';
    this.status = failure.status;
    this.code = code;
    this.subcode = subcode;
    const limited = failure.status === 429 || RATE_LIMIT_CODES.has(code);
    this.rateLimitMs = limited ? waitOf(failure.headers) : undefined;
    this.transient =
      isTransientHttpError({
        status: limited ? 429 : failure.status,
        idempotent: failure.idempotent,
        cause: failure.cause,
      }) ||
      (failure.idempotent && failure.graph?.is_transient === true);
  }
}

function hintByText(message: string): string | undefined {
  if (/appsecret_proof/i.test(message)) {
    return 'app_secret is not the secret of the app that page_access_token belongs to';
  }
  return /outside (of )?(the )?allowed window/i.test(message) ? OUTSIDE_WINDOW : undefined;
}

/** The wait from `Retry-After` (seconds) or the usage header (minutes), else a short one. */
function waitOf(headers: Headers | undefined): number {
  const after = Number(headers?.get('retry-after'));
  if (Number.isFinite(after) && after > 0) {
    return after * 1000;
  }
  const minutes = [
    ...(headers?.get('x-business-use-case-usage') ?? '').matchAll(
      /"estimated_time_to_regain_access"\s*:\s*(\d+)/g,
    ),
  ].map((m) => Number(m[1]));
  const longest = Math.max(0, ...minutes);
  return longest > 0 ? longest * 60_000 : RATE_LIMIT_WAIT_MS;
}

export interface MessengerApi {
  /** The Page the token belongs to. */
  whoAmI(): Promise<{ id: string; name: string }>;
  /** `POST /<page>/messages`; resolves to the message's id. */
  sendMessage(body: Record<string, unknown>): Promise<string>;
  typing(psid: string): Promise<void>;
  /** The person's name; undefined when Meta gives none. */
  profileName(psid: string): Promise<string | undefined>;
}

export interface MessengerClientOptions {
  pageId: string;
  token: string;
  appSecret: string;
  apiBase: string;
  version: string;
  timeoutMs: number;
  fetch?: FetchLike | undefined;
}

export function createMessengerApi(opts: MessengerClientOptions): MessengerApi {
  const proof = createHmac('sha256', opts.appSecret).update(opts.token).digest('hex');
  const http = createJsonClient({
    secrets: [opts.token, opts.appSecret, proof],
    headers: { authorization: `Bearer ${opts.token}` },
    ...(opts.fetch === undefined ? {} : { fetch: opts.fetch }),
  });

  const call = async (
    what: string,
    req: {
      method: 'GET' | 'POST';
      path: string;
      fields?: string;
      body?: unknown;
      idempotent: boolean;
    },
  ): Promise<Record<string, unknown>> => {
    let res: JsonResponse;
    try {
      res = await http.request({
        method: req.method,
        url: `${opts.apiBase}/${opts.version}/${req.path}`,
        query: { fields: req.fields, appsecret_proof: proof },
        body: req.body,
        timeoutMs: opts.timeoutMs,
      });
    } catch (err) {
      throw err instanceof HttpTransportError
        ? new MessengerError(what, {
            status: 0,
            idempotent: req.idempotent,
            message: err.message,
            cause: err,
          })
        : err;
    }
    const body = (typeof res.body === 'object' ? res.body : null) as {
      error?: GraphFailure;
    } | null;
    if (!res.ok || body === null || body.error !== undefined) {
      throw new MessengerError(what, {
        status: res.status,
        idempotent: req.idempotent,
        message: http.redact(body?.error?.message ?? `HTTP ${String(res.status)} without an error`),
        headers: res.headers,
        ...(body?.error === undefined ? {} : { graph: body.error }),
      });
    }
    return body;
  };

  const messages = `${opts.pageId}/messages`;
  return {
    async whoAmI() {
      const me = await call('sign-in', {
        method: 'GET',
        path: 'me',
        fields: 'id,name',
        idempotent: true,
      });
      return { id: String(me.id), name: typeof me.name === 'string' ? me.name : '' };
    },
    async sendMessage(body) {
      const sent = await call('send', { method: 'POST', path: messages, body, idempotent: false });
      if (typeof sent.message_id !== 'string') {
        throw new Error('send: Meta answered without a message_id');
      }
      return sent.message_id;
    },
    async typing(psid) {
      await call('typing', {
        method: 'POST',
        path: messages,
        body: { recipient: { id: psid }, sender_action: 'typing_on' },
        idempotent: true,
      });
    },
    async profileName(psid) {
      const { name } = await call('profile', {
        method: 'GET',
        path: psid,
        fields: 'name',
        idempotent: true,
      });
      return typeof name === 'string' && name.trim() !== '' ? name.trim() : undefined;
    },
  };
}
