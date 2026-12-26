import type { AddressInfo } from 'node:net';

import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';

import { SocketLoop, type SocketHandlers } from './socket.js';

let server: WebSocketServer | undefined;
let loop: SocketLoop | undefined;
afterEach(() => {
  loop?.stop();
  server?.close();
});

async function start(
  onConnection: (ws: WebSocket, n: number) => void,
  handlers: Partial<SocketHandlers>,
) {
  let n = 0;
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  server = wss;
  await new Promise((resolve) => wss.once('listening', resolve));
  wss.on('connection', (ws) => {
    onConnection(ws, ++n);
  });
  const lines: string[] = [];
  const waits: number[] = [];
  const url = `ws://127.0.0.1:${String((wss.address() as AddressInfo).port)}`;
  loop = new SocketLoop({
    url: () => Promise.resolve(url),
    onMessage: () => undefined,
    log: (l) => lines.push(l),
    sleep: (ms) => {
      waits.push(ms);
      return Promise.resolve();
    },
    ...handlers,
  });
  return { lines, waits, done: loop.run() };
}

describe('SocketLoop', () => {
  it('handles frames one at a time in order, and drops one whose handler throws', async () => {
    const seen: unknown[] = [];
    let finish: () => void = () => undefined;
    const all = new Promise<void>((resolve) => (finish = resolve));
    const { lines } = await start(
      (ws) => {
        ws.send('not json');
        for (const i of [1, 2, 3]) {
          ws.send(JSON.stringify(i));
        }
      },
      {
        onMessage: async (m) => {
          await new Promise((r) => setTimeout(r, m === 1 ? 20 : 0));
          if (m === 2) {
            throw new Error('two');
          }
          seen.push(m);
          if (m === 3) {
            finish();
          }
        },
      },
    );
    await all;
    expect(seen).toEqual([1, 3]);
    expect(lines).toEqual([
      'chat: ignoring a frame that is not JSON',
      'chat: could not handle a message: two',
    ]);
  });

  it('reconnects with a growing wait, asking for the URL again, also after a failing one', async () => {
    let asked = 0;
    let finish: () => void = () => undefined;
    const third = new Promise<void>((resolve) => (finish = resolve));
    const { waits, done } = await start(
      (ws, n) => {
        if (n < 3) {
          ws.close(1001, 'moving');
        } else {
          finish();
        }
      },
      {
        url: () => {
          asked += 1;
          const port = (server?.address() as AddressInfo).port;
          return asked === 2
            ? Promise.reject(new Error('no ticket'))
            : Promise.resolve(`ws://127.0.0.1:${String(port)}`);
        },
      },
    );
    await third;
    expect(waits).toEqual([1000, 2000, 4000]);
    loop?.stop();
    await done;
  });

  it('gives up when onClose throws, as on a revoked token', async () => {
    const { done } = await start(
      (ws) => {
        ws.close(4004, 'auth');
      },
      {
        onClose: (code) => {
          if (code === 4004) {
            throw new Error('the token was refused');
          }
        },
      },
    );
    await expect(done).rejects.toThrow('the token was refused');
  });
});
