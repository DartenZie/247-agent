import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import {
  createServer as createHttpServer,
  request,
  type IncomingHttpHeaders,
  type Server,
} from 'node:http';
import {
  createServer as createNetServer,
  type AddressInfo,
  type LookupFunction,
  type Socket,
} from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { execa, execaSync } from 'execa';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buildSandboxArgv, Sandbox, sandboxHost } from '../actions/sandbox.js';
import { createLogger } from '../log.js';
import {
  addressClass,
  guardLookup,
  isNonPublicAddress,
  openNetProxy,
  type NetProxy,
  type NetProxyOptions,
  type NetProxyResult,
} from './net-proxy.js';

/**
 * Test names and their records. Nothing here touches the network: a name the proxy may
 * connect to resolves to this machine's loopback, and the others are refused before any
 * connection is made.
 */
const HOSTS: Record<string, string[]> = {
  'api.test': ['127.0.0.1'],
  'www.wild.test': ['127.0.0.1'],
  'loop.test': ['127.0.0.1'],
  'ten.test': ['10.1.2.3'],
  'meta.test': ['169.254.169.254'],
  'six.test': ['::1'],
  'mapped.test': ['::ffff:10.0.0.1'],
  'mixed.test': ['169.254.169.254', '127.0.0.1'],
  'private-pair.test': ['10.0.0.1', '127.0.0.1'],
  'dual.test': ['127.0.0.1', '::1'],
};

let lookups: string[];

const family = (address: string): number => (address.includes(':') ? 6 : 4);

const lookup: LookupFunction = (hostname, options, callback) => {
  lookups.push(hostname);
  const addresses = HOSTS[hostname];
  if (addresses === undefined) {
    const err: NodeJS.ErrnoException = new Error(`getaddrinfo ENOTFOUND ${hostname}`);
    err.code = 'ENOTFOUND';
    callback(err, '');
  } else if (options.all === true) {
    callback(
      null,
      addresses.map((address) => ({ address, family: family(address) })),
    );
  } else {
    const first = addresses[0] ?? '';
    callback(null, first, family(first));
  }
};

interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

let dir: string;
let socket: string;
let proxy: NetProxy | undefined;
let origin: Server;
let port: number;
let lines: Record<string, unknown>[];
let results: NetProxyResult[];

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'oa-net-'));
  socket = join(dir, 'proxy.sock');
  lines = [];
  results = [];
  lookups = [];
  // The origin echoes what reached it, so a test sees what the proxy forwarded.
  origin = createHttpServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      res.writeHead(req.url === '/missing' ? 404 : 200, {
        'content-type': 'application/json',
        'x-origin': 'yes',
        'set-cookie': ['a=1', 'b=2'],
      });
      res.end(JSON.stringify({ method: req.method, url: req.url, headers: req.headers, body }));
    });
  });
  await new Promise<void>((r) => origin.listen(0, '127.0.0.1', r));
  port = (origin.address() as AddressInfo).port;
});

afterEach(async () => {
  await proxy?.close();
  proxy = undefined;
  origin.closeAllConnections();
  await new Promise((r) => origin.close(r));
  rmSync(dir, { recursive: true, force: true });
});

async function open(allow: string[], over: Partial<NetProxyOptions> = {}): Promise<NetProxy> {
  proxy = await openNetProxy({
    allow,
    socket,
    lookup,
    connectTimeoutMs: 2000,
    ...over,
    onRequest: (r) => results.push(r),
    log: createLogger({
      level: 'debug',
      sink: (l) => lines.push(JSON.parse(l) as Record<string, unknown>),
    }),
  });
  return proxy;
}

