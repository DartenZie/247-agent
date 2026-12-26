/**
 * Whether an activity comes from the Bot Framework connector: the JWT in `Authorization`,
 * checked against the keys its OpenID metadata publishes. Every requirement of
 * learn.microsoft.com/azure/bot-service/rest-api/bot-framework-rest-connector-authentication
 * applies, and there is no way to turn one off.
 */
import { createPublicKey, verify, type KeyObject } from 'node:crypto';

import type { FetchLike } from '@247-agent/connector-sdk';

import { HookRefused } from '../shared/http.js';
import { errorText } from '../shared/state.js';

export const METADATA_URL = 'https://login.botframework.com/v1/.well-known/openidconfiguration';
export const ISSUER = 'https://api.botframework.com';
export const CHANNEL = 'msteams';

/** The skew Microsoft recommends. */
const SKEW_S = 300;
/** "Refresh their local cache at least once every 24 hours." */
const KEYS_MAX_AGE_MS = 24 * 3600_000;
/** How long the old keys still count while the new ones cannot be fetched. */
const KEYS_STALE_MS = 3 * KEYS_MAX_AGE_MS;
/** Between fetches at least, so a flood of made-up `kid`s causes no flood of fetches. */
const REFETCH_MS = 60_000;
const REFETCH_FAILED_MS = 5000;
const MIN_RSA_BITS = 2048;

export type Claims = Record<string, unknown>;

export interface SigningKey {
  key: KeyObject;
  /** The channels this key may sign for. */
  endorsements: readonly string[];
}

export interface KeyStoreOptions {
  timeoutMs: number;
  log: (line: string) => void;
  fetch?: FetchLike | undefined;
  now?: (() => number) | undefined;
}

/** The connector's signing keys by `kid`, cached. */
export class KeyStore {
  private keys = new Map<string, SigningKey>();
  private fetchedAt = -Infinity;
  private nextFetch = -Infinity;
  private fetching: Promise<void> | undefined;
  private readonly now: () => number;

  constructor(private readonly opts: KeyStoreOptions) {
    this.now = opts.now ?? Date.now;
  }

  /** The key named `kid`; undefined when Microsoft publishes none. Throws 503 without any keys. */
  async get(kid: string): Promise<SigningKey | undefined> {
    const known = this.keys.get(kid);
    if (known !== undefined && this.age() <= KEYS_MAX_AGE_MS) {
      return known;
    }
    await this.prefetch();
    if (this.age() > KEYS_STALE_MS) {
      throw new HookRefused(503, 'no signing keys of the Bot Framework');
    }
    return this.keys.get(kid);
  }

  /** Fetches the keys unless that was done just now; never throws. */
  async prefetch(): Promise<void> {
    if (this.now() >= this.nextFetch) {
      this.fetching ??= this.refresh().finally(() => {
        this.fetching = undefined;
      });
    }
    await this.fetching;
  }

  private age(): number {
    return this.now() - this.fetchedAt;
  }

  private async refresh(): Promise<void> {
    try {
      const metadata = await this.fetchJson(METADATA_URL);
      if (metadata.issuer !== ISSUER || typeof metadata.jwks_uri !== 'string') {
        throw new Error('unexpected OpenID metadata');
      }
      const { keys } = await this.fetchJson(metadata.jwks_uri);
      const found = readKeys(keys);
      if (found.size === 0) {
        throw new Error('the key document holds no RSA key');
      }
      this.keys = found;
      this.fetchedAt = this.now();
      this.nextFetch = this.now() + REFETCH_MS;
    } catch (err) {
      this.nextFetch = this.now() + REFETCH_FAILED_MS;
      this.opts.log(`chat: could not fetch the Bot Framework's signing keys: ${errorText(err)}`);
    }
  }

