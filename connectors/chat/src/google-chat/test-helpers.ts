/** The token endpoint, the Chat API and one Pub/Sub subscription behind `fetch`, for the tests. */
import { createVerify, generateKeyPairSync } from 'node:crypto';

import { FakeCore } from '../shared/testing.js';
import { GoogleChatBot } from './bot.js';
import { parseConfig, type GoogleChatConfig } from './config.js';
import { createGoogleApi, type GoogleApi } from './google.js';

const pair = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
export const PRIVATE_KEY = pair.privateKey;
export const KEY = {
  type: 'service_account',
  private_key_id: 'kid1',
  private_key: PRIVATE_KEY,
  client_email: 'bot@proj.iam.gserviceaccount.com',
};
export const SPACE = 'spaces/AAA';
export const SUBSCRIPTION = 'projects/proj/subscriptions/chat-events';
export const USER = 'users/123456789012345678901';

export function config(overrides: Record<string, unknown> = {}): GoogleChatConfig {
  return parseConfig({
    backend: 'google-chat',
    credentials: KEY,
    subscription: SUBSCRIPTION,
    chat_id: SPACE,
    ...overrides,
  });
}

export interface Call {
  /** `POST messages`, `PATCH messages`, `POST pull`, … */
  op: string;
  url: URL;
  body: Record<string, unknown>;
}

interface Failure {
  status: number;
  message: string;
  headers?: Record<string, string>;
}

export class FakeGoogle {
  readonly calls: Call[] = [];
  /** The claims of every assertion exchanged for a token. */
  readonly signIns: Record<string, unknown>[] = [];
  /** Events waiting in the subscription, and those handed out but not acknowledged. */
  readonly queue: { id: string; data: string; publishTime: string }[] = [];
  readonly acked: string[] = [];
  readonly messages = new Map<string, Record<string, unknown>>();
  permissions = ['pubsub.subscriptions.consume'];
  now = Date.parse('2026-06-01T08:00:00Z');
  readonly slept: number[] = [];
  private readonly failures = new Map<string, (Failure | Error)[]>();
  private readonly requestIds = new Map<string, string>();
  private readonly leased = new Map<string, FakeGoogle['queue'][number]>();
  private seq = 0;
  private revoked = new Set<string>();

  readonly api: GoogleApi = createGoogleApi({
    credentials: config().credentials,
    timeoutMs: 1000,
    fetch: (url, init) => this.handle(new URL(url), init),
    now: () => this.now,
  });

  readonly sleep = (ms: number): Promise<void> => {
    this.slept.push(ms);
    this.now += ms;
    return Promise.resolve();
  };

  failNext(op: string, failure: Failure | Error): void {
    this.failures.set(op, [...(this.failures.get(op) ?? []), failure]);
  }

  of(op: string): Call[] {
    return this.calls.filter((c) => c.op === op);
  }

  publish(event: unknown, publishTime = '2026-06-01T08:00:00Z'): string {
    const id = `ps${String(++this.seq)}`;
    const data = typeof event === 'string' ? event : JSON.stringify(event);
    this.queue.push({ id, data: Buffer.from(data).toString('base64'), publishTime });
    return id;
  }

  revokeToken(): void {
    this.revoked.add(`token-${String(this.signIns.length)}`);
  }

  private handle(url: URL, init: RequestInit): Promise<Response> {
    const text = typeof init.body === 'string' ? init.body : '';
    if (url.host === 'oauth2.googleapis.com') {
      return Promise.resolve(this.token(text));
    }
    const headers = new Headers(init.headers);
    const token = `token-${String(this.signIns.length)}`;
    if (headers.get('authorization') !== `Bearer ${token}` || this.revoked.has(token)) {
      return Promise.resolve(failed({ status: 401, message: 'invalid credentials' }));
    }
    const [, verb] = /:(\w+)$/.exec(url.pathname) ?? [];
    const what = verb ?? (/\/messages(\/|$)/.test(url.pathname) ? 'messages' : 'space');
    const op = `${init.method ?? 'GET'} ${what}`;
    const body = (text === '' ? {} : JSON.parse(text)) as Record<string, unknown>;
    this.calls.push({ op, url, body });
    const failure = this.failures.get(op)?.shift();
    if (failure instanceof Error) {
      return Promise.reject(failure);
    }
    return Promise.resolve(failure === undefined ? this.answer(op, url, body) : failed(failure));
  }

