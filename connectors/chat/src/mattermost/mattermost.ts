/**
 * A thin client for Mattermost's REST API v4. Errors never carry the token and expose the
 * HTTP status and `Retry-After`.
 */
import {
  createJsonClient,
  HttpTransportError,
  isTransientHttpError,
  type FetchLike,
  type JsonResponse,
} from '@247-agent/connector-sdk';

export interface MmPost {
  id: string;
  create_at: number;
  delete_at?: number;
  user_id: string;
  channel_id: string;
  /** The thread's first post; empty for a post outside a thread. */
  root_id?: string;
  message: string;
  /** Empty for what a person wrote, `me` for `/me`, `system_…` and others for the rest. */
  type?: string;
  props?: Record<string, unknown> | null;
}

export interface MmPostList {
  /** Post ids, newest first; `posts` also holds the threads' other posts. */
  order: string[];
  posts: Record<string, MmPost>;
}

export interface MmUser {
  id: string;
  username: string;
  first_name?: string;
  last_name?: string;
  nickname?: string;
  is_bot?: boolean;
}

export interface MmReaction {
  user_id: string;
  post_id: string;
  emoji_name: string;
}

export class MattermostError extends Error {
  /** The HTTP status, or 0 for a transport failure. */
  readonly status: number;
  /** Seconds to wait, from a 429's `Retry-After`. */
  readonly retryAfter: number | undefined;
  readonly transient: boolean;
  constructor(
    what: string,
    status: number,
    description: string,
    opts: { idempotent: boolean; retryAfter?: number | undefined; cause?: unknown },
  ) {
    super(`${what}: ${description}${status > 0 ? ` (${String(status)})` : ''}`);
    this.name = 'MattermostError';
    this.status = status;
    this.retryAfter = opts.retryAfter;
    this.transient = isTransientHttpError({
      status,
      idempotent: opts.idempotent,
      cause: opts.cause,
    });
  }
}

export interface CallOptions {
  query?: Record<string, string | number | boolean>;
  body?: unknown;
  /** Whether the call can run twice; by default every method but POST. */
  idempotent?: boolean;
}

export interface MattermostApi {
  /** One call; `what` names it in an error, `path` follows `/api/v4`. */
  call<T>(what: string, method: string, path: string, opts?: CallOptions): Promise<T>;
}

export interface MattermostClientOptions {
  url: string;
  token: string;
  timeoutMs: number;
  fetch?: FetchLike | undefined;
}

export function createMattermostApi(opts: MattermostClientOptions): MattermostApi {
  const http = createJsonClient({
    secrets: [opts.token],
    placeholder: '<token>',
    headers: { authorization: `Bearer ${opts.token}` },
    ...(opts.fetch === undefined ? {} : { fetch: opts.fetch }),
  });
  return {
    async call<T>(what: string, method: string, path: string, call: CallOptions = {}) {
      const idempotent = call.idempotent ?? method !== 'POST';
      let res: JsonResponse;
      try {
        res = await http.request({
          method,
          url: `${opts.url}/api/v4${path}`,
          query: call.query,
          body: call.body,
          timeoutMs: opts.timeoutMs,
        });
      } catch (err) {
        throw err instanceof HttpTransportError
          ? new MattermostError(what, 0, err.message, { idempotent, cause: err })
          : err;
      }
      if (!res.ok) {
        const message = (res.body as { message?: unknown } | null | undefined)?.message;
        throw new MattermostError(
          what,
          res.status,
          http.redact(typeof message === 'string' && message !== '' ? message : 'request failed'),
          { idempotent, retryAfter: retryAfter(res.headers) },
        );
      }
      if (!res.json) {
        throw new MattermostError(what, res.status, 'the answer is not JSON; check `url`', {
          idempotent,
        });
      }
      return res.body as T;
    },
  };
}

function retryAfter(headers: Headers): number | undefined {
  const value = headers.get('retry-after');
  return value !== null && /^\d+$/.test(value.trim()) ? Number(value) : undefined;
}
