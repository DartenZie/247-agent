/**
 * A thin client of the Bot Connector REST API and of the Entra token endpoint. The access
 * token is cached, fetched again five minutes before it expires, and only ever sent to a
 * `trustedServiceUrl`. No error carries the secret or the token.
 */
import {
  createJsonClient,
  HttpTransportError,
  isTransientHttpError,
  redact,
  type FetchLike,
} from '@247-agent/connector-sdk';

import { trustedServiceUrl } from './config.js';

const SCOPE = 'https://api.botframework.com/.default';
const REFRESH_BEFORE_MS = 5 * 60_000;
const HIDDEN = '<redacted>';

export class TeamsError extends Error {
  /** The HTTP status, or 0 for a transport failure. */
  readonly status: number;
  /** The wait a 429 asks for, in ms. */
  readonly retryAfterMs: number | undefined;
  /**
   * Worth retrying (`isTransientHttpError`). Posting has no idempotency key, so a post that
   * timed out or got a 502 is final. A 412 lost a race and did nothing: always retried.
   */
  readonly transient: boolean;

  constructor(
    what: string,
    description: string,
    failure: { status: number; idempotent: boolean; cause?: unknown; retryAfterMs?: number },
  ) {
    super(`${what}: ${description}${failure.status > 0 ? ` (${String(failure.status)})` : ''}`);
    this.name = 'TeamsError';
    this.status = failure.status;
    this.retryAfterMs = failure.retryAfterMs;
    this.transient = failure.status === 412 || isTransientHttpError(failure);
  }
}

export interface TeamsApiOptions {
  appId: string;
  appSecret: string;
  tenantId: string;
  timeoutMs: number;
  fetch?: FetchLike | undefined;
  now?: (() => number) | undefined;
}

/** A conversation and the service URL its activities came from. */
export interface Destination {
  serviceUrl: string;
  conversation: string;
}

export type Activity = Record<string, unknown>;

export class TeamsApi {
  private token: { value: string; refreshAt: number } | undefined;
  private fetching: Promise<string> | undefined;
  /** Kept current with the access token: the JSON client reads the list on every use. */
  private readonly secrets: string[];
  private readonly http;
  private readonly doFetch: FetchLike;
  private readonly now: () => number;

  constructor(private readonly opts: TeamsApiOptions) {
    const base = opts.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
    // A redirect would carry the secret or the token to a host nobody checked.
    this.doFetch = (url, init) => base(url, { ...init, redirect: 'error' });
    this.now = opts.now ?? Date.now;
    this.secrets = [opts.appSecret, encodeURIComponent(opts.appSecret)];
    this.http = createJsonClient({
      secrets: this.secrets,
      placeholder: HIDDEN,
      fetch: this.doFetch,
    });
  }

  /** Posts an activity, into the thread under `root` when given; returns its id. */
  async post(to: Destination, activity: Activity, root?: string): Promise<string> {
    const path = root === undefined ? 'activities' : `replyChains/${encodeURIComponent(root)}`;
    const body = await this.call('POST', to, path, activity);
    const id = (body as { id?: unknown } | null | undefined)?.id;
    if (typeof id !== 'string' || id === '') {
      throw new TeamsError('post', 'Teams returned no message id', {
        status: 0,
        idempotent: false,
      });
    }
    return id;
  }

  async typing(to: Destination): Promise<void> {
    await this.call('POST', to, 'activities', { type: 'typing' });
  }

  async update(to: Destination, id: string, activity: Activity, timeoutMs: number): Promise<void> {
    await this.call('PUT', to, `activities/${encodeURIComponent(id)}`, activity, timeoutMs);
  }

  /** The cached access token, or a new one. Throws when Entra refuses the app's credentials. */
  accessToken(): Promise<string> {
    if (this.token !== undefined && this.now() < this.token.refreshAt) {
      return Promise.resolve(this.token.value);
    }
    this.fetching ??= this.fetchToken().finally(() => {
      this.fetching = undefined;
    });
    return this.fetching;
  }