  private token(form: string): Response {
    const failure = this.failures.get('token')?.shift();
    if (failure !== undefined && !(failure instanceof Error)) {
      return json({ error: 'invalid_grant', error_description: failure.message }, failure.status);
    }
    const params = new URLSearchParams(form);
    const [header = '', claims = '', signature = ''] = (params.get('assertion') ?? '').split('.');
    const valid = createVerify('RSA-SHA256')
      .update(`${header}.${claims}`)
      .verify(pair.publicKey, signature, 'base64url');
    if (!valid || params.get('grant_type') !== 'urn:ietf:params:oauth:grant-type:jwt-bearer') {
      return json({ error: 'invalid_grant' }, 400);
    }
    this.signIns.push(
      JSON.parse(Buffer.from(claims, 'base64url').toString()) as Record<string, unknown>,
    );
    return json({ access_token: `token-${String(this.signIns.length)}`, expires_in: 3600 });
  }

  private answer(op: string, url: URL, body: Record<string, unknown>): Response {
    const name = url.pathname.replace('/v1/', '');
    switch (op) {
      case 'GET space':
        return json({ name, displayName: 'Ops' });
      case 'POST testIamPermissions':
        return json(this.permissions.length === 0 ? {} : { permissions: this.permissions });
      case 'POST messages': {
        const requestId = url.searchParams.get('requestId');
        const known = requestId === null ? undefined : this.requestIds.get(requestId);
        if (known !== undefined) {
          return json(this.messages.get(known));
        }
        const id = String(++this.seq);
        const message = {
          thread: { name: `${SPACE}/threads/T${id}` },
          ...body,
          name: `${name}/T${id}.M${id}`,
          createTime: '2026-06-01T08:00:00.123456Z',
        };
        this.messages.set(message.name, message);
        if (requestId !== null) {
          this.requestIds.set(requestId, message.name);
        }
        return json(message);
      }
      case 'GET messages': {
        const message = this.messages.get(name);
        return message === undefined
          ? failed({ status: 404, message: 'Message not found' })
          : json(message);
      }
      case 'PATCH messages':
        this.messages.set(name, { ...this.messages.get(name), ...body });
        return json(this.messages.get(name));
      case 'POST pull': {
        const items = this.queue.splice(0, Number(body.maxMessages));
        for (const item of items) {
          this.leased.set(item.id, item);
        }
        return json(
          items.length === 0
            ? {}
            : {
                receivedMessages: items.map(({ id, data, publishTime }) => ({
                  ackId: id,
                  message: { data, messageId: id, publishTime },
                })),
              },
        );
      }
      case 'POST acknowledge':
        this.acked.push(...(body.ackIds as string[]));
        return json({});
      case 'POST modifyAckDeadline':
        for (const id of body.ackIds as string[]) {
          const item = this.leased.get(id);
          if (item !== undefined) {
            this.queue.push(item);
          }
        }
        return json({});
      default:
        return failed({ status: 404, message: `no fake for ${op}` });
    }
  }
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers });
}

function failed({ status, message, headers }: Failure): Response {
  return json({ error: { code: status, message } }, status, headers);
}

export function setup(overrides: Record<string, unknown> = {}) {
  const google = new FakeGoogle();
  const core = new FakeCore();
  const log: string[] = [];
  const start = () =>
    new GoogleChatBot(config(overrides), {
      api: google.api,
      core,
      log: (line) => log.push(line),
      sleep: google.sleep,
      now: () => google.now,
    });
  return { google, core, log, bot: start(), restart: start };
}

const SENDER = { name: USER, displayName: 'Miro P', type: 'HUMAN' };
let messageSeq = 0;

export function chatMessage(text: string, extra: Record<string, unknown> = {}) {
  const id = `U${String(++messageSeq)}`;
  return {
    name: `${SPACE}/messages/${id}.${id}`,
    sender: SENDER,
    createTime: '2026-06-01T08:00:00.123456Z',
    text,
    argumentText: text,
    thread: { name: `${SPACE}/threads/${id}` },
    ...extra,
  };
}

export function messageEvent(message: Record<string, unknown>, space = SPACE) {
  return { type: 'MESSAGE', space: { name: space }, user: SENDER, message };
}

/** The value button `index` of a posted question carries. */
export function buttonValue(google: FakeGoogle, name: string, index: number): string {
  const card = JSON.stringify(google.messages.get(name)?.cardsV2);
  const value = [...card.matchAll(/"key":"oa","value":"([^"]+)"/g)][index]?.[1];
  if (value === undefined) {
    throw new Error(`no button ${String(index)} on ${name}`);
  }
  return value;
}

export function clickEvent(name: string, value: string, user: string = USER) {
  return {
    type: 'CARD_CLICKED',
    space: { name: SPACE },
    user: { ...SENDER, name: user },
    message: { name },
    action: { actionMethodName: 'answer', parameters: [{ key: 'oa', value }] },
  };
}
