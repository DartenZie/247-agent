/** Teams, Entra and the Bot Framework's key documents behind `fetch`, for the tests. */
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';

import type { FetchLike } from '@247-agent/connector-sdk';

import type { HookRequest, HookResponse } from '../shared/http.js';
import { FakeCore } from '../shared/testing.js';
import { TeamsApi } from './api.js';
import { ISSUER, METADATA_URL } from './auth.js';
import { TeamsBot } from './bot.js';
import { parseConfig, type TeamsConfig } from './config.js';

export const APP_ID = '11111111-1111-4111-8111-111111111111';
export const TENANT = '22222222-2222-4222-8222-222222222222';
export const USER = '33333333-3333-4333-8333-333333333333';
export const SECRET = 'app~secret/+value';
export const ACCESS_TOKEN = 'access-token-1';
export const CHAT = 'a:1personal';
export const CHANNEL_ID = '19:abc@thread.tacv2';
export const GROUP = '19:grp@thread.v2';
export const SERVICE = 'https://smba.trafficmanager.net/emea/22222222/';
/** 2026-01-01, in ms. */
export const NOW = 1_767_225_600_000;
const JWKS_URL = 'https://login.botframework.com/v1/.well-known/keys';

export function config(overrides: Record<string, unknown> = {}): TeamsConfig {
  return parseConfig({
    backend: 'teams',
    app_id: APP_ID,
    app_secret: SECRET,
    tenant_id: TENANT,
    chat_id: CHAT,
    listen: { port: 0 },
    ...overrides,
  });
}

const pair = () => generateKeyPairSync('rsa', { modulusLength: 2048 });
export const KEY = pair();
export const OTHER_KEY = pair();

export function jwk(kid: string, key: KeyObject, endorsements: string[] = ['msteams']): object {
  return { ...key.export({ format: 'jwk' }), kid, use: 'sig', endorsements };
}

interface TokenOptions {
  claims?: Record<string, unknown>;
  header?: Record<string, unknown>;
  key?: KeyObject;
}

const encode = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString('base64url');

export function jwt({ claims = {}, header = {}, key = KEY.privateKey }: TokenOptions = {}): string {
  const at = NOW / 1000;
  const signed = `${encode({ typ: 'JWT', alg: 'RS256', kid: 'k1', ...header })}.${encode({
    iss: ISSUER,
    aud: APP_ID,
    nbf: at - 60,
    exp: at + 3600,
    serviceurl: SERVICE,
    ...claims,
  })}`;
  return `${signed}.${sign('RSA-SHA256', Buffer.from(signed), key).toString('base64url')}`;
}

export interface Call {
  method: string;
  url: string;
  /** The path after `/v3/conversations/`, decoded. */
  path: string;
  auth: string | undefined;
  body: Record<string, unknown>;
}

export class FakeTeams {
  readonly calls: Call[] = [];
  readonly urls: string[] = [];
  readonly tokenBodies: URLSearchParams[] = [];
  keys: object[] = [jwk('k1', KEY.publicKey)];
  metadata: Record<string, unknown> = { issuer: ISSUER, jwks_uri: JWKS_URL };
  keysDown = false;
  tokenResponse: (() => Response) | undefined;
  /** Answers of the coming API calls; an error is thrown, `undefined` lets one through. */
  readonly next: (Response | Error | undefined)[] = [];
  private id = 1000;
  private tokens = 0;

  readonly fetch: FetchLike = (url, init) => {
    this.urls.push(url);
    if (init.redirect !== 'error') {
      return Promise.reject(new Error('a redirect would be followed'));
    }
    return this.answer(url, init);
  };

  count(url: string): number {
    return this.urls.filter((u) => u === url).length;
  }

