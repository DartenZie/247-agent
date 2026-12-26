/** A fake Mattermost server for the tests: REST behind `fetch`, the WebSocket on 127.0.0.1. */
import type { AddressInfo } from 'node:net';

import { WebSocketServer, type WebSocket } from 'ws';

import { FakeCore } from '../shared/testing.js';
import { parseConfig, type MattermostConfig } from './config.js';
import { MattermostDriver, signIn } from './driver.js';
import { createMattermostApi, type MattermostApi, type MmPost } from './mattermost.js';
import { MattermostBot } from './mattermost-bot.js';

export const TOKEN = 'secrettokensecrettoken1234';
/** A 26-character id from a short name. */
export const id = (name: string): string => name.padEnd(26, '0');
export const CHAT = id('chan');
export const ME = id('bot');
export const MIRO = id('miro');
export const EVE = id('eve');
export const ROBOT = id('robot');

export function config(overrides: Record<string, unknown> = {}): MattermostConfig {
  return parseConfig({
    backend: 'mattermost',
    url: 'http://127.0.0.1:1/chat',
    token: TOKEN,
    chat_id: CHAT,
    ...overrides,
  });
}

export interface Call {
  method: string;
  /** Path below `/api/v4`, with the query. */
  path: string;
  body: Record<string, unknown>;
}

interface Failure {
  status: number;
  message?: string;
  headers?: Record<string, string>;
}

export class FakeMattermost {
  readonly calls: Call[] = [];
  readonly posts = new Map<string, MmPost>();
  readonly reactions: { user_id: string; post_id: string; emoji_name: string }[] = [];
  maxPostSize = '16383';
  /** Called before a request is answered; a failure or an error it returns is the answer. */
  intercept: (call: Call) => Failure | Error | undefined = () => undefined;
  private seq = 0;
  clock = 1_700_000_000_000;
  private wss: WebSocketServer | undefined;
  private live: WebSocket | undefined;
  private eventSeq = 0;
  /** Tokens the socket was offered, one per connection. */
  readonly offered: unknown[] = [];

  api(cfg: MattermostConfig): MattermostApi {
    return createMattermostApi({
      url: cfg.url,
      token: cfg.token,
      timeoutMs: cfg.timeout,
      fetch: (url, init) => this.handle(url, init),
    });
  }

  of(method: string, path: RegExp): Call[] {
    return this.calls.filter((c) => c.method === method && path.test(c.path));
  }

  /** A post as if someone wrote it, sent over the socket when one is open. */
  write(user_id: string, message: string, extra: Partial<MmPost> = {}): MmPost {
    const post = this.add({ user_id, message, channel_id: CHAT, ...extra });
    this.event('posted', { post: JSON.stringify(post) }, post.channel_id);
    return post;
  }

  react(user_id: string, post_id: string, emoji_name: string): void {
    const reaction = { user_id, post_id, emoji_name };
    this.reactions.push(reaction);
    this.event('reaction_added', { reaction: JSON.stringify(reaction) }, CHAT);
  }

  event(event: string, data: unknown, channel_id = ''): void {
    if (this.live !== undefined) {
      this.eventSeq += 1;
      this.live.send(
        JSON.stringify({ event, data, broadcast: { channel_id }, seq: this.eventSeq }),
      );
    }
  }

  /** Loses the next event on its way, as an overfull queue would. */
  skipSeq(): void {
    this.eventSeq += 1;
  }

  drop(): void {
    const live = this.live;
    this.live = undefined;
    live?.terminate();
  }