  private async call(
    method: 'POST' | 'PUT',
    to: Destination,
    path: string,
    body: Activity,
    timeoutMs = this.opts.timeoutMs,
  ): Promise<unknown> {
    const what = method === 'PUT' ? 'update' : 'post';
    const idempotent = method === 'PUT';
    const base = trustedServiceUrl(to.serviceUrl);
    if (base === undefined) {
      throw new Error(`${what}: refusing to send the bot's token to an unknown service URL`);
    }
    const url = `${base}/v3/conversations/${encodeURIComponent(to.conversation)}/${path}`;
    for (let attempt = 1; ; attempt++) {
      const token = await this.accessToken();
      let res;
      try {
        res = await this.http.request({
          method,
          url,
          headers: { authorization: `Bearer ${token}` },
          body,
          timeoutMs,
        });
      } catch (err) {
        throw err instanceof HttpTransportError
          ? new TeamsError(what, err.message, { status: 0, idempotent, cause: err })
          : err;
      }
      if (res.ok) {
        return res.body;
      }
      if (res.status === 401 && attempt === 1) {
        // Revoked early, as after a new secret: refused before anything was posted.
        this.token = undefined;
        continue;
      }
      throw new TeamsError(what, this.http.redact(describe(res.body)), {
        status: res.status,
        idempotent,
        ...(res.status === 429 ? { retryAfterMs: this.retryAfter(res.headers) } : {}),
      });
    }
  }

  private async fetchToken(): Promise<string> {
    const what = 'sign-in';
    let status: number;
    let text: string;
    try {
      const res = await this.doFetch(
        `https://login.microsoftonline.com/${this.opts.tenantId}/oauth2/v2.0/token`,
        {
          method: 'POST',
          headers: {
            accept: 'application/json',
            'content-type': 'application/x-www-form-urlencoded',
          },
          body: new URLSearchParams({
            grant_type: 'client_credentials',
            client_id: this.opts.appId,
            client_secret: this.opts.appSecret,
            scope: SCOPE,
          }).toString(),
          signal: AbortSignal.timeout(this.opts.timeoutMs),
        },
      );
      status = res.status;
      text = await res.text();
    } catch (err) {
      const cause = err instanceof Error ? (err.cause ?? err) : err;
      const message = cause instanceof Error ? cause.message : String(cause);
      throw new TeamsError(what, redact(message, this.secrets, HIDDEN), {
        status: 0,
        idempotent: true,
        cause: err,
      });
    }
    let body: Record<string, unknown> = {};
    try {
      body = (JSON.parse(text) ?? {}) as Record<string, unknown>;
    } catch {
      // Described by its status below.
    }
    const { access_token: value, expires_in: expiresIn } = body;
    if (status !== 200 || typeof value !== 'string' || value === '') {
      const why =
        typeof body.error_description === 'string'
          ? (body.error_description.split(/\r?\n/)[0] ?? '')
          : 'Microsoft Entra returned no token';
      throw new TeamsError(what, redact(why, this.secrets, HIDDEN), { status, idempotent: true });
    }
    const lifeMs = (typeof expiresIn === 'number' ? expiresIn : 0) * 1000;
    this.token = {
      value,
      refreshAt: this.now() + Math.max(lifeMs - REFRESH_BEFORE_MS, lifeMs / 2),
    };
    this.secrets[2] = value;
    return value;
  }

  /** `Retry-After` as seconds or a date; two seconds when Teams names none. */
  private retryAfter(headers: Headers): number {
    const raw = headers.get('retry-after')?.trim() ?? '';
    const ms = /^\d+$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw) - this.now();
    return Number.isNaN(ms) ? 2000 : Math.max(ms, 0);
  }
}

/** `BotNotInConversationRoster: The bot is not part of …` from an error body. */
function describe(body: unknown): string {
  const b = (body ?? {}) as { error?: { code?: unknown; message?: unknown }; message?: unknown };
  const parts = [b.error?.code, b.error?.message ?? b.message].filter((x) => typeof x === 'string');
  return parts.length > 0 ? parts.join(': ') : 'request failed';
}
