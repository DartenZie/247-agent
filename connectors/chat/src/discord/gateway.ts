/**
 * Discord's Gateway protocol over `SocketLoop`: identify, heartbeats, resume. Dispatches go
 * to `onDispatch`, which must return at once: a handler that waited here would hold up the
 * heartbeat ACKs and the button taps behind it.
 */
import { setTimeout as sleep } from 'node:timers/promises';

import { SocketLoop, type LiveSocket } from '../shared/socket.js';
import { DiscordError, type DiscordApi } from './api.js';

const DISPATCH = 0;
const HEARTBEAT = 1;
const IDENTIFY = 2;
const RESUME = 6;
const RECONNECT = 7;
const INVALID_SESSION = 9;
const HELLO = 10;
const HEARTBEAT_ACK = 11;
/** Closing with 1000 or 1001 ends the session; any other code keeps it for a resume. */
const RESUME_CLOSE = 4000;

/** GUILD_MESSAGES, DIRECT_MESSAGES and the privileged MESSAGE_CONTENT. */
export const INTENTS = (1 << 9) | (1 << 12) | (1 << 15);

/** Close codes after which Discord says not to reconnect. */
const FATAL: Readonly<Record<number, string>> = {
  4004: 'Discord refused the bot token',
  4010: 'Discord refused the shard',
  4011: 'the bot is in too many servers for one connection (sharding required)',
  4012: 'Discord no longer serves this Gateway version',
  4013: 'Discord refused the intents as invalid',
  4014: 'the Message Content intent is not enabled: turn it on in the Developer Portal, under Bot, Privileged Gateway Intents',
};
/** The session is gone with the connection: not authenticated, invalid `seq`, timed out. */
const SESSION_LOST = new Set([4003, 4007, 4009]);

/** Failed resumes in a row after which a new session is started instead. */
const RESUME_ATTEMPTS = 3;
/**
 * Discord resets the bot token when a bot identifies more than 1000 times in 24 hours. With
 * this few left, the next one waits until the count starts over.
 */
const IDENTIFY_RESERVE = 50;

interface Frame {
  op: number;
  d?: unknown;
  s?: number | null;
  t?: string | null;
}

interface GatewayBot {
  url: string;
  session_start_limit?: { remaining: number; reset_after: number };
}

export interface GatewayOptions {
  api: DiscordApi;
  token: string;
  onDispatch: (type: string, data: unknown) => void;
  log: (line: string) => void;
  sleep?: ((ms: number) => Promise<void>) | undefined;
}

export class Gateway {
  private readonly loop: SocketLoop;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private session: { id: string; url: string; seq: number } | undefined;
  private resumes = 0;
  private timer: NodeJS.Timeout | undefined;
  private acked = true;
  private giveUp: (err: Error) => void = () => undefined;

  constructor(private readonly opts: GatewayOptions) {
    this.sleepFn = opts.sleep ?? ((ms) => sleep(ms));
    this.loop = new SocketLoop({
      url: () => this.url(),
      onMessage: (frame, socket) => {
        this.onFrame(frame as Frame, socket);
      },
      onClose: (code) => {
        this.onClose(code);
      },
      log: opts.log,
      sleep: this.sleepFn,
    });
  }

  /** Runs until `stop()`; rejects when Discord will not take this bot, with the reason. */
  async run(): Promise<void> {
    const refused = new Promise<never>((_, reject) => {
      this.giveUp = reject;
    });
    try {
      await Promise.race([this.loop.run(), refused]);
    } finally {
      this.stop();
    }
  }

  stop(): void {
    clearTimeout(this.timer);
    this.loop.stop();
  }

  private async url(): Promise<string> {
    if (this.session !== undefined && ++this.resumes > RESUME_ATTEMPTS) {
      this.opts.log('chat: could not resume the Discord session, starting a new one');
      this.session = undefined;
    }
    const base = this.session?.url ?? (await this.identifyUrl());
    const url = new URL(base);
    url.searchParams.set('v', '10');
    url.searchParams.set('encoding', 'json');
    return url.toString();
  }

  private async identifyUrl(): Promise<string> {
    let bot: GatewayBot;
    try {
      bot = await this.opts.api.call<GatewayBot>({
        method: 'GET',
        path: '/gateway/bot',
        what: 'get gateway',
      });
    } catch (err) {
      if (err instanceof DiscordError && err.status === 401) {
        this.giveUp(new Error('Discord refused the bot token'));
      }
      throw err;
    }
    const limit = bot.session_start_limit;
    if (limit !== undefined && limit.remaining < IDENTIFY_RESERVE) {
      this.opts.log(
        `chat: only ${String(limit.remaining)} Discord session starts left; waiting ${String(Math.ceil(limit.reset_after / 1000))}s, because Discord resets the token of a bot that runs out`,
      );
      await this.sleepFn(limit.reset_after);
    }
    return bot.url;
  }

  private onFrame(frame: Frame, socket: LiveSocket): void {
    switch (frame.op) {
      case HELLO:
        this.startHeartbeat((frame.d as { heartbeat_interval: number }).heartbeat_interval, socket);
        this.signIn(socket);
        break;
      case HEARTBEAT:
        this.beat(socket);
        break;
      case HEARTBEAT_ACK:
        this.acked = true;
        break;
      case RECONNECT:
        socket.reconnect(RESUME_CLOSE);
        break;
      case INVALID_SESSION:
        if (frame.d !== true) {
          this.session = undefined;
        }
        socket.reconnect(RESUME_CLOSE);
        break;
      case DISPATCH:
        this.onDispatch(frame);
        break;
    }
  }

  private onDispatch(frame: Frame): void {
    if (frame.t === 'READY') {
      const ready = frame.d as { session_id: string; resume_gateway_url: string };
      this.session = { id: ready.session_id, url: ready.resume_gateway_url, seq: 0 };
    }
    if (frame.t === 'READY' || frame.t === 'RESUMED') {
      this.resumes = 0;
    }
    if (this.session !== undefined && typeof frame.s === 'number') {
      this.session.seq = frame.s;
    }
    if (typeof frame.t === 'string') {
      this.opts.onDispatch(frame.t, frame.d);
    }
  }

  private signIn(socket: LiveSocket): void {
    const { token } = this.opts;
    if (this.session !== undefined) {
      const { id, seq } = this.session;
      socket.send({ op: RESUME, d: { token, session_id: id, seq } });
      return;
    }
    socket.send({
      op: IDENTIFY,
      d: {
        token,
        intents: INTENTS,
        properties: { os: process.platform, browser: '247-agent', device: '247-agent' },
      },
    });
  }

  /** The first beat after a random part of the interval, then one per interval. */
  private startHeartbeat(interval: number, socket: LiveSocket): void {
    clearTimeout(this.timer);
    this.acked = true;
    const next = (wait: number): void => {
      this.timer = setTimeout(() => {
        if (!this.acked) {
          this.opts.log('chat: Discord did not answer a heartbeat, reconnecting');
          socket.reconnect(RESUME_CLOSE);
          return;
        }
        this.acked = false;
        this.beat(socket);
        next(interval);
      }, wait);
      this.timer.unref();
    };
    next(interval * Math.random());
  }

  private beat(socket: LiveSocket): void {
    socket.send({ op: HEARTBEAT, d: this.session?.seq ?? null });
  }

  private onClose(code: number): void {
    clearTimeout(this.timer);
    const reason = FATAL[code];
    if (reason !== undefined) {
      throw new Error(`${reason} (close code ${String(code)})`);
    }
    if (SESSION_LOST.has(code)) {
      this.session = undefined;
    }
  }
}