  /** Opens the WebSocket side; returns the server's `url`. */
  async listen(): Promise<string> {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0, path: '/chat/api/v4/websocket' });
    this.wss = wss;
    await new Promise((resolve) => wss.once('listening', resolve));
    wss.on('connection', (ws) => {
      ws.once('message', (raw) => {
        const frame = JSON.parse((raw as Buffer).toString('utf8')) as {
          seq: number;
          action: string;
          data: { token: unknown };
        };
        this.offered.push(frame.data.token);
        if (frame.action !== 'authentication_challenge' || frame.data.token !== TOKEN) {
          ws.close();
          return;
        }
        this.eventSeq = 0;
        this.live = ws;
        ws.send(JSON.stringify({ event: 'hello', data: {}, broadcast: {}, seq: 0 }));
        ws.send(JSON.stringify({ status: 'OK', seq_reply: frame.seq }));
      });
    });
    return `http://127.0.0.1:${String((wss.address() as AddressInfo).port)}/chat`;
  }

  close(): void {
    this.drop();
    this.wss?.close();
  }

  private add(post: Omit<MmPost, 'id' | 'create_at'> & Partial<MmPost>): MmPost {
    this.seq += 1;
    this.clock += 1000;
    const full: MmPost = {
      id: id(`post${String(this.seq)}x`),
      create_at: this.clock,
      root_id: '',
      type: '',
      props: {},
      ...post,
    };
    this.posts.set(full.id, full);
    return full;
  }

  private handle(url: string, init: RequestInit): Promise<Response> {
    const at = new URL(url);
    const call: Call = {
      method: init.method ?? 'GET',
      path: at.pathname.replace('/chat/api/v4', '') + at.search,
      body: JSON.parse(typeof init.body === 'string' ? init.body : '{}') as Record<string, unknown>,
    };
    this.calls.push(call);
    const failure = this.intercept(call);
    if (failure instanceof Error) {
      return Promise.reject(failure);
    }
    if (failure !== undefined) {
      const { status, message, headers } = failure;
      return Promise.resolve(
        new Response(message === undefined ? 'plain' : JSON.stringify({ message }), {
          status,
          ...(headers === undefined ? {} : { headers }),
        }),
      );
    }
    if ((init.headers as Record<string, string>).authorization !== `Bearer ${TOKEN}`) {
      return Promise.resolve(Response.json({ message: `bad session ${TOKEN}` }, { status: 401 }));
    }
    const result = this.answer(call, at);
    return Promise.resolve(
      result === undefined
        ? Response.json({ message: 'not found' }, { status: 404 })
        : Response.json(result),
    );
  }

  private answer(call: Call, at: URL): unknown {
    const [kind, first, second] = call.path.replace(/\?.*/, '').slice(1).split('/');
    const users: Record<string, object> = {
      [ME]: { id: ME, username: 'agent', is_bot: true },
      [MIRO]: { id: MIRO, username: 'miro', first_name: 'Miro', last_name: 'P' },
      [EVE]: { id: EVE, username: 'eve', first_name: '', last_name: '' },
      [ROBOT]: { id: ROBOT, username: 'robot', is_bot: true },
    };
    if (call.method === 'POST' && kind === 'posts') {
      return this.add({ ...(call.body as unknown as MmPost), user_id: ME });
    }
    if (call.method === 'POST' && kind === 'reactions') {
      this.reactions.push(call.body as (typeof this.reactions)[number]);
      return call.body;
    }
    if (kind === 'users' && second === undefined) {
      return users[first === 'me' ? ME : (first ?? '')];
    }
    if (kind === 'users') {
      return { status: 'OK' }; // typing, and a reaction taken away
    }
    if (kind === 'config') {
      return { MaxPostSize: this.maxPostSize };
    }
    if (kind === 'channels' && second === 'members') {
      return first === CHAT ? { channel_id: CHAT, user_id: ME } : undefined;
    }
    if (kind === 'channels') {
      const size = Number(at.searchParams.get('per_page'));
      const from = Number(at.searchParams.get('page')) * size;
      const all = [...this.posts.values()]
        .filter((p) => p.channel_id === first)
        .sort((a, b) => b.create_at - a.create_at)
        .slice(from, from + size);
      return { order: all.map((p) => p.id), posts: Object.fromEntries(all.map((p) => [p.id, p])) };
    }
    if (kind === 'posts' && second === 'reactions') {
      const found = this.reactions.filter((r) => r.post_id === first);
      return found.length === 0 ? null : found;
    }
    return kind === 'posts' ? this.posts.get(first ?? '') : undefined;
  }
}

/** A signed-in bot on a fake server, not yet receiving. */
export async function setUp(
  overrides: Record<string, unknown> = {},
  server = new FakeMattermost(),
  core = new FakeCore(),
) {
  const cfg = config(overrides);
  const lines: string[] = [];
  const waits: number[] = [];
  const log = (l: string) => void lines.push(l);
  const wait = (ms: number) => {
    waits.push(ms);
    return new Promise<void>((r) => setTimeout(r, 2));
  };
  const api = server.api(cfg);
  const session = await signIn(api, cfg, log);
  const driver = new MattermostDriver(api, session, log, wait);
  const bot = new MattermostBot(cfg, api, session, driver, core, log, wait);
  return { bot, server, core, lines, waits };
}
