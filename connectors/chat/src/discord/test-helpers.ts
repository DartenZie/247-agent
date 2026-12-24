/** A fake Discord for the tests: REST behind `fetch`, the Gateway on a local WebSocket. */
import type { AddressInfo } from 'node:net';

import { WebSocketServer, type WebSocket } from 'ws';

import { FakeCore } from '../shared/testing.js';
import { createDiscordApi } from './api.js';
import { DiscordBot } from './bot.js';
import { parseConfig, type DiscordConfig } from './config.js';
import type { DcInteraction, DcMessage } from './types.js';

export const TOKEN = 'MTk4.secret.token';
export const CHANNEL = '100000000000000042';
export const OTHER = '100000000000000043';
export const USER = '200000000000000007';
export const INTERACTION_TOKEN = 'interaction-secret';

export function config(overrides: Record<string, unknown> = {}): DiscordConfig {
  return parseConfig({ backend: 'discord', token: TOKEN, chat_id: CHANNEL, ...overrides });
}

export interface RestCall {
  method: string;
  path: string;
  query: Record<string, string>;
  body: Record<string, unknown>;
  headers: Record<string, string>;
}

type Reply = () => Response | Promise<Response>;

export function json(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers });
}

let lastId = 0n;
/** A snowflake of now, newer than every one before it. */
export function newId(ms = Date.now()): string {
  const id = BigInt(ms - 1_420_070_400_000) << 22n;
  lastId = id > lastId ? id : lastId + 1n;
  return String(lastId);
}

export function message(content: string, over: Partial<DcMessage> = {}): DcMessage {
  return {
    id: newId(),
    channel_id: CHANNEL,
    author: { id: USER, username: 'miro', global_name: 'Miro P' },
    content,
    timestamp: '2026-06-01T08:00:00.000000+00:00',
    type: 0,
    ...over,
  };
}

export function reply(content: string, to: string, over: Partial<DcMessage> = {}): DcMessage {
  return message(content, { type: 19, message_reference: { message_id: to }, ...over });
}

export function tap(
  custom_id: string,
  message_id: string,
  over: Partial<DcInteraction> = {},
): DcInteraction {
  return {
    id: newId(),
    application_id: '300000000000000001',
    type: 3,
    token: INTERACTION_TOKEN,
    channel_id: CHANNEL,
    data: { custom_id },
    member: { nick: 'Miro', user: { id: USER, username: 'miro' } },
    message: { id: message_id },
    ...over,
  };
}

interface Frame {
  op: number;
  d?: unknown;
}

/** One Gateway connection, from Discord's side. */
export class FakeConnection {
  readonly frames: Frame[] = [];
  closed = false;

  constructor(
    readonly url: string,
    private readonly ws: WebSocket,
    private readonly server: FakeDiscord,
  ) {
    ws.on('message', (data) => {
      const frame = JSON.parse((data as Buffer).toString('utf8')) as Frame;
      this.frames.push(frame);
      if (frame.op === 1 && this.server.answerHeartbeats) {
        this.send({ op: 11 });
      }
    });
    ws.on('close', () => (this.closed = true));
    this.send({ op: 10, d: { heartbeat_interval: server.heartbeatMs } });
  }

  of(op: number): Frame[] {
    return this.frames.filter((f) => f.op === op);
  }

  send(frame: unknown): void {
    this.ws.send(JSON.stringify(frame));
  }

  dispatch(t: string, d: unknown): void {
    this.server.seq += 1;
    this.send({ op: 0, t, s: this.server.seq, d });
  }

  ready(session = 'session-1'): void {
    this.dispatch('READY', {
      session_id: session,
      resume_gateway_url: `${this.server.url}/resume`,
    });
  }

  close(code: number): void {
    this.ws.close(code);
  }
}

export class FakeDiscord {
  readonly calls: RestCall[] = [];
  readonly connections: FakeConnection[] = [];
  /** What `GET messages` serves, per channel, oldest first. */
  readonly channels = new Map<string, DcMessage[]>();
  url = '';
  seq = 0;
  heartbeatMs = 45_000;
  answerHeartbeats = true;
  identifiesLeft = 1000;
  private readonly replies: { match: string; reply: Reply }[] = [];
  private readonly byNonce = new Map<string, unknown>();
  private wss: WebSocketServer | undefined;

