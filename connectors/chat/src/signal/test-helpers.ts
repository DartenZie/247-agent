/** A fake `signal-cli daemon --http` on 127.0.0.1, for the tests. */
import { createServer, type IncomingMessage as Req, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { FakeCore } from '../shared/testing.js';
import { schema, type SignalConfig } from './config.js';
import type { Envelope, Self } from './events.js';
import { SignalBot } from './signal-bot.js';
import { createSignalApi } from './signal.js';

export const NUMBER = '+420600000001';
export const ACI = '11111111-1111-4111-8111-111111111111';
export const MIRO = '22222222-2222-4222-8222-222222222222';
export const MIRO_NUMBER = '+420600000002';
export const EVE = '33333333-3333-4333-8333-333333333333';
export const GROUP_ID = 'Pmpi+EfPWmsxiomLe9Nx2XF9HOE483p6iKiFj65iMwI=';
export const SELF: Self = { aci: ACI, number: NUMBER };

export function config(overrides: Record<string, unknown> = {}): SignalConfig {
  return schema.parse({ backend: 'signal', account: NUMBER, chat_id: MIRO, ...overrides });
}

export interface RpcCall {
  method: string;
  params: Record<string, unknown>;
}

/** Answers one call: a result, `{ error }`, or `{ status }` for a bare HTTP status. */
type Responder = (params: Record<string, unknown>) => unknown;

export class FakeSignalCli {
  url = '';
  readonly calls: RpcCall[] = [];
  /** The `Last-Event-ID` of every connection to the event stream. */
  readonly connections: (string | undefined)[] = [];
  /** Kept events, replayed to a client that connects with an older id. */
  private readonly events: { seq: number; data: string }[] = [];
  private readonly streams = new Set<ServerResponse>();
  private readonly once = new Map<string, Responder[]>();
  private timestamp = 1_700_000_000_000;
  private readonly server = createServer((req, res) => {
    void this.handle(req, res);
  });

  async listen(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${String((this.server.address() as AddressInfo).port)}`;
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }

  /** Answers the next call of `method` with `fn`; queue several for a sequence. */
  respondOnce(method: string, fn: Responder): void {
    this.once.set(method, [...(this.once.get(method) ?? []), fn]);
  }

  of(method: string): RpcCall[] {
    return this.calls.filter((c) => c.method === method);
  }

  receive(received: unknown): void {
    const event = { seq: this.events.length + 1, data: JSON.stringify(received) };
    this.events.push(event);
    this.streams.forEach((s) => s.write(frame(event)));
  }

  envelope(envelope: Envelope): void {
    this.receive({ account: NUMBER, envelope });
  }

  /** Ends every connection to the event stream. */
  drop(): void {
    this.streams.forEach((s) => s.end());
    this.streams.clear();
  }

  private async handle(req: Req, res: ServerResponse): Promise<void> {
    if (req.url?.startsWith('/api/v1/events') === true) {
      const last = req.headers['last-event-id'] as string | undefined;
      this.connections.push(last);
      res.writeHead(200, { 'content-type': 'text/event-stream' }).write(':\n');
      const after = Number(/^run-(\d+)$/.exec(last ?? '')?.[1] ?? 0);
      this.events.filter((e) => e.seq > after).forEach((e) => res.write(frame(e)));
      this.streams.add(res);
      return;
    }
    let body = '';
    for await (const chunk of req) {
      body += String(chunk);
    }
    const { id, method, params } = JSON.parse(body) as RpcCall & { id: number };
    this.calls.push({ method, params });
    const out = (this.once.get(method)?.shift() ?? (() => this.result(method)))(params) as {
      error?: unknown;
      status?: number;
    };
    if (out.status !== undefined) {
      res.writeHead(out.status).end();
      return;
    }
    res.setHeader('content-type', 'application/json');
    res.end(
      JSON.stringify({
        jsonrpc: '2.0',
        id,
        ...(out.error === undefined ? { result: out } : { error: out.error }),
      }),
    );
  }

  private result(method: string): unknown {
    if (method === 'listAccounts') {
      return [{ number: NUMBER, aci: ACI }];
    }
    this.timestamp += 1;
    return { timestamp: this.timestamp, results: [{ type: 'SUCCESS' }] };
  }
}

function frame(event: { seq: number; data: string }): string {
  return `id:run-${String(event.seq)}\nevent:receive\ndata:${event.data}\n\n`;
}

let clock = Date.now() + 60_000;

interface Opts {
  from?: string;
  number?: string | null;
  group?: string;
  /** The quoted message's id. */
  quote?: string;
}

/** An envelope with a `dataMessage`, taken by Signal's server after the bot's first start. */
export function data(message: Record<string, unknown>, opts: Opts = {}): Envelope {
  clock += 1000;
  const [id, author] = opts.quote?.split(':') ?? [];
  return {
    sourceUuid: opts.from ?? MIRO,
    sourceNumber: opts.number ?? null,
    sourceName: 'Miro',
    timestamp: clock,
    serverReceivedTimestamp: clock,
    dataMessage: {
      timestamp: clock,
      ...(opts.group === undefined ? {} : { groupInfo: { groupId: opts.group } }),
      ...(id === undefined ? {} : { quote: { id: Number(id), authorUuid: author ?? null } }),
      ...message,
    },
  };
}

export const text = (message: string, opts: Opts = {}): Envelope => data({ message }, opts);

export function reaction(
  emoji: string,
  messageId: string,
  opts: Opts & { isRemove?: boolean } = {},
): Envelope {
  const [timestamp, author] = messageId.split(':');
  return data(
    {
      message: null,
      reaction: {
        emoji,
        targetAuthorUuid: author,
        targetSentTimestamp: Number(timestamp),
        isRemove: opts.isRemove ?? false,
      },
    },
    opts,
  );
}

export interface Rig {
  cli: FakeSignalCli;
  core: FakeCore;
  bot: SignalBot;
  logs: string[];
  /** Waits asked of the injected sleep. */
  waits: number[];
  /** A second connector process on the same state. */
  again: () => SignalBot;
}

export function rig(
  cli: FakeSignalCli,
  overrides: Record<string, unknown> = {},
  opts: { idleMs?: number; core?: FakeCore } = {},
): Rig {
  const core = opts.core ?? new FakeCore();
  const logs: string[] = [];
  const waits: number[] = [];
  const cfg = config({ url: cli.url, ...overrides });
  const make = (): SignalBot =>
    new SignalBot(
      cfg,
      createSignalApi({
        url: cfg.url,
        account: cfg.account,
        timeoutMs: cfg.timeout,
        ...(opts.idleMs === undefined ? {} : { idleMs: opts.idleMs }),
      }),
      SELF,
      core,
      (line) => logs.push(line),
      (ms) => {
        waits.push(ms);
        return new Promise((resolve) => setTimeout(resolve, 5));
      },
    );
  return { cli, core, bot: make(), logs, waits, again: make };
}
