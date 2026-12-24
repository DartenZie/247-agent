/**
 * A WebSocket that stays connected: connects, hands text frames over one at a time in
 * order, notices a dead connection and reconnects with backoff until `stop()`.
 */
import { setTimeout as sleep } from 'node:timers/promises';

import { WebSocket } from 'ws';

import { errorText } from './state.js';

const BACKOFF_MIN_MS = 1000;
const BACKOFF_MAX_MS = 30_000;
/** A connection this old counts as good: the next failure starts the backoff over. */
const STABLE_MS = 30_000;
/** How often the connection is pinged; one unanswered ping ends it. */
const PING_MS = 30_000;
const HANDSHAKE_MS = 15_000;

export interface SocketHandlers {
  /** The URL for the next connection, asked anew each time. A throw is backed off. */
  url: () => Promise<string>;
  onOpen?: (socket: LiveSocket) => void | Promise<void>;
  /**
   * One text frame, parsed. The next one waits for it. A throw is logged and the frame
   * dropped, so a handler that must not lose it retries itself.
   */
  onMessage: (message: unknown, socket: LiveSocket) => void | Promise<void>;
  /** The connection ended; throws to give up for good (a revoked token). */
  onClose?: (code: number, reason: string) => void;
  log: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
}

/** The connection a handler is called with. */
export interface LiveSocket {
  send(message: unknown): void;
  /** Ends this connection, with a close code of 3000-4999 if given; the loop makes a new one. */
  reconnect(code?: number): void;
}

export class SocketLoop {
  private stopped = false;
  private current: WebSocket | undefined;

  constructor(private readonly handlers: SocketHandlers) {}

  /** Connects and reconnects until `stop()`; rejects only when `onClose` throws. */
  async run(): Promise<void> {
    const wait = this.handlers.sleep ?? ((ms: number) => sleep(ms));
    let backoff = BACKOFF_MIN_MS;
    while (!this.isStopped()) {
      const started = Date.now();
      let why: string;
      let closed: { code: number; reason: string } | undefined;
      try {
        const url = await this.handlers.url();
        if (this.isStopped()) {
          return;
        }
        closed = await this.connection(url);
        why = `closed (${String(closed.code)}${closed.reason === '' ? '' : ` ${closed.reason}`})`;
      } catch (err) {
        why = errorText(err);
      }
      if (this.isStopped()) {
        return;
      }
      if (closed !== undefined) {
        this.handlers.onClose?.(closed.code, closed.reason);
      }
      if (Date.now() - started >= STABLE_MS) {
        backoff = BACKOFF_MIN_MS;
      }
      this.handlers.log(`chat: connection ${why}; reconnecting in ${String(backoff / 1000)}s`);
      await wait(backoff);
      backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
    }
  }

  private isStopped(): boolean {
    return this.stopped;
  }

  stop(): void {
    this.stopped = true;
    this.current?.terminate();
  }

  /** One connection's life: resolves when it closes, rejects when it never opened. */
  private connection(url: string): Promise<{ code: number; reason: string }> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url, { handshakeTimeout: HANDSHAKE_MS });
      this.current = ws;
      const live: LiveSocket = {
        send: (message) => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify(message));
          }
        },
        reconnect: (code) => {
          ws.close(code);
          // A peer that does not answer the close must not keep the loop waiting.
          setTimeout(() => {
            ws.terminate();
          }, 5000).unref();
        },
      };
      let queue: Promise<void> = Promise.resolve();
      const enqueue = (fn: () => void | Promise<void>): void => {
        queue = queue.then(fn).catch((err: unknown) => {
          this.handlers.log(`chat: could not handle a message: ${errorText(err)}`);
        });
      };
      let alive = true;
      let opened = false;
      const ping = setInterval(() => {
        if (!alive) {
          ws.terminate();
          return;
        }
        alive = false;
        ws.ping();
      }, PING_MS);
      ping.unref();
      ws.on('pong', () => {
        alive = true;
      });
      ws.on('open', () => {
        opened = true;
        enqueue(() => this.handlers.onOpen?.(live));
      });
      ws.on('message', (data, isBinary) => {
        alive = true;
        if (isBinary) {
          return;
        }
        let message: unknown;
        try {
          message = JSON.parse((data as Buffer).toString('utf8'));
        } catch {
          this.handlers.log('chat: ignoring a frame that is not JSON');
          return;
        }
        enqueue(() => this.handlers.onMessage(message, live));
      });
      ws.on('error', (err) => {
        if (!opened) {
          clearInterval(ping);
          reject(err);
        }
      });
      ws.on('close', (code, reason) => {
        clearInterval(ping);
        void queue.then(() => {
          resolve({ code, reason: reason.toString('utf8') });
        });
      });
    });
  }
}
