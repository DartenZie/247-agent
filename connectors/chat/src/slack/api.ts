/**
 * A thin Slack Web API client. Slack reports most errors as `ok: false` in an HTTP 200, so
 * the error's status is read from its code. Errors never carry a token.
 */
import {
  createJsonClient,
  HttpTransportError,
  isTransientHttpError,
  type FetchLike,
  type JsonResponse,
} from '@247-agent/connector-sdk';

/** Methods that only read. Slack takes a JSON body on writing methods only, so these are GETs. */
const READS = new Set(['users.info', 'conversations.replies']);
/** Methods a repeat of which changes nothing. `chat.postMessage` has no idempotency key. */
const IDEMPOTENT = new Set([...READS, 'auth.test', 'apps.connections.open', 'chat.update']);

/** The HTTP status an `ok: false` code stands for; any other code is a refusal (400). */
const STATUS_OF: Readonly<Record<string, number>> = {
  ratelimited: 429,
  rate_limited: 429,
  service_unavailable: 503,
  internal_error: 500,
  fatal_error: 500,
};

/** Codes that no retry with the same token cures. */
const TOKEN_REFUSED = new Set([
  'invalid_auth',
  'not_authed',
  'account_inactive',
  'token_revoked',
  'token_expired',
  'missing_scope',
  'not_allowed_token_type',
]);

const HINTS: Readonly<Record<string, string>> = {
  not_in_channel: 'invite the bot to the channel',
  channel_not_found: 'wrong id, or a private channel the bot is not in',
};

export class SlackError extends Error {
  /** Slack's error code; undefined when the response was not Slack's JSON or never came. */
  readonly code: string | undefined;
  /** An HTTP status, or 0 for a transport failure. */
  readonly status: number;
  /** Seconds to wait, from a rate limit's `Retry-After`. */
  readonly retryAfter: number | undefined;
  /** Worth retrying: a `chat.postMessage` that timed out or got a 5xx is not. */
  readonly transient: boolean;
  constructor(
    method: string,
    description: string,
    opts: { code?: string; status: number; retryAfter?: number | undefined; cause?: unknown },
  ) {
    super(`${method}: ${description}`);
    this.name = 'SlackError';
    this.code = opts.code;
    this.status = opts.status;
    this.retryAfter = opts.retryAfter;
    this.transient = isTransientHttpError({
      status: opts.status,
      idempotent: IDEMPOTENT.has(method),
      cause: opts.cause,
    });
  }

  /** Whether the token itself was refused, which no later attempt changes. */
  get tokenRefused(): boolean {
    return this.code !== undefined && TOKEN_REFUSED.has(this.code);
  }
}

export interface SlackApi {
  /** Calls a method with the bot token. */
  call<T>(method: string, params?: Record<string, unknown>): Promise<T>;
  /** A new Socket Mode URL, asked for with the app token. It works once and is a credential. */
  openConnection(): Promise<string>;
}

export interface SlackClientOptions {
  botToken: string;
  appToken: string;
  apiBase: string;
  timeoutMs: number;
  fetch?: FetchLike;
}

interface Envelope {
  ok: boolean;
  error?: string;
  needed?: string;
}

export function createSlackApi(opts: SlackClientOptions): SlackApi {
  const http = createJsonClient({
    secrets: [opts.botToken, opts.appToken],
    placeholder: '<token>',
    ...(opts.fetch === undefined ? {} : { fetch: opts.fetch }),
  });

  const request = async <T>(
    method: string,
    token: string,
    params: Record<string, unknown> | undefined,
  ): Promise<T> => {
    const read = READS.has(method);
    let res: JsonResponse;
    try {
      res = await http.request({
        method: read ? 'GET' : 'POST',
        url: `${opts.apiBase}/${method}`,
        headers: { authorization: `Bearer ${token}` },
        ...(read
          ? { query: params as Record<string, string | number | boolean> | undefined }
          : { body: params }),
        timeoutMs: opts.timeoutMs,
      });
    } catch (err) {
      throw err instanceof HttpTransportError
        ? new SlackError(method, err.message, { status: 0, cause: err })
        : err;
    }
    const body = res.body as Partial<Envelope> | null | undefined;
    if (res.ok && typeof body === 'object' && body?.ok === true) {
      return body as T;
    }
    const code = typeof body?.error === 'string' ? body.error : undefined;
    const status = res.ok ? (code === undefined ? 502 : (STATUS_OF[code] ?? 400)) : res.status;
    const hint = body?.needed === undefined ? HINTS[code ?? ''] : `needs ${body.needed}`;
    throw new SlackError(
      method,
      http.redact(
        code === undefined
          ? `unexpected response (HTTP ${String(res.status)})`
          : `${code}${hint === undefined ? '' : ` (${hint})`}`,
      ),
      {
        ...(code === undefined ? {} : { code }),
        status,
        retryAfter: status === 429 ? retryAfter(res.headers) : undefined,
      },
    );
  };

  return {
    call: (method, params = {}) => request(method, opts.botToken, params),
    async openConnection() {
      const method = 'apps.connections.open';
      const { url } = await request<{ url?: unknown }>(method, opts.appToken, undefined);
      // Checked here, since the WebSocket library's error for a bad URL would quote it.
      if (typeof url !== 'string' || !/^wss?:\/\//.test(url) || !URL.canParse(url)) {
        throw new SlackError(method, 'the response has no WebSocket URL', { status: 502 });
      }
      return url;
    },
  };
}

/** The `Retry-After` seconds; one second when Slack names none. */
function retryAfter(headers: Headers): number {
  const seconds = Number(headers.get('retry-after') ?? '');
  return Number.isFinite(seconds) && seconds > 0 ? seconds : 1;
}