  private async fetchJson(url: string): Promise<Record<string, unknown>> {
    if (!URL.canParse(url) || new URL(url).protocol !== 'https:') {
      throw new Error('a key document must be on https');
    }
    const res = await (this.opts.fetch ?? fetch)(url, {
      headers: { accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(this.opts.timeoutMs),
    });
    const body: unknown = res.ok ? await res.json() : undefined;
    if (body === null || typeof body !== 'object') {
      throw new Error(`HTTP ${String(res.status)} from ${new URL(url).host}`);
    }
    return body as Record<string, unknown>;
  }
}

function readKeys(raw: unknown): Map<string, SigningKey> {
  const out = new Map<string, SigningKey>();
  for (const jwk of Array.isArray(raw) ? (raw as Record<string, unknown>[]) : []) {
    const { kid, kty, use, n, e, endorsements } = jwk;
    if (
      kty !== 'RSA' ||
      typeof kid !== 'string' ||
      typeof n !== 'string' ||
      typeof e !== 'string' ||
      (use !== undefined && use !== 'sig')
    ) {
      continue;
    }
    try {
      const key = createPublicKey({ key: { kty, n, e }, format: 'jwk' });
      if ((key.asymmetricKeyDetails?.modulusLength ?? 0) >= MIN_RSA_BITS) {
        out.set(kid, {
          key,
          endorsements: Array.isArray(endorsements)
            ? endorsements.filter((x) => typeof x === 'string')
            : [],
        });
      }
    } catch {
      // Not a usable key: a token that names it is refused as one with an unknown key.
    }
  }
  return out;
}

const refuse = (why: string): HookRefused => new HookRefused(401, `refused a request: ${why}`);

/** Checks the header's token itself; `checkActivity` then ties it to the body. */
export async function verifyToken(
  authorization: string | undefined,
  appId: string,
  keys: KeyStore,
  now: number = Date.now(),
): Promise<{ claims: Claims; endorsements: readonly string[] }> {
  const token = /^Bearer ([\w-]+)\.([\w-]+)\.([\w-]+)$/i.exec(authorization ?? '');
  if (token === null) {
    throw refuse('no bearer token');
  }
  const [, head = '', body = '', signature = ''] = token;
  const header = decodePart(head);
  const claims = decodePart(body);
  // Before the key lookup, so that a token of no use to us causes no fetch.
  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || header.crit !== undefined) {
    throw refuse('the token is not signed with RS256 and a named key');
  }
  if (claims.iss !== ISSUER) {
    throw refuse('the token has another issuer');
  }
  if (typeof claims.aud !== 'string' || claims.aud.toLowerCase() !== appId) {
    throw refuse('the token is for another bot');
  }
  const seconds = now / 1000;
  if (typeof claims.exp !== 'number' || seconds >= claims.exp + SKEW_S) {
    throw refuse('the token has expired');
  }
  if (
    claims.nbf !== undefined &&
    (typeof claims.nbf !== 'number' || seconds < claims.nbf - SKEW_S)
  ) {
    throw refuse('the token is not valid yet');
  }
  const key = await keys.get(header.kid);
  if (key === undefined) {
    throw refuse('the token names an unknown key');
  }
  const signed = Buffer.from(`${head}.${body}`);
  if (!verify('RSA-SHA256', signed, key.key, Buffer.from(signature, 'base64url'))) {
    throw refuse('the token has a wrong signature');
  }
  return { claims, endorsements: key.endorsements };
}

function decodePart(part: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch {
    // Refused below.
  }
  throw refuse('the token is malformed');
}

/** What an activity must share with the token that came with it, and with the config. */
export function checkActivity(
  activity: { channelId?: unknown; serviceUrl?: unknown; tenants: readonly unknown[] },
  token: { claims: Claims; endorsements: readonly string[] },
  tenantId: string,
): void {
  if (activity.channelId !== CHANNEL || !token.endorsements.includes(CHANNEL)) {
    throw new HookRefused(403, 'refused a request: not from the Teams channel');
  }
  const claimed = token.claims.serviceurl ?? token.claims.serviceUrl;
  if (
    typeof claimed !== 'string' ||
    typeof activity.serviceUrl !== 'string' ||
    comparable(claimed) !== comparable(activity.serviceUrl)
  ) {
    throw refuse("the token's service URL is not the activity's");
  }
  const tenants = activity.tenants.filter((t) => t !== undefined && t !== null);
  if (
    tenants.length === 0 ||
    !tenants.every((t) => typeof t === 'string' && t.toLowerCase() === tenantId)
  ) {
    throw new HookRefused(403, 'refused an activity: not from tenant_id');
  }
}

function comparable(url: string): string {
  return url.replace(/\/$/, '').toLowerCase();
}
