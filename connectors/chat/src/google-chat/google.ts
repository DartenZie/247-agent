/**
 * A thin client for the two Google APIs the backend needs, Chat and Pub/Sub, signed in as
 * a service account: an RS256 JWT is exchanged for an access token, which is kept until
 * shortly before it expires. Errors never carry the key or a token.
 */
import { createSign } from 'node:crypto';

import {
  createJsonClient,
  HttpTransportError,
  isTransientHttpError,
  type FetchLike,
  type JsonResponse,
} from '@247-agent/connector-sdk';

import type { ServiceAccount } from './config.js';

export const TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const CHAT_API = 'https://chat.googleapis.com/v1';
export const PUBSUB_API = 'https://pubsub.googleapis.com/v1';
const SCOPES = 'https://www.googleapis.com/auth/chat.bot https://www.googleapis.com/auth/pubsub';
const GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:jwt-bearer';

/** Google allows an assertion one hour, counted from `iat`. */
const ASSERTION_SECONDS = 3600;
/** `iat` lies this far back, for a server clock that runs a little ahead of Google's. */
const CLOCK_SKEW_SECONDS = 60;
/** A token is replaced this long before it expires. */
const REFRESH_EARLY_MS = 5 * 60_000;

export interface GoogleRequest {
  method: 'GET' | 'POST' | 'PATCH';
  url: string;
  query?: Record<string, string | undefined>;
  body?: unknown;
  /** Whether sending it twice does no harm; decides if an ambiguous failure is transient. */
  idempotent: boolean;
  timeoutMs?: number;
}

export interface GoogleApi {
  /** `what` names the call in errors. Rejects with a `GoogleError`. */
  request<T>(what: string, req: GoogleRequest): Promise<T>;
}

export class GoogleError extends Error {
  /** The HTTP status, or 0 for a transport failure. */
  readonly status: number;
  /** Seconds to wait, from a `retry-after` header. */
  readonly retryAfter: number | undefined;
  readonly timedOut: boolean;
  readonly transient: boolean;
  constructor(
    what: string,
    status: number,
    description: string,
    opts: { idempotent: boolean; retryAfter?: number | undefined; cause?: unknown },
  ) {
    super(`${what}: ${description}${status > 0 ? ` (${String(status)})` : ''}`);
    this.name = 'GoogleError';
    this.status = status;
    this.retryAfter = opts.retryAfter;
    this.timedOut = isTimeout(opts.cause);
    this.transient = isTransientHttpError({
      status,
      idempotent: opts.idempotent,
      cause: opts.cause,
    });
  }
}

export interface GoogleClientOptions {
  credentials: ServiceAccount;
  timeoutMs: number;
  fetch?: FetchLike | undefined;
  /** The clock in ms, for tests. */
  now?: (() => number) | undefined;
}

export function createGoogleApi(opts: GoogleClientOptions): GoogleApi {
  const now = opts.now ?? Date.now;
  const doFetch: FetchLike = opts.fetch ?? ((url, init) => fetch(url, init));
  // The client reads this list on every call, so the current token is redacted too.
  const secrets = [opts.credentials.private_key];
  const http = createJsonClient({ secrets, fetch: doFetch });
  // The token endpoint takes a form, which the JSON client does not write.
  const tokenHttp = createJsonClient({
    secrets,
    fetch: (url, init) =>
      doFetch(url, {
        ...init,
        headers: {
          accept: 'application/json',
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          grant_type: GRANT_TYPE,
          assertion: signAssertion(opts.credentials, now()),
        }).toString(),
      }),
  });
  let token: { value: string; until: number } | undefined;
  let signingIn: Promise<string> | undefined;

  const signIn = async (): Promise<string> => {
    const what = 'sign in to Google';
    let res: JsonResponse;
    try {
      res = await tokenHttp.request({ method: 'POST', url: TOKEN_URL, timeoutMs: opts.timeoutMs });
    } catch (err) {
      throw transportError(what, err, true);
    }
    const body = (res.body ?? {}) as Record<string, unknown>;
    if (!res.ok || typeof body.access_token !== 'string') {
      const said = [body.error, body.error_description].filter((s) => typeof s === 'string');
      throw new GoogleError(
        what,
        res.status,
        tokenHttp.redact(said.length > 0 ? said.join(': ') : 'no access token in the answer'),
        { idempotent: true, retryAfter: retryAfterOf(res) },
      );
    }
    const seconds = typeof body.expires_in === 'number' ? body.expires_in : ASSERTION_SECONDS;
    token = { value: body.access_token, until: now() + seconds * 1000 - REFRESH_EARLY_MS };
    secrets[1] = token.value;
    return token.value;
  };

  /** One sign-in at a time: the ops and the receive loop share the token. */
  const accessToken = (): Promise<string> => {
    if (token !== undefined && now() < token.until) {
      return Promise.resolve(token.value);
    }
    signingIn ??= signIn().finally(() => {
      signingIn = undefined;
    });
    return signingIn;
  };

  const send = async (what: string, req: GoogleRequest, bearer: string): Promise<JsonResponse> => {
    try {
      return await http.request({
        method: req.method,
        url: req.url,
        query: req.query,
        headers: { authorization: `Bearer ${bearer}` },
        body: req.body,
        timeoutMs: req.timeoutMs ?? opts.timeoutMs,
      });
    } catch (err) {
      throw transportError(what, err, req.idempotent);
    }
  };

  return {
    async request<T>(what: string, req: GoogleRequest): Promise<T> {
      const bearer = await accessToken();
      let res = await send(what, req, bearer);
      if (res.status === 401) {
        // Revoked or expired early. A 401 did nothing, so the request may go again.
        if (token?.value === bearer) {
          token = undefined;
        }
        res = await send(what, req, await accessToken());
      }
      if (!res.ok || !res.json) {
        const error = (res.body as { error?: { message?: unknown } } | null | undefined)?.error;
        throw new GoogleError(
          what,
          res.status,
          http.redact(
            typeof error?.message === 'string'
              ? error.message
              : res.json
                ? 'request failed'
                : 'non-JSON response',
          ),
          { idempotent: req.idempotent, retryAfter: retryAfterOf(res) },
        );
      }
      return (res.body ?? {}) as T;
    },
  };
}

function signAssertion(account: ServiceAccount, nowMs: number): string {
  const iat = Math.floor(nowMs / 1000) - CLOCK_SKEW_SECONDS;
  const header = {
    alg: 'RS256',
    typ: 'JWT',
    ...(account.private_key_id === undefined ? {} : { kid: account.private_key_id }),
  };
  const claims = {
    iss: account.client_email,
    scope: SCOPES,
    aud: TOKEN_URL,
    iat,
    exp: iat + ASSERTION_SECONDS,
  };
  const encode = (part: object): string => Buffer.from(JSON.stringify(part)).toString('base64url');
  const unsigned = `${encode(header)}.${encode(claims)}`;
  return `${unsigned}.${createSign('RSA-SHA256').update(unsigned).sign(account.private_key, 'base64url')}`;
}

function transportError(what: string, err: unknown, idempotent: boolean): unknown {
  return err instanceof HttpTransportError
    ? new GoogleError(what, 0, err.message, { idempotent, cause: err })
    : err;
}

function retryAfterOf(res: JsonResponse): number | undefined {
  const seconds = Number(res.headers.get('retry-after') ?? NaN);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined;
}

function isTimeout(err: unknown): boolean {
  for (let e = err, depth = 0; e instanceof Error && depth < 4; e = e.cause, depth += 1) {
    if (e.name === 'TimeoutError') {
      return true;
    }
  }
  return false;
}
