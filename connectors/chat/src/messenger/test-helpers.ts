/** A fake Graph API behind `fetch`, and Meta's signed webhook requests, for the tests. */
import { createHmac } from 'node:crypto';

import type { FetchLike } from '@247-agent/connector-sdk';

import { ChatEngine } from '../shared/engine.js';
import type { HookRequest, HookResponse } from '../shared/http.js';
import { FakeCore } from '../shared/testing.js';
import { parseConfig, type MessengerConfig } from './config.js';
import { messengerDriver } from './driver.js';
import { createMessengerApi, type MessengerApi } from './messenger.js';
import { Profiles } from './profiles.js';
import { Webhook } from './webhook.js';

export const PAGE = '682498171943165';
export const PERSON = '1254459154682919';
export const TOKEN = 'EAAB-page-token';
export const APP_SECRET = 'app-secret-value';
export const VERIFY_TOKEN = 'verify-me';

export function config(overrides: Record<string, unknown> = {}): MessengerConfig {
  return parseConfig({
    backend: 'messenger',
    page_id: PAGE,
    page_access_token: TOKEN,
    app_secret: APP_SECRET,
    verify_token: VERIFY_TOKEN,
    chat_id: PERSON,
    listen: { port: 0 },
    ...overrides,
  });
}

export interface GraphCall {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

type Reply = { status: number; body: unknown; headers?: Record<string, string> } | Error;

/** Answers like Graph: `me`, profiles and `messages`; records every call. */
export class FakeGraph {
  readonly calls: GraphCall[] = [];
  me: Record<string, unknown> = { id: PAGE, name: 'Ops Page' };
  profile: () => Promise<Reply> = () => Promise.resolve({ status: 200, body: { name: 'Miro P' } });
  private readonly replies: Reply[] = [];
  private seq = 0;

  readonly fetch: FetchLike = async (url, init) => {
    const at = new URL(url);
    const call: GraphCall = {
      method: init.method ?? 'GET',
      path: at.pathname,
      query: at.searchParams,
      headers: init.headers as Record<string, string>,
      body: JSON.parse(typeof init.body === 'string' ? init.body : '{}') as Record<string, unknown>,
    };
    this.calls.push(call);
    const reply =
      call.method === 'GET' && !call.path.endsWith('/me')
        ? await this.profile()
        : (this.replies.shift() ?? this.usual(call));
    if (reply instanceof Error) {
      throw reply;
    }
    return new Response(JSON.stringify(reply.body), {
      status: reply.status,
      headers: { 'content-type': 'application/json', ...reply.headers },
    });
  };

  /** Queues an answer for the next post (or sign-in). */
  next(reply: Reply): void {
    this.replies.push(reply);
  }

  fail(code: number, message: string, subcode?: number, status = 400): void {
    this.next({ status, body: { error: { code, message, error_subcode: subcode } } });
  }

  /** The bodies posted to `/<page>/messages` that carry a message. */
  get sent(): Record<string, unknown>[] {
    return this.calls.map((c) => c.body).filter((b) => b.message !== undefined);
  }

  /** The payload of button `index` on the last question. */
  button(index: number): string {
    const message = this.sent.at(-1)?.message as {
      quick_replies?: { payload: string }[];
      attachment?: { payload: { buttons: { payload: string }[] } };
    };
    const payload = (message.quick_replies ?? message.attachment?.payload.buttons)?.[index]
      ?.payload;
    if (payload === undefined) {
      throw new Error(`no button ${String(index)} on the last message`);
    }
    return payload;
  }

  private usual(call: GraphCall): Reply {
    if (call.path.endsWith('/me')) {
      return { status: 200, body: this.me };
    }
    this.seq += 1;
    return {
      status: 200,
      body: {
        recipient_id: PERSON,
        ...(call.body.message === undefined ? {} : { message_id: `m_sent-${String(this.seq)}000` }),
      },
    };
  }
}

export function apiFor(cfg: MessengerConfig, graph: FakeGraph): MessengerApi {
  return createMessengerApi({
    pageId: cfg.page_id,
    token: cfg.page_access_token,
    appSecret: cfg.app_secret,
    apiBase: cfg.api_base,
    version: cfg.graph_version,
    timeoutMs: cfg.timeout,
    fetch: graph.fetch,
  });
}

export function setup(overrides: Record<string, unknown> = {}) {
  const cfg = config(overrides);
  const graph = new FakeGraph();
  const core = new FakeCore();
  const lines: string[] = [];
  const sleeps: number[] = [];
  const log = (l: string): void => void lines.push(l);
  const api = apiFor(cfg, graph);
  const driver = messengerDriver(api);
  const bot = new ChatEngine({
    config: cfg,
    driver,
    core,
    log,
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
  });
  const webhook = new Webhook(cfg, bot, driver, new Profiles(api, log, 20), log);
  const deliver = (...events: Record<string, unknown>[]): Promise<HookResponse> =>
    webhook.handle(post(delivery(events)));
  return { cfg, graph, core, lines, sleeps, bot, webhook, deliver };
}

export function sign(raw: Buffer | string, secret = APP_SECRET): string {
  return `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`;
}

export function delivery(events: Record<string, unknown>[], page = PAGE): Record<string, unknown> {
  return { object: 'page', entry: [{ id: page, time: 1_780_300_800_000, messaging: events }] };
}

export function post(body: unknown, signature?: string | null): HookRequest {
  const raw = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  const s = signature === undefined ? sign(raw) : signature;
  return {
    method: 'POST',
    query: new URLSearchParams(),
    headers: s === null ? {} : { 'x-hub-signature-256': s },
    raw,
  };
}

let seq = 0;

/** A `messages` event; `message` overrides the message's fields. */
export function text(
  words: string,
  message: Record<string, unknown> = {},
  sender = PERSON,
): Record<string, unknown> {
  seq += 1;
  return {
    sender: { id: sender },
    recipient: { id: PAGE },
    timestamp: 1_780_300_800_000,
    message: { mid: `m_person-${String(seq)}000`, text: words, ...message },
  };
}

export function postback(payload: string, sender = PERSON): Record<string, unknown> {
  seq += 1;
  return {
    sender: { id: sender },
    recipient: { id: PAGE },
    timestamp: 1_780_300_800_000 + seq,
    postback: { title: 'A button', payload },
  };
}