/** A plain request to the proxy, as a client configured with `HTTP_PROXY` sends it. */
function send(
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<Reply> {
  return new Promise((done, fail) => {
    const req = request({ socketPath: socket, method, path, headers }, (res) => {
      let text = '';
      res.on('data', (c: Buffer) => (text += c.toString()));
      res.on('end', () => {
        done({ status: res.statusCode ?? 0, headers: res.headers, body: text });
      });
    });
    req.on('error', fail);
    req.end(body);
  });
}

/** `CONNECT authority`: the status and, when the tunnel opened, its socket. */
function tunnel(authority: string): Promise<{ status: number; sock: Socket; body: string }> {
  return new Promise((done, fail) => {
    const req = request({ socketPath: socket, method: 'CONNECT', path: authority });
    req.on('connect', (res, sock, head) => {
      if (res.statusCode === 200) {
        done({ status: 200, sock, body: '' });
        return;
      }
      let body = head.toString();
      sock.on('data', (c: Buffer) => (body += c.toString()));
      sock.on('end', () => {
        done({ status: res.statusCode ?? 0, sock, body });
      });
      sock.on('error', fail);
    });
    req.on('error', fail);
    req.end();
  });
}

/** One HTTP exchange over an open tunnel, the way TLS would run inside it. */
function over(sock: Socket, path: string): Promise<string> {
  return new Promise((done, fail) => {
    let text = '';
    sock.on('data', (c: Buffer) => (text += c.toString()));
    sock.on('end', () => {
      done(text);
    });
    sock.on('error', fail);
    sock.write(`GET ${path} HTTP/1.1\r\nHost: api.test\r\nConnection: close\r\n\r\n`);
  });
}

const logged = (msg: string): Record<string, unknown>[] => lines.filter((l) => l.msg === msg);

describe('openNetProxy', () => {
  it('listens on a socket only its owner can use and removes it on close', async () => {
    const p = await open(['api.test']);
    expect(statSync(socket).mode & 0o777).toBe(0o600);
    expect(logged('sandbox.net_proxy')).toEqual([
      expect.objectContaining({ socket, allow: 'api.test' }),
    ]);
    await p.close();
    await p.close();
    expect(existsSync(socket)).toBe(false);
  });

  it('refuses a socket path the platform cannot bind', async () => {
    await expect(
      openNetProxy({
        allow: [],
        socket: join(dir, 'x'.repeat(120)),
        log: createLogger({ sink: () => undefined }),
      }),
    ).rejects.toThrow(/longer than/);
  });

  it('tunnels CONNECT to an allowed host and port, bytes untouched both ways', async () => {
    // The test origin is on loopback, so its name is listed under allow_private.
    await open([], { allowPrivate: [`api.test:${String(port)}`] });
    const t = await tunnel(`api.test:${String(port)}`);
    expect(t.status).toBe(200);
    const text = await over(t.sock, '/v1/messages?x=1');
    expect(text).toMatch(/^HTTP\/1\.1 200 OK/);
    expect(text).toContain('"url":"/v1/messages?x=1"');
    expect(results).toEqual(['allowed']);
    expect(logged('sandbox.net_connect')).toEqual([
      expect.objectContaining({ level: 'debug', host: 'api.test', port }),
    ]);
  });

  it('refuses CONNECT to a host or a port that is not listed, and says so once at warn', async () => {
    await open([`api.test:${String(port)}`]);
    const other = await tunnel(`evil.test:${String(port)}`);
    expect(other.status).toBe(403);
    expect(other.body).toBe(
      `247-agent: evil.test:${String(port)} is not in this sandbox's network allowlist\n`,
    );
    expect((await tunnel('api.test:443')).status).toBe(403);
    expect((await tunnel(`127.0.0.1:${String(port)}`)).status).toBe(403);
    expect((await tunnel(`evil.test:${String(port)}`)).status).toBe(403);
    expect(results).toEqual(['denied', 'denied', 'denied', 'denied']);
    const denied = logged('sandbox.net_denied');
    expect(denied.map((l) => [l.level, l.host, l.port])).toEqual([
      ['warn', 'evil.test', port],
      ['warn', 'api.test', 443],
      ['warn', '127.0.0.1', port],
      ['debug', 'evil.test', port],
    ]);
    expect(denied[0]).toMatchObject({ reason: 'not in the allowlist' });
  });

  it('keeps a wildcard away from a name that resolves to a non-public address', async () => {
    await open([`*.wild.test:${String(port)}`]);
    const t = await tunnel(`www.wild.test:${String(port)}`);
    expect(t.status).toBe(403);
    expect(t.body).toContain('www.wild.test resolves to 127.0.0.1');
    const plain = await send('GET', `http://www.wild.test:${String(port)}/x`);
    expect(plain.status).toBe(403);
    expect(results).toEqual(['denied', 'denied']);
    expect(logged('sandbox.net_denied')[0]).toMatchObject({
      level: 'warn',
      host: 'www.wild.test',
      reason: expect.stringContaining('network.allow_private') as string,
    });
  });

  it('keeps an exact name under allow away from loopback, private and link-local addresses', async () => {
    const p = String(port);
    await open(['loop.test:*', 'ten.test:*', 'meta.test:*', 'six.test:*', 'mapped.test:*']);
    const refused: [string, string, boolean][] = [
      ['loop.test', '127.0.0.1', true],
      ['ten.test', '10.1.2.3', true],
      ['six.test', '::1', true],
      // No list reaches these through a name, so the answer does not point at one.
      ['meta.test', '169.254.169.254', false],
      ['mapped.test', '::ffff:10.0.0.1', false],
    ];
    for (const [host, address, hint] of refused) {
      const t = await tunnel(`${host}:${p}`);
      expect(t.status, host).toBe(403);
      expect(t.body, host).toContain(`${host} resolves to ${address}`);
      expect(t.body.includes('network.allow_private'), host).toBe(hint);
    }
    const plain = await send('GET', `http://ten.test:${p}/x`);
    expect(plain.status).toBe(403);
    expect(plain.body).toBe(
      '247-agent: ten.test resolves to 10.1.2.3, a loopback or private address, which a name under network.allow does not reach: list the name under network.allow_private\n',
    );
    expect(results).toEqual(['denied', 'denied', 'denied', 'denied', 'denied', 'denied']);
    expect(logged('sandbox.net_denied')[0]).toMatchObject({
      level: 'warn',
      host: 'loop.test',
      port,
      reason:
        'loop.test resolves to 127.0.0.1, a loopback or private address, which a name under network.allow does not reach: list the name under network.allow_private',
    });
    expect(logged('sandbox.net_denied')[3]).toMatchObject({
      reason:
        'meta.test resolves to 169.254.169.254, a link-local address, which no name in the allowlist reaches',
    });
  });

  it('lets a name under allow_private reach loopback and private addresses, never link-local', async () => {
    const p = String(port);
    await open([], {
      allowPrivate: ['loop.test:*', 'six.test:*', 'meta.test:*', 'mapped.test:*', 'mixed.test:*'],
    });
    expect((await tunnel(`loop.test:${p}`)).status).toBe(200);
    expect((await send('GET', `http://loop.test:${p}/x`)).status).toBe(200);
    // Admitted: nothing listens on ::1 at that port, so it fails, but it is not refused.
    expect((await tunnel(`six.test:${p}`)).status).toBe(502);
    const meta = await tunnel(`meta.test:${p}`);
    expect(meta.status).toBe(403);
    expect(meta.body).toContain('meta.test resolves to 169.254.169.254, a link-local address');
    const mapped = await tunnel(`mapped.test:${p}`);
    expect(mapped.status).toBe(403);
    expect(mapped.body).toContain('mapped.test resolves to ::ffff:10.0.0.1, a non-public address');
    // Of a mixed record set, only the addresses the entry may reach are connected to.
    expect((await tunnel(`mixed.test:${p}`)).status).toBe(200);
    expect(results).toEqual(['allowed', 'allowed', 'failed', 'denied', 'denied', 'allowed']);
  });

  it('lets a wildcard under allow_private reach private addresses, and admits the name by itself', async () => {
    const p = String(port);
    await open([`www.wild.test:${p}`], { allowPrivate: ['*.wild.test:*'] });
    // The exact entry under allow lets the name through; the wildcard under allow_private
    // covers it too, and that is what lets it resolve to loopback.
    expect((await tunnel(`www.wild.test:${p}`)).status).toBe(200);
    expect((await tunnel(`other.wild.test:${p}`)).status).toBe(502);
    expect((await tunnel(`127.0.0.1:${p}`)).status).toBe(403);
    expect(logged('sandbox.net_proxy')).toEqual([
      expect.objectContaining({ allow: `www.wild.test:${p}`, allow_private: '*.wild.test:*' }),
    ]);
  });

  it('refuses a name whose records are all out of reach, naming the private one first', async () => {
    await open([`private-pair.test:${String(port)}`, `mixed.test:${String(port)}`]);
    const pair = await tunnel(`private-pair.test:${String(port)}`);
    expect(pair.status).toBe(403);
    expect(pair.body).toContain('private-pair.test resolves to 10.0.0.1');
    const mixed = await tunnel(`mixed.test:${String(port)}`);
    expect(mixed.status).toBe(403);
    // The link-local record comes first, but the fix is for the loopback one.
    expect(mixed.body).toContain('mixed.test resolves to 127.0.0.1');
    expect(mixed.body).toContain('network.allow_private');
  });

  it('resolves a name once and connects to the address it checked', async () => {
    await open([], { allowPrivate: [`loop.test:${String(port)}`] });
    expect((await tunnel(`loop.test:${String(port)}`)).status).toBe(200);
    expect(lookups).toEqual(['loop.test']);
  });

  it('lets an address entry under allow reach this machine, as it always has', async () => {
    await open([`127.0.0.1:${String(port)}`], { allowPrivate: ['*.wild.test:*'] });
    expect((await tunnel(`127.0.0.1:${String(port)}`)).status).toBe(200);
    expect(lookups).toEqual([]);
  });

  it('answers 502 when an allowed host cannot be reached or resolved', async () => {
    await open(['gone.test'], { allowPrivate: ['api.test:1'] });
    const refused = await tunnel('api.test:1');
    expect(refused.status).toBe(502);
    expect(refused.body).toContain('cannot reach api.test:1');
    const unknown = await tunnel('gone.test:443');
    expect(unknown.status).toBe(502);
    expect(unknown.body).toContain('ENOTFOUND');
    expect(results).toEqual(['failed', 'failed']);
    expect(logged('sandbox.net_failed')).toHaveLength(2);
  });

  it('names every failed attempt when a name with several addresses cannot be reached', async () => {
    // Node tries each address and, when all fail, throws an AggregateError with no message.
    await open([], { allowPrivate: ['dual.test:1'] });
    const res = await tunnel('dual.test:1');
    expect(res.status).toBe(502);
    // ::1 refuses too, or is not configured where IPv6 is off.
    const reason = /^connect ECONNREFUSED 127\.0\.0\.1:1; connect E[A-Z]+ ::1:1$/;
    expect(res.body.trimEnd().replace('247-agent: cannot reach dual.test:1: ', '')).toMatch(reason);
    const failed = logged('sandbox.net_failed');
    expect(failed).toMatchObject([{ host: 'dual.test', port: 1 }]);
    expect(failed[0]?.reason).toMatch(reason);
  });

  it('forwards a plain http request in origin form, without the hop-by-hop headers', async () => {
    await open([], { allowPrivate: [`api.test:${String(port)}`] });
    const res = await send(
      'POST',
      `http://api.test:${String(port)}/submit?a=1`,
      {
        host: 'fronted.test',
        'content-type': 'text/plain',
        'proxy-authorization': 'Basic c2VjcmV0',
        'proxy-connection': 'keep-alive',
        connection: 'x-drop-me',
        'x-drop-me': '1',
        'x-keep': 'yes',
      },
      'payload',
    );
    expect(res.status).toBe(200);
    expect(res.headers).toMatchObject({ 'x-origin': 'yes', 'set-cookie': ['a=1', 'b=2'] });
    const seen = JSON.parse(res.body) as {
      method: string;
      url: string;
      headers: Record<string, string>;
      body: string;
    };
    expect(seen).toMatchObject({ method: 'POST', url: '/submit?a=1', body: 'payload' });
    // Host is the URL's, whatever the client put in the header.
    expect(seen.headers).toMatchObject({
      host: `api.test:${String(port)}`,
      'content-type': 'text/plain',
      'x-keep': 'yes',
    });
    expect(Object.keys(seen.headers)).not.toEqual(
      expect.arrayContaining(['proxy-authorization', 'proxy-connection', 'x-drop-me']),
    );
    expect((await send('GET', `http://api.test:${String(port)}/missing`)).status).toBe(404);
    expect(results).toEqual(['allowed', 'allowed']);
    expect(logged('sandbox.net_request')[0]).toMatchObject({ method: 'POST', status: 200 });
  });

  it('refuses plain http to anything else, and requests that are not for a proxy', async () => {
    await open([`api.test:${String(port)}`]);
    const denied = await send('GET', `http://evil.test:${String(port)}/`);
    expect(denied.status).toBe(403);
    expect(denied.body).toContain('evil.test');
    // The default port of plain http is 80, which the entry does not cover.
    expect((await send('GET', 'http://api.test/')).status).toBe(403);
    expect((await send('GET', '/v1/state')).status).toBe(400);
    expect((await send('GET', 'https://api.test/')).status).toBe(400);
    expect(results).toEqual(['denied', 'denied']);
  });

  it('refuses what it cannot read as a target instead of throwing', async () => {
    await open(['api.test', '[fe80::1]:443']);
    // `isIPv6` takes a zone id, the URL parser does not: no entry names it, so it is refused.
    const zone = await tunnel('[fe80::1%eth0]:443');
    expect(zone.status).toBe(403);
    expect((await tunnel('api.test')).status).toBe(400);
    expect(results).toEqual(['denied']);
  });

  it('answers 502 for a status line it cannot relay', async () => {
    const odd = createNetServer((sock) => {
      sock.once('data', () => sock.end('HTTP/1.1 099 Odd\r\nContent-Length: 0\r\n\r\n'));
    });
    await new Promise<void>((r) => odd.listen(0, '127.0.0.1', r));
    try {
      const oddPort = String((odd.address() as AddressInfo).port);
      await open([`127.0.0.1:${oddPort}`]);
      const res = await send('GET', `http://127.0.0.1:${oddPort}/x`);
      expect(res.status).toBe(502);
      expect(res.body).toContain(`cannot reach 127.0.0.1:${oddPort}`);
      expect(results).toEqual(['failed']);
    } finally {
      await new Promise((r) => odd.close(r));
    }
  });

  it('does not count a client that leaves before the answer as a failed upstream', async () => {
    const silent = createHttpServer(() => undefined);
    await new Promise<void>((r) => silent.listen(0, '127.0.0.1', r));
    try {
      const silentPort = String((silent.address() as AddressInfo).port);
      await open([`127.0.0.1:${silentPort}`]);
      await new Promise<void>((done) => {
        const req = request({
          socketPath: socket,
          path: `http://127.0.0.1:${silentPort}/slow`,
        });
        req.on('error', () => undefined);
        req.on('close', done);
        req.end();
        setTimeout(() => req.destroy(), 100);
      });
      await new Promise((r) => setTimeout(r, 100));
      expect(results).toEqual([]);
      expect(logged('sandbox.net_failed')).toEqual([]);
    } finally {
      silent.closeAllConnections();
      await new Promise((r) => silent.close(r));
    }
  });

  it('says once that it stops warning about new targets, after 256 of them', async () => {
    await open(['api.test']);
    for (let i = 0; i < 257; i++) {
      expect((await tunnel(`h${String(i)}.test:443`)).status).toBe(403);
    }
    const denied = logged('sandbox.net_denied');
    expect(denied.filter((l) => l.level === 'warn')).toHaveLength(256);
    expect(denied[256]).toMatchObject({ level: 'debug', host: 'h256.test' });
    expect(logged('sandbox.net_log_limit')).toEqual([
      expect.objectContaining({ level: 'warn', targets: 256 }),
    ]);
    // Counted all the same, which is where the rest still shows.
    expect(results).toHaveLength(257);
  });

  it('closes a connection past its limit unanswered, and takes one again when there is room', async () => {
    const target = `api.test:${String(port)}`;
    await open([], { allowPrivate: [target], maxConnections: 2 });
    const held = [await tunnel(target), await tunnel(target)];
    await expect(tunnel(target)).rejects.toThrow();
    await expect(send('GET', `http://${target}/x`)).rejects.toThrow();
    expect(results).toEqual(['allowed', 'allowed', 'dropped', 'dropped']);
    expect(logged('sandbox.net_dropped').map((l) => [l.level, l.limit])).toEqual([
      ['warn', 2],
      ['debug', 2],
    ]);
    held[0]?.sock.destroy();
    const retried = async (): Promise<number> => {
      for (;;) {
        try {
          return (await tunnel(target)).status;
        } catch {
          await new Promise((r) => setTimeout(r, 10));
        }
      }
    };
    expect(await retried()).toBe(200);
  });

  it('drops open tunnels when it closes', async () => {
    const p = await open([], { allowPrivate: [`api.test:${String(port)}`] });
    const t = await tunnel(`api.test:${String(port)}`);
    const gone = new Promise((r) => t.sock.on('close', r));
    await p.close();
    await gone;
    expect(t.sock.destroyed).toBe(true);
  });
});

/** bwrap that can make a network namespace here (not in a container without user namespaces). */
const hasBwrap =
  execaSync('bwrap', ['--unshare-net', '--ro-bind', '/', '/', 'true'], { reject: false })
    .exitCode === 0;
// CI and scripts/linux-test.sh set this, so a broken bwrap fails instead of skipping silently.
if (!hasBwrap && process.env.OA_REQUIRE_BWRAP === '1') {
  throw new Error('OA_REQUIRE_BWRAP=1 but bwrap cannot make a network namespace here');
}

describe('behind real bubblewrap', () => {
  it.skipIf(!hasBwrap)(
    'a sandbox with no network of its own reaches an allowed host through the proxy, nothing else',
    async () => {
      await open([], { allowPrivate: [`api.test:${String(port)}`] });
      const work = join(dir, 'work');
      mkdirSync(work);
      const script = `
        const http = require('node:http');
        const net = require('node:net');
        const proxy = new URL(process.env.HTTP_PROXY);
        const get = (url) => new Promise((done) => {
          http.request(
            { host: proxy.hostname, port: proxy.port, path: url, headers: { host: new URL(url).host } },
            (res) => {
              let body = '';
              res.on('data', (c) => (body += c)).on('end', () => done({ status: res.statusCode, body }));
            },
          ).on('error', (e) => done({ error: e.code })).end();
        });
        const direct = new Promise((done) => {
          const s = net.connect(${String(port)}, '127.0.0.1');
          s.on('connect', () => done('connected')).on('error', (e) => done(e.code));
        });
        (async () => {
          const allowed = await get('http://api.test:${String(port)}/x');
          const denied = await get('http://evil.test:${String(port)}/');
          console.log(JSON.stringify({ direct: await direct, allowed: allowed.status, denied: denied.status }));
          process.exit(0);
        })();`;
      const [file = '', ...args] = buildSandboxArgv({
        sandbox: Sandbox.parse('bwrap'),
        cmd: [process.execPath, '-e', script],
        writable: work,
        env: {},
        host: sandboxHost({ protected: [], env: {} }),
        net: { proxySocket: socket },
      });
      const { stdout } = await execa(file, args);
      // The origin listens on the host's loopback: out of reach directly, in reach by name.
      expect(JSON.parse(stdout)).toEqual({ direct: 'ECONNREFUSED', allowed: 200, denied: 403 });
      expect(results).toEqual(['allowed', 'denied']);
    },
  );
});

describe('isNonPublicAddress', () => {
  it('knows loopback, private, link-local and reserved ranges in both families', () => {
    for (const a of [
      '127.0.0.1',
      '10.1.2.3',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '224.0.0.1',
      '255.255.255.255',
      '::1',
      '::',
      'fe80::1',
      'fd00::1',
      'ff02::1',
      '::ffff:127.0.0.1',
      '::ffff:10.0.0.1',
      'fec0::1',
      // NAT64: an IPv4 address behind the well-known prefix is judged as that address.
      '64:ff9b::10.0.0.5',
      '64:ff9b::a9fe:a9fe',
      '64:ff9b::7f00:1',
      '64:ff9b::',
      '64:ff9b:1::1',
      // 6to4 and Teredo: tunnels to an IPv4 host, whatever address they embed.
      '2002:a00:5::1',
      '2002:808:808::1',
      '2001:0:4136:e378:8000:63bf:3fff:fdd2',
    ]) {
      expect(isNonPublicAddress(a), a).toBe(true);
    }
    for (const a of [
      '8.8.8.8',
      '172.32.0.1',
      '160.79.104.10',
      '2606:4700:4700::1111',
      '2001:4860:4860::8888',
      '::ffff:8.8.8.8',
      '64:ff9b::808:808',
    ]) {
      expect(isNonPublicAddress(a), a).toBe(false);
    }
  });
});

describe('addressClass', () => {
  it('admits exactly loopback, RFC 1918, CGNAT and unique-local addresses as private', () => {
    for (const a of [
      '127.0.0.1',
      '127.255.0.9',
      '10.1.2.3',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.1',
      '100.64.0.1',
      '100.127.255.255',
      '::1',
      'fc00::1',
      'fd12:3456::1',
    ]) {
      expect(addressClass(a), a).toBe('private');
    }
  });

  it('keeps link-local apart, and refuses every other non-public class', () => {
    for (const a of [
      '169.254.169.254',
      '169.254.0.1',
      'fe80::1',
      'fe80::a9fe:a9fe',
      '::ffff:169.254.169.254',
    ]) {
      expect(addressClass(a), a).toBe('link-local');
    }
    for (const a of [
      '0.0.0.0',
      '224.0.0.1',
      '255.255.255.255',
      '192.0.0.8',
      '198.18.0.1',
      '::',
      'ff02::1',
      'fec0::1',
      // IPv4-mapped and NAT64 forms of a private address are not the address itself.
      '::ffff:127.0.0.1',
      '::ffff:10.0.0.1',
      '64:ff9b::10.0.0.5',
      '64:ff9b::7f00:1',
      '2002:a00:5::1',
      '2001:0:4136:e378:8000:63bf:3fff:fdd2',
    ]) {
      expect(addressClass(a), a).toBe('refused');
    }
    for (const a of ['8.8.8.8', '172.32.0.1', '2606:4700:4700::1111', '::ffff:8.8.8.8']) {
      expect(addressClass(a), a).toBe('public');
    }
  });
});

describe('guardLookup', () => {
  const resolve =
    (addresses: string[]): LookupFunction =>
    (_host, options, callback) => {
      const all = addresses.map((address) => ({ address, family: family(address) }));
      if (options.all === true) {
        callback(null, all);
      } else {
        callback(null, all[0]?.address ?? '', all[0]?.family);
      }
    };
  const run = (
    addresses: string[],
    all: boolean,
    admitPrivate = false,
  ): Promise<{ err: Error | null; address: unknown }> =>
    new Promise((done) => {
      guardLookup(resolve(addresses), admitPrivate)('x.test', { all }, (err, address) => {
        done({ err, address });
      });
    });

  it('passes public addresses and drops the others from a list', async () => {
    expect(await run(['8.8.8.8'], false)).toEqual({ err: null, address: '8.8.8.8' });
    expect(await run(['10.0.0.1', '8.8.8.8', '::1'], true)).toEqual({
      err: null,
      address: [{ address: '8.8.8.8', family: 4 }],
    });
  });

  it('fails the lookup when nothing public is left, and says where a private name goes', async () => {
    const one = (await run(['127.0.0.1'], false)).err?.message;
    expect(one).toBe(
      'x.test resolves to 127.0.0.1, a loopback or private address, which a name under network.allow does not reach: list the name under network.allow_private',
    );
    expect((await run(['169.254.169.254', '10.0.0.1', '::1'], true)).err?.message).toContain(
      'x.test resolves to 10.0.0.1, a loopback or private address',
    );
    expect((await run(['169.254.169.254'], true)).err?.message).toBe(
      'x.test resolves to 169.254.169.254, a link-local address, which no name in the allowlist reaches',
    );
  });

  it('with private admitted, keeps loopback and private addresses and still drops link-local', async () => {
    expect(
      await run(
        ['169.254.169.254', '10.0.0.1', '8.8.8.8', '::ffff:10.0.0.1', 'fd00::1', '::1', 'fe80::1'],
        true,
        true,
      ),
    ).toEqual({
      err: null,
      address: [
        { address: '10.0.0.1', family: 4 },
        { address: '8.8.8.8', family: 4 },
        { address: 'fd00::1', family: 6 },
        { address: '::1', family: 6 },
      ],
    });
    expect(await run(['10.0.0.1'], false, true)).toEqual({ err: null, address: '10.0.0.1' });
    expect((await run(['169.254.169.254', 'fe80::1'], true, true)).err?.message).toBe(
      'x.test resolves to 169.254.169.254, a link-local address, which no name in the allowlist reaches',
    );
    expect((await run(['::ffff:127.0.0.1'], false, true)).err?.message).toBe(
      'x.test resolves to ::ffff:127.0.0.1, a non-public address, which no name in the allowlist reaches',
    );
  });
});
