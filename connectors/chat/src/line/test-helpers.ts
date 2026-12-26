/** A fake Messaging API behind `fetch`, and signed webhook requests, for the tests. */
import { createHmac } from 'node:crypto';

import type { HookRequest, HookResponse } from '../shared/http.js';
import { FakeCore } from '../shared/testing.js';
import { createLineApi, type LineApi } from './api.js';
import { LineBot } from './bot.js';
import { parseConfig, type LineConfig } from './config.js';
import type { LineEvent } from './webhook.js';

export const TOKEN = 'channel-access-token/secret=';
export const SECRET = 'channel-secret-0123456789';

export const id = (kind: 'U' | 'C' | 'R', digit: string): string => kind + digit.repeat(32);
export const MIRO = id('U', '1');
export const EVA = id('U', '2');
export const GROUP = id('C', 'a');

export function config(overrides: Record<string, unknown> = {}): LineConfig {
  return parseConfig({
    backend: 'line',
    channel_access_token: TOKEN,
    channel_secret: SECRET,
    chat_id: MIRO,
    listen: { port: 0 },
    ...overrides,
  });
}

export interface ApiCall {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

interface Answer {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}

/** Records every call and drops a repeated retry key, as LINE does. */
export class FakeLine {
  readonly calls: ApiCall[] = [];
  readonly api: LineApi;
  readonly names = new Map([
    [MIRO, 'Miro'],
    [EVA, 'Eva'],
  ]);
  /** Per path, one entry per coming call; an error is thrown by `fetch`. */
  private readonly answers = new Map<string, (Answer | Error)[]>();
  private readonly accepted = new Map<string, unknown>();
  private nextId = 461230966842064900n;

  constructor() {
    this.api = createLineApi({
      token: TOKEN,
      secret: SECRET,
      apiBase: 'https://api.line.me',
      timeoutMs: 1000,
      fetch: (url, init) => this.handle(url, init),
    });
  }

  next(path: string, answer: Answer | Error): void {
    this.answers.set(path, [...(this.answers.get(path) ?? []), answer]);
  }

  /** The next push is taken by LINE, but its response never arrives. */
  loseNextPush(): void {
    this.lose = true;
  }
  private lose = false;

  of(path: string): ApiCall[] {
    return this.calls.filter((c) => c.path === path);
  }

  get pushes(): ApiCall[] {
    return this.of('/v2/bot/message/push');
  }

  /** The message object of push or reply `call`. */
  static message(call: ApiCall | undefined): Record<string, unknown> {
    return (call?.body.messages as Record<string, unknown>[])[0] ?? {};
  }

  private handle(url: string, init: RequestInit): Promise<Response> {
    const path = new URL(url).pathname;
    const headers = init.headers as Record<string, string>;
    const body = JSON.parse(typeof init.body === 'string' ? init.body : '{}') as Record<
      string,
      unknown
    >;
    this.calls.push({ method: init.method ?? 'GET', path, headers, body });
    const queued = this.answers.get(path)?.shift();
    if (queued instanceof Error) {
      return Promise.reject(queued);
    }
    const a = queued ?? this.answer(path, headers);
    if (this.lose && path.endsWith('/push')) {
      this.lose = false;
      return Promise.reject(new DOMException('timed out', 'TimeoutError'));
    }
    return Promise.resolve(
      new Response(JSON.stringify(a.body), { status: a.status, headers: a.headers ?? {} }),
    );
  }

