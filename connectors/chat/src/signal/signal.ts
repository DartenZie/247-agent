/**
 * A thin client of `signal-cli daemon --http`: JSON-RPC over POST and the stream of
 * received messages. signal-cli has no credential; whoever reaches its port has the account.
 */
import {
  createJsonClient,
  HttpTransportError,
  isTransientHttpError,
  type FetchLike,
  type JsonResponse,
} from '@247-agent/connector-sdk';

import { errorText } from '../shared/state.js';
import { readStream, type SseEvent } from './sse.js';

/** signal-cli's JSON-RPC error codes (`SignalJsonRpcCommandHandler`). */
const UNTRUSTED_KEY = -4;
const RATE_LIMIT = -5;
export const METHOD_NOT_FOUND = -32601;

/** Methods that can run twice without a second message. */
const IDEMPOTENT = new Set(['listAccounts', 'sendTyping', 'sendReaction']);

/**
 * signal-cli writes a keep-alive every 15 seconds (`--sse-keepalive-interval`), so four
 * missed ones mean a dead connection.
 */
const IDLE_MS = 60_000;

/** One recipient's outcome in a `send` result. */
export interface SendResult {
  type?: string;
  /** With a rate limit that a captcha lifts. */
  token?: string;
  retryAfterSeconds?: number;
}

export class SignalError extends Error {
  /** signal-cli's JSON-RPC error code, an HTTP status, or 0 for a transport failure. */
  readonly code: number;
  /** Seconds to wait, from a rate limit that names them. */
  readonly retryAfter: number | undefined;
  readonly transient: boolean;
  constructor(
    method: string,
    message: string,
    opts: { code: number; transient: boolean; retryAfter?: number | undefined; cause?: unknown },
  ) {
    super(`signal-cli ${method}: ${message}`, { cause: opts.cause });
    this.name = 'SignalError';
    this.code = opts.code;
    this.retryAfter = opts.retryAfter;
    this.transient = opts.transient;
  }
}

export interface SignalApi {
  /** Runs `method` on the bot's account. */
  call(method: string, params?: Record<string, unknown>): Promise<unknown>;
  /** One connection to the stream of received messages, from after `lastEventId` on. */
  events(
    lastEventId: string,
    onEvent: (event: SseEvent) => Promise<void>,
    signal: AbortSignal,
  ): Promise<void>;
}

interface RpcError {
  code?: number;
  message?: string;
  data?: { response?: { results?: SendResult[] } } | null;
}

export function createSignalApi(opts: {
  url: string;
  account: string;
  timeoutMs: number;
  idleMs?: number;
  fetch?: FetchLike | undefined;
}): SignalApi {
  const http = createJsonClient({
    secrets: [],
    ...(opts.fetch === undefined ? {} : { fetch: opts.fetch }),
  });
  let nextId = 1;
  return {
    async call(method, params = {}) {
      const idempotent = IDEMPOTENT.has(method);
      let res: JsonResponse;
      try {
        res = await http.request({
          method: 'POST',
          url: `${opts.url}/api/v1/rpc`,
          body: {
            jsonrpc: '2.0',
            id: nextId++,
            method,
            params: { account: opts.account, ...params },
          },
          timeoutMs: opts.timeoutMs,
        });
      } catch (err) {
        if (!(err instanceof HttpTransportError)) {
          throw err;
        }
        throw new SignalError(method, err.message, {
          code: 0,
          transient: isTransientHttpError({ status: 0, idempotent, cause: err }),
          cause: err,
        });
      }
      const body = res.body as { result?: unknown; error?: RpcError | null } | null | undefined;
      if (typeof body !== 'object' || body === null || !res.ok) {
        const hint =
          res.status === 421 ? ': it answers only to the host it listens on (daemon --http)' : '';
        throw new SignalError(method, `HTTP ${String(res.status)}${hint}`, {
          code: res.status,
          transient: isTransientHttpError({ status: res.status, idempotent }),
        });
      }
      if (body.error != null) {
        throw rpcError(method, body.error);
      }
      return body.result;
    },
    async events(lastEventId, onEvent, signal) {
      const url = new URL(`${opts.url}/api/v1/events`);
      url.searchParams.set('account', opts.account);
      try {
        await readStream({
          url: url.toString(),
          lastEventId,
          idleMs: opts.idleMs ?? IDLE_MS,
          signal,
          onEvent,
          fetch: opts.fetch,
        });
      } catch (err) {
        // `fetch failed` says nothing; its cause does.
        const cause = err instanceof Error ? (err.cause ?? err) : err;
        throw new Error(`signal-cli events: ${errorText(cause)}`, { cause: err });
      }
    },
  };
}

function rpcError(method: string, error: RpcError): SignalError {
  const code = error.code ?? 0;
  const results = error.data?.response?.results ?? [];
  let message = `${error.message ?? 'request failed'} (${String(code)})`;
  if (code === UNTRUSTED_KEY) {
    message += '; the safety number changed, accept it with `signal-cli trust`';
  }
  const captcha = results.find((r) => r.token !== undefined)?.token;
  if (captcha !== undefined) {
    message += `; wait, or solve a captcha: signal-cli submitRateLimitChallenge --challenge ${captcha}`;
  }
  const waits = results.flatMap((r) => r.retryAfterSeconds ?? []);
  return new SignalError(method, message, {
    code,
    // signal-cli reports a rate limit only when no recipient got the message.
    transient: code === RATE_LIMIT,
    retryAfter: code === RATE_LIMIT && waits.length > 0 ? Math.max(...waits) : undefined,
  });
}
