/** A fake Slack for the tests: the Web API behind `fetch`, and a Socket Mode server on 127.0.0.1. */
import type { AddressInfo } from 'node:net';

import { WebSocketServer, type WebSocket } from 'ws';

import { createSlackApi, type SlackApi } from './api.js';
import { parseConfig, type SlackConfig } from './config.js';
import type { Block } from './render.js';

export const BOT_TOKEN = 'xoxb-1-secret';
export const APP_TOKEN = 'xapp-1-secret';
export const CHAT = 'C0MAIN';
export const BOT_USER = 'U0BOT';

export function config(overrides: Record<string, unknown> = {}): SlackConfig {
  return parseConfig({
    backend: 'slack',
    bot_token: BOT_TOKEN,
    app_token: APP_TOKEN,
    chat_id: CHAT,
    ...overrides,
  });
}

export interface ApiCall {
  method: string;
  params: Record<string, unknown>;
}

interface Posted {
  ts: string;
  text: string;
  blocks: Block[];
}

interface Failure {
  error?: string;
  status?: number;
  retryAfter?: number;
  needed?: string;
}

export class FakeSlack {
  readonly calls: ApiCall[] = [];
  readonly api: SlackApi;
  /** What the chat shows, by `ts`. */
  readonly posted = new Map<string, Posted>();
  socketUrl = 'wss://socket.test/link';
  private seq = 0;
  private readonly failures = new Map<string, Failure[]>();

  constructor(cfg: SlackConfig = config()) {
    this.api = createSlackApi({
      botToken: cfg.bot_token,
      appToken: cfg.app_token,
      apiBase: cfg.api_base,
      timeoutMs: cfg.timeout,
      fetch: (url, init) => Promise.resolve(this.handle(new URL(url), init)),
    });
  }

  failNext(method: string, failure: Failure): void {
    this.failures.set(method, [...(this.failures.get(method) ?? []), failure]);
  }

  of(method: string): Record<string, unknown>[] {
    return this.calls.filter((c) => c.method === method).map((c) => c.params);
  }

  /** The buttons on the message `ts`. */
  buttons(ts: string): { value: string; text: { text: string } }[] {
    const actions = this.posted.get(ts)?.blocks.find((b) => b.type === 'actions');
    return (actions?.elements ?? []) as { value: string; text: { text: string } }[];
  }

  private handle(url: URL, init: RequestInit): Response {
    const method = url.pathname.replace('/api/', '');
    const token = method === 'apps.connections.open' ? APP_TOKEN : BOT_TOKEN;
    if (new Headers(init.headers).get('authorization') !== `Bearer ${token}`) {
      return json({ ok: false, error: 'invalid_auth' });
    }
    const params =
      init.method === 'GET'
        ? Object.fromEntries(url.searchParams)
        : (JSON.parse(typeof init.body === 'string' ? init.body : '{}') as Record<string, unknown>);
    this.calls.push({ method, params });
    const failure = this.failures.get(method)?.shift();
    if (failure !== undefined) {
      return json(
        { ok: false, error: failure.error, needed: failure.needed },
        failure.status,
        failure.retryAfter === undefined ? {} : { 'retry-after': String(failure.retryAfter) },
      );
    }
    return json({ ok: true, ...this.result(method, params) });
  }

  private result(method: string, params: Record<string, unknown>): object {
    switch (method) {
      case 'auth.test':
        return { user_id: BOT_USER, user: 'ops', team: 'Acme' };
      case 'apps.connections.open':
        return { url: this.socketUrl };
      case 'users.info':
        return {
          user: { name: 'miro', real_name: 'Miro P', profile: { display_name: '' } },
        };
      case 'chat.postMessage': {
        const ts = `1700000000.${String(++this.seq).padStart(6, '0')}`;
        this.store(ts, params);
        return { ts };
      }
      case 'chat.update':
        this.store(String(params.ts), params);
        return {};
      case 'conversations.replies': {
        // A thread's first message comes back whatever the time range.
        const parent = { ts: params.ts, text: 'the parent' };
        const found = this.posted.get(String(params.latest));
        const messages = found?.ts === params.ts ? [] : [parent];
        return { messages: found === undefined ? messages : [...messages, found] };
      }
      default:
        return {};
    }
  }

  private store(ts: string, params: Record<string, unknown>): void {
    this.posted.set(ts, {
      ts,
      text: String(params.text),
      blocks: ((params.blocks as Block[] | undefined) ?? []).map((b, i) => ({
        ...b,
        block_id: `b${String(i)}`,
      })),
    });
  }
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers });
}

/** The Socket Mode side: every connection, and the envelope ids acknowledged. */
export class FakeSocketMode {
  readonly acks: string[] = [];
  readonly connections: WebSocket[] = [];
  private constructor(private readonly server: WebSocketServer) {
    server.on('connection', (ws) => {
      this.connections.push(ws);
      ws.on('message', (data) => {
        this.acks.push(
          (JSON.parse((data as Buffer).toString()) as { envelope_id: string }).envelope_id,
        );
      });
      ws.send(JSON.stringify({ type: 'hello', num_connections: 1 }));
    });
  }

  static async listen(): Promise<FakeSocketMode> {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise((resolve) => server.once('listening', resolve));
    return new FakeSocketMode(server);
  }

  get url(): string {
    return `ws://127.0.0.1:${String((this.server.address() as AddressInfo).port)}/?ticket=t`;
  }

  /** Sends on the newest connection. */
  send(frame: unknown): void {
    this.connections.at(-1)?.send(JSON.stringify(frame));
  }

  close(): void {
    for (const ws of this.connections) {
      ws.terminate();
    }
    this.server.close();
  }
}

export function messageEnvelope(
  envelope_id: string,
  text: string,
  event: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: 'events_api',
    envelope_id,
    payload: {
      type: 'event_callback',
      event: {
        type: 'message',
        channel: CHAT,
        user: 'U1',
        text,
        ts: '1700000500.000100',
        ...event,
      },
    },
  };
}

export function tapEnvelope(
  envelope_id: string,
  value: string,
  over: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: 'interactive',
    envelope_id,
    payload: {
      type: 'block_actions',
      user: { id: 'U1', username: 'miro' },
      channel: { id: CHAT, name: 'ops' },
      container: { type: 'message', channel_id: CHAT },
      actions: [{ type: 'button', action_id: 'oa:0', value }],
      ...over,
    },
  };
}