  async listen(): Promise<void> {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    this.wss = wss;
    await new Promise((resolve) => wss.once('listening', resolve));
    this.url = `ws://127.0.0.1:${String((wss.address() as AddressInfo).port)}`;
    wss.on('connection', (ws, req) => {
      this.connections.push(new FakeConnection(req.url ?? '', ws, this));
    });
  }

  close(): void {
    this.wss?.clients.forEach((c) => {
      c.terminate();
    });
    this.wss?.close();
  }

  /** Answers the next call whose `METHOD path` contains `match`. */
  next(match: string, reply: Reply): void {
    this.replies.push({ match, reply });
  }

  of(match: string): RestCall[] {
    return this.calls.filter((c) => `${c.method} ${c.path}`.includes(match));
  }

  readonly fetch = (input: string, init: RequestInit): Promise<Response> => {
    const url = new URL(input);
    const call: RestCall = {
      method: init.method ?? 'GET',
      path: url.pathname.replace('/api/v10', ''),
      query: Object.fromEntries(url.searchParams),
      body: typeof init.body === 'string' ? (JSON.parse(init.body) as RestCall['body']) : {},
      headers: init.headers as Record<string, string>,
    };
    this.calls.push(call);
    const i = this.replies.findIndex((r) => `${call.method} ${call.path}`.includes(r.match));
    const scripted = i === -1 ? undefined : this.replies.splice(i, 1)[0];
    return Promise.resolve(scripted === undefined ? this.answer(call) : scripted.reply());
  };

  private answer(call: RestCall): Response {
    if (call.headers.authorization !== `Bot ${TOKEN}`) {
      return json(401, { message: '401: Unauthorized', code: 0 });
    }
    if (call.path === '/users/@me') {
      return json(200, { id: '1', username: 'ops', bot: true });
    }
    if (call.path === '/gateway/bot') {
      return json(200, {
        url: this.url,
        session_start_limit: { remaining: this.identifiesLeft, reset_after: 5000 },
      });
    }
    const channel = /^\/channels\/(\d+)\/messages$/.exec(call.path)?.[1];
    if (channel !== undefined && call.method === 'GET') {
      const { before, limit } = call.query;
      const all = (this.channels.get(channel) ?? []).filter(
        (m) => before === undefined || BigInt(m.id) < BigInt(before),
      );
      return json(200, all.slice(-Number(limit)).reverse());
    }
    if (channel !== undefined) {
      const nonce = call.body.nonce as string | undefined;
      const sent = (nonce === undefined ? undefined : this.byNonce.get(nonce)) ?? {
        id: newId(),
        channel_id: channel,
        components: call.body.components ?? [],
      };
      if (nonce !== undefined) {
        this.byNonce.set(nonce, sent);
      }
      return json(200, sent);
    }
    return call.method === 'PATCH' ? json(200, {}) : new Response(null, { status: 204 });
  }
}

export interface Rig {
  discord: FakeDiscord;
  core: FakeCore;
  bot: DiscordBot;
  lines: string[];
  waits: number[];
}

export function rig(
  over: Record<string, unknown> = {},
  discord = new FakeDiscord(),
  core = new FakeCore(),
): Rig {
  const cfg = config(over);
  const lines: string[] = [];
  const waits: number[] = [];
  const api = createDiscordApi({
    token: cfg.token,
    apiBase: cfg.api_base,
    timeoutMs: cfg.timeout,
    fetch: discord.fetch,
  });
  const bot = new DiscordBot(
    cfg,
    api,
    core,
    (l) => lines.push(l),
    (ms) => {
      waits.push(ms);
      return new Promise((resolve) => setTimeout(resolve, 1));
    },
  );
  return { discord, core, bot, lines, waits };
}

/** The `custom_id` of button `index` on the last question posted. */
export function buttonId(discord: FakeDiscord, index = 0): string {
  const rows = discord.of('/messages').findLast((c) => c.body.components !== undefined)?.body
    .components as { components: { custom_id: string }[] }[];
  const id = rows.flatMap((r) => r.components)[index]?.custom_id;
  if (id === undefined) {
    throw new Error(`no button ${String(index)} on the last question`);
  }
  return id;
}