  private answer(url: string, init: RequestInit): Promise<Response> {
    const body = typeof init.body === 'string' ? init.body : '';
    if (url === METADATA_URL || url === this.metadata.jwks_uri) {
      return this.keysDown
        ? Promise.reject(new TypeError('fetch failed'))
        : Promise.resolve(json(url === METADATA_URL ? this.metadata : { keys: this.keys }));
    }
    if (url === `https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`) {
      this.tokenBodies.push(new URLSearchParams(body));
      this.tokens += 1;
      return Promise.resolve(
        this.tokenResponse?.() ??
          json({ access_token: `access-token-${String(this.tokens)}`, expires_in: 3600 }),
      );
    }
    const call: Call = {
      method: init.method ?? 'GET',
      url,
      path: decodeURIComponent(url.split('/v3/conversations/')[1] ?? ''),
      auth: new Headers(init.headers).get('authorization') ?? undefined,
      body: JSON.parse(body) as Record<string, unknown>,
    };
    this.calls.push(call);
    const planned = this.next.shift();
    if (planned instanceof Error) {
      return Promise.reject(planned);
    }
    return Promise.resolve(planned ?? json({ id: String(this.id++) }));
  }
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

export function setup(overrides: Record<string, unknown> = {}, core = new FakeCore()) {
  const cfg = config(overrides);
  const teams = new FakeTeams();
  const lines: string[] = [];
  const sleeps: number[] = [];
  const clock = { now: NOW };
  const now = (): number => clock.now;
  const log = (l: string): void => {
    lines.push(l);
  };
  const api = new TeamsApi({
    appId: cfg.app_id,
    appSecret: cfg.app_secret,
    tenantId: cfg.tenant_id,
    timeoutMs: cfg.timeout,
    fetch: teams.fetch,
    now,
  });
  const bot = new TeamsBot({
    config: cfg,
    api,
    core,
    log,
    fetch: teams.fetch,
    now,
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
  });
  const deliver = (activity: Record<string, unknown>, token = jwt()): Promise<HookResponse> =>
    bot.handle(request(activity, token));
  return { cfg, teams, lines, sleeps, clock, api, bot, core, deliver };
}

export function request(activity: unknown, token?: string, method = 'POST'): HookRequest {
  return {
    method,
    query: new URLSearchParams(),
    headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
    raw: Buffer.from(typeof activity === 'string' ? activity : JSON.stringify(activity)),
  };
}

export function activity(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'message',
    id: '1700000000001',
    timestamp: '2026-01-01T00:00:00.1234567Z',
    channelId: 'msteams',
    serviceUrl: SERVICE,
    from: { id: '29:user', name: 'Miro P', aadObjectId: USER },
    recipient: { id: `28:${APP_ID}`, name: 'Ops' },
    conversation: { id: CHAT, tenantId: TENANT, conversationType: 'personal' },
    channelData: { tenant: { id: TENANT } },
    text: 'hello',
    ...overrides,
  };
}

/** A message in a channel, in the thread under `root`. */
export function channelActivity(root: string, overrides: Record<string, unknown> = {}) {
  return activity({
    conversation: { id: `${CHANNEL_ID};messageid=${root}`, tenantId: TENANT },
    channelData: { tenant: { id: TENANT }, channel: { id: CHANNEL_ID }, replyChain: { id: root } },
    ...overrides,
  });
}

interface Card {
  body: Record<string, unknown>[];
  actions?: { title: string; data: { oa: string }; fallback: { data: { oa: string } } }[];
}

export function cardOf(call: Call | undefined): Card {
  return (call?.body.attachments as { content: Card }[])[0]?.content ?? { body: [] };
}

/** The activity of a tap on button `index` of the card `call` posted. */
export function tap(
  call: Call | undefined,
  index: number,
  overrides: Record<string, unknown> = {},
) {
  const data = cardOf(call).actions?.[index]?.data;
  return activity({
    type: 'invoke',
    name: 'adaptiveCard/action',
    id: 'f:invoke',
    text: undefined,
    replyToId: '1:encrypted-form',
    value: { action: { type: 'Action.Execute', verb: 'answer', data } },
    ...overrides,
  });
}
