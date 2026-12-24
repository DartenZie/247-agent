import type { Server } from 'node:http';
import { connect } from 'node:net';

import { CoreApiError } from '@247-agent/connector-sdk';
import { afterEach, describe, expect, it } from 'vitest';

import { HookRefused, jsonBody, listen, type HookRequest, type HookResponse } from './http.js';

const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    s.close();
  }
});

async function hook(handler: (r: HookRequest) => Promise<HookResponse>) {
  const lines: string[] = [];
  const { server, port } = await listen({
    listen: { host: '127.0.0.1', port: 0 },
    path: '/hook',
    handler,
    log: (l) => lines.push(l),
  });
  servers.push(server);
  return { base: `http://127.0.0.1:${String(port)}`, port, lines };
}

describe('listen', () => {
  it('hands over the raw bytes, query and headers, and sends the answer', async () => {
    let seen: HookRequest | undefined;
    const { base } = await hook((r) => {
      seen = r;
      return Promise.resolve({ status: 200, body: 'challenge' });
    });
    const res = await fetch(`${base}/hook?a=1`, {
      method: 'POST',
      body: '{"x": "é"}',
      headers: { 'x-sig': 's' },
    });
    expect([res.status, await res.text()]).toEqual([200, 'challenge']);
    expect(seen?.raw.toString('utf8')).toBe('{"x": "é"}');
    expect(seen?.query.get('a')).toBe('1');
    expect(seen?.headers['x-sig']).toBe('s');
  });

  it('serves nothing but its path and /healthz', async () => {
    const { base } = await hook(() => Promise.reject(new Error('not called')));
    expect((await fetch(`${base}/other`)).status).toBe(404);
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
    expect((await fetch(`${base}/hook`, { method: 'DELETE' })).status).toBe(405);
  });

  it('refuses a body over the limit without calling the handler', async () => {
    let called = false;
    const { base } = await hook(() => {
      called = true;
      return Promise.resolve({ status: 200 });
    });
    const status = await fetch(`${base}/hook`, {
      method: 'POST',
      body: 'x'.repeat(3 * 1024 * 1024 + 1),
    }).then(
      (r) => r.status,
      () => 413, // the connection may close before the body is all sent
    );
    expect([status, called]).toEqual([413, false]);
  });

  it.each([
    ['a refusal', new HookRefused(401, 'bad signature'), 401],
    ['the core away', Object.assign(new Error('x'), { code: 'ECONNREFUSED' }), 503],
    ['the core refusing the event for good', new CoreApiError(400, 'bad event'), 200],
  ])('turns %s into the status that makes the service repeat or not', async (_, err, status) => {
    const { base, lines } = await hook(() => Promise.reject(err));
    const res = await fetch(`${base}/hook`, { method: 'POST', body: '{}' });
    expect(res.status).toBe(status);
    expect(await res.text()).toBe('');
    expect(lines).toHaveLength(1);
  });

  it('survives a sender that goes away mid-body', async () => {
    const { base, port } = await hook(() => Promise.resolve({ status: 200 }));
    await new Promise<void>((resolve) => {
      const s = connect(port, '127.0.0.1', () => {
        s.write('POST /hook HTTP/1.1\r\nhost: x\r\ncontent-length: 10\r\n\r\nabc', () => {
          s.destroy();
          resolve();
        });
      });
    });
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
  });
});

describe('jsonBody', () => {
  it('takes an object and refuses anything else', () => {
    expect(jsonBody(Buffer.from('{"a":1}'))).toEqual({ a: 1 });
    for (const bad of ['', '[1]', 'null', '{']) {
      expect(() => jsonBody(Buffer.from(bad))).toThrow(HookRefused);
    }
  });
});
