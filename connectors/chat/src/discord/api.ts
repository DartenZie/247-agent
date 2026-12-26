/**
 * A thin client for Discord's REST API. An error names the call, never its URL, and carries
 * neither the bot token nor an interaction's token.
 */
import {
  createJsonClient,
  HttpTransportError,
  isTransientHttpError,
  redact,
  type FetchLike,
  type JsonResponse,
} from '@247-agent/connector-sdk';

/** Discord asks for this form: `DiscordBot (<url>, <version>)`, then anything. */
const USER_AGENT = 'DiscordBot (https://discord.com/developers, 1.0) 247-agent';

export interface DiscordRequest {
  method: 'GET' | 'POST' | 'PATCH';
  path: string;
  /** What an error calls this request. */
  what: string;
  query?: Record<string, string | number>;
  body?: unknown;
  /** Whether a repeat changes nothing. Defaults to true for everything but a POST. */
  idempotent?: boolean;
  timeoutMs?: number;
  /** A credential in `path`, kept out of errors. */
  secret?: string;
}

export interface DiscordApi {
  call<T>(req: DiscordRequest): Promise<T>;
}

export class DiscordError extends Error {
  /** The HTTP status, or 0 for a transport failure. */
  readonly status: number;
  /** Seconds to wait, from a 429. */
  readonly retryAfter: number | undefined;
  readonly transient: boolean;
  /** `failure.cause` decides `transient` only: it may quote the URL, so it is not kept. */
  constructor(
    what: string,
    description: string,
    failure: { status: number; idempotent: boolean; retryAfter?: number; cause?: unknown },
  ) {
    super(`${what}: ${description}${failure.status > 0 ? ` (${String(failure.status)})` : ''}`);
    this.name = 'DiscordError';
    this.status = failure.status;
    this.retryAfter = failure.retryAfter;
    this.transient = isTransientHttpError(failure);
  }
}

export interface DiscordClientOptions {
  token: string;
  apiBase: string;
  timeoutMs: number;
  fetch?: FetchLike;
}

export function createDiscordApi(opts: DiscordClientOptions): DiscordApi {
  const http = createJsonClient({
    secrets: [opts.token],
    placeholder: '<token>',
    headers: { authorization: `Bot ${opts.token}`, 'user-agent': USER_AGENT },
    ...(opts.fetch === undefined ? {} : { fetch: opts.fetch }),
  });

  return {
    async call<T>(req: DiscordRequest): Promise<T> {
      const idempotent = req.idempotent ?? req.method !== 'POST';
      const hide = (text: string): string =>
        redact(http.redact(text), req.secret === undefined ? [] : [req.secret], '<token>');
      let res: JsonResponse;
      try {
        res = await http.request({
          method: req.method,
          url: `${opts.apiBase}${req.path}`,
          query: req.query,
          body: req.body,
          timeoutMs: req.timeoutMs ?? opts.timeoutMs,
        });
      } catch (err) {
        if (!(err instanceof HttpTransportError)) {
          throw err;
        }
        throw new DiscordError(req.what, hide(err.message), { status: 0, idempotent, cause: err });
      }
      if (!res.ok) {
        const retryAfter = res.status === 429 ? retryAfterOf(res) : undefined;
        throw new DiscordError(req.what, hide(describe(res)), {
          status: res.status,
          idempotent,
          ...(retryAfter === undefined ? {} : { retryAfter }),
        });
      }
      if (!res.json) {
        throw new DiscordError(req.what, 'the response is not JSON', {
          status: res.status,
          idempotent,
        });
      }
      return res.body as T;
    },
  };
}

/** `retry_after` of the body, else the `Retry-After` header; both in seconds. */
function retryAfterOf(res: JsonResponse): number | undefined {
  const fromBody = (res.body as { retry_after?: unknown } | null | undefined)?.retry_after;
  if (typeof fromBody === 'number') {
    return fromBody;
  }
  const header = Number(res.headers.get('retry-after') ?? Number.NaN);
  return Number.isFinite(header) ? header : undefined;
}

/** Discord's `message`, its JSON error code and the form errors nested in `errors`. */
function describe(res: JsonResponse): string {
  const body = res.body as { message?: unknown; code?: unknown; errors?: unknown } | null;
  if (typeof body !== 'object' || body === null || typeof body.message !== 'string') {
    return 'request failed';
  }
  const code = typeof body.code === 'number' && body.code !== 0 ? ` [${String(body.code)}]` : '';
  const details = formErrors(body.errors);
  return `${body.message}${code}${details.length === 0 ? '' : `: ${details.join('; ')}`}`;
}

function formErrors(node: unknown, path: string[] = []): string[] {
  if (typeof node !== 'object' || node === null || path.length > 8) {
    return [];
  }
  return Object.entries(node).flatMap(([key, value]) =>
    key === '_errors' && Array.isArray(value)
      ? value.map((e: { message?: unknown }) => `${path.join('.')}: ${String(e.message)}`)
      : formErrors(value, [...path, key]),
  );
}