  private answer(path: string, headers: Record<string, string>): Answer {
    if (headers.authorization !== `Bearer ${TOKEN}`) {
      return { status: 401, body: { message: 'Authentication failed' } };
    }
    if (path.endsWith('/push')) {
      const key = headers['x-line-retry-key'];
      if (key !== undefined && this.accepted.has(key)) {
        return {
          status: 409,
          body: {
            message: 'The retry key is already accepted',
            sentMessages: this.accepted.get(key),
          },
        };
      }
      this.nextId += 1n;
      const sentMessages = [
        { id: String(this.nextId), quoteToken: `quote-${String(this.nextId)}` },
      ];
      if (key !== undefined) {
        this.accepted.set(key, sentMessages);
      }
      return { status: 200, body: { sentMessages } };
    }
    const user = /^\/v2\/bot\/(?:profile|group\/\w+\/member|room\/\w+\/member)\/(\w+)$/.exec(path);
    if (user !== null) {
      const displayName = this.names.get(user[1] ?? '');
      return displayName === undefined
        ? { status: 404, body: { message: 'Not found' } }
        : { status: 200, body: { displayName, userId: user[1] } };
    }
    return { status: 200, body: {} };
  }
}

export interface Rig {
  line: FakeLine;
  core: FakeCore;
  bot: LineBot;
  lines: string[];
  waits: number[];
}

export function rig(
  overrides: Record<string, unknown> = {},
  over: { core?: FakeCore; line?: FakeLine } = {},
): Rig {
  const line = over.line ?? new FakeLine();
  const core = over.core ?? new FakeCore();
  const lines: string[] = [];
  const waits: number[] = [];
  const bot = new LineBot({
    config: config(overrides),
    api: line.api,
    core,
    log: (l) => lines.push(l),
    sleep: (ms) => {
      waits.push(ms);
      return Promise.resolve();
    },
  });
  return { line, core, bot, lines, waits };
}

export function sign(raw: Buffer | string, secret = SECRET): string {
  return createHmac('sha256', secret).update(raw).digest('base64');
}

export function request(events: LineEvent[], signature?: string): HookRequest {
  const raw = Buffer.from(JSON.stringify({ destination: id('U', 'b'), events }));
  return {
    method: 'POST',
    query: new URLSearchParams(),
    headers: { 'x-line-signature': signature ?? sign(raw) },
    raw,
  };
}

export function deliver(bot: LineBot, ...events: LineEvent[]): Promise<HookResponse> {
  return bot.webhook(request(events));
}

let seq = 0;

function event(from: string | undefined, chat: string): LineEvent {
  seq += 1;
  return {
    mode: 'active',
    timestamp: 1_700_000_000_000,
    webhookEventId: `evt-${String(seq)}`,
    deliveryContext: { isRedelivery: false },
    replyToken: `reply-${String(seq)}`,
    source: {
      ...(chat.startsWith('C')
        ? { type: 'group', groupId: chat }
        : chat.startsWith('R')
          ? { type: 'room', roomId: chat }
          : { type: 'user' }),
      ...(from === undefined ? {} : { userId: from }),
    },
  };
}

export function textEvent(
  text: string,
  opts: { from?: string; chat?: string; quoted?: string | number } = {},
): LineEvent {
  const from = opts.from ?? MIRO;
  const e = event(from, opts.chat ?? from);
  const mid = String(500_000_000_000_000_000n + BigInt(seq));
  return {
    ...e,
    type: 'message',
    message: {
      type: 'text',
      id: mid,
      text,
      quoteToken: `quote-${mid}`,
      ...(opts.quoted === undefined ? {} : { quotedMessageId: String(opts.quoted) }),
    },
  };
}

/** A tap; `from: null` leaves the user out, as LINE may in a group. */
export function tapEvent(
  data: string,
  opts: { from?: string | null; chat?: string } = {},
): LineEvent {
  const from = opts.from === null ? undefined : (opts.from ?? MIRO);
  return { ...event(from, opts.chat ?? MIRO), type: 'postback', postback: { data } };
}

/** The postback actions of a pushed question, in order. */
export function buttons(call: ApiCall | undefined): { data: string; displayText: string }[] {
  const contents = FakeLine.message(call).contents as {
    footer: { contents: { action: { data: string; displayText: string } }[] };
  };
  return contents.footer.contents.map((c) => c.action);
}
