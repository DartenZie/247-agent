import { createServer, type Server } from 'node:http';

import type { ConnectorRuntime } from '@247-agent/connector-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { FakeCore } from '../shared/testing.js';
import { line } from './index.js';
import { MIRO, request, SECRET, textEvent, TOKEN } from './test-helpers.js';

const servers: Server[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    s.close();
  }
});

/** A Messaging API that knows one token. */
async function fakeApi(): Promise<string> {
  const server = createServer((req, res) => {
    const known = req.headers.authorization === `Bearer ${TOKEN}`;
    res.writeHead(known ? 200 : 401, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify(
        known
          ? { userId: 'U', basicId: '@247', displayName: 'Ops' }
          : { message: 'Authentication failed' },
      ),
    );
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const at = server.address();
  return `http://127.0.0.1:${String(at !== null && typeof at === 'object' ? at.port : 0)}`;
}

function runtime(): { rt: ConnectorRuntime; core: FakeCore; lines: string[] } {
  const core = new FakeCore();
  const lines: string[] = [];
  const rt = { core, log: (l: string) => lines.push(l) } as unknown as ConnectorRuntime;
  return { rt, core, lines };
}

describe('start', () => {
  it('checks the token, listens and relays a signed webhook', async () => {
    // `closeOnExit` would keep its handlers on the test process.
    vi.spyOn(process, 'once').mockReturnValue(process);
    const { rt, core, lines } = runtime();
    await line.start(
      {
        backend: 'line',
        channel_access_token: TOKEN,
        channel_secret: SECRET,
        chat_id: MIRO,
        listen: { port: 0 },
        api_base: await fakeApi(),
      },
      rt,
    );
    const url = /listening on (\S+),/.exec(lines[0] ?? '')?.[1] ?? '';
    const req = request([textEvent('hello')]);
    const post = (signature: string) =>
      fetch(`http://${url}`, {
        method: 'POST',
        headers: { 'X-Line-Signature': signature },
        body: new Uint8Array(req.raw),
      });
    expect((await post('wrong')).status).toBe(401);
    expect((await post(String(req.headers['x-line-signature']))).status).toBe(200);
    expect(core.ofType('chat.message')).toHaveLength(1);
    expect(lines.join('\n')).not.toMatch(new RegExp(`${TOKEN}|${SECRET}`));
  });

  it('fails on a bad token without naming it', async () => {
    const start = line.start(
      {
        backend: 'line',
        channel_access_token: 'stale-token',
        channel_secret: SECRET,
        chat_id: MIRO,
        listen: { port: 0 },
        api_base: await fakeApi(),
      },
      runtime().rt,
    );
    await expect(start).rejects.toThrow('get bot info: Authentication failed (401)');
  });
});
