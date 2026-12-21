import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import {
  connectorEnv,
  CoreApiError,
  CoreClient,
  createConnectorServer,
  createJsonClient,
  defineTool,
  isNetworkError,
  isTransient,
  isConnectError,
  isTransientHttpError,
  HttpTransportError,
  redact,
  toJson,
  TransientError,
  type JsonValue,
} from './index.js';

describe('connectorEnv', () => {
  it('reads the variables the core sets and parses the config', () => {
    expect(
      connectorEnv({ OA_CORE_SOCKET: '/s', OA_CONNECTOR_NAME: 'email', OA_CONFIG_JSON: '{"a":1}' }),
    ).toEqual({ socket: '/s', name: 'email', config: { a: 1 } });
    expect(connectorEnv({ OA_CORE_SOCKET: '/s', OA_CONNECTOR_NAME: 'email' }).config).toEqual({});
    expect(() => connectorEnv({})).toThrow(/OA_CORE_SOCKET/);
  });

  it('removes the rendered config from the environment so subprocesses do not inherit it', () => {
    const env: NodeJS.ProcessEnv = {
      OA_CORE_SOCKET: '/s',
      OA_CONNECTOR_NAME: 'email',
      OA_CONFIG_JSON: '{"password":"sekrit"}',
    };
    expect(connectorEnv(env).config).toEqual({ password: 'sekrit' });
    expect(env).toEqual({ OA_CORE_SOCKET: '/s', OA_CONNECTOR_NAME: 'email' });
    expect(connectorEnv(env).config).toEqual({});
  });

  it('refuses a config that is not JSON without quoting it', () => {
    const env = { OA_CORE_SOCKET: '/s', OA_CONNECTOR_NAME: 'email' };
    expect(() => connectorEnv({ ...env, OA_CONFIG_JSON: '{"password": sekrit}' })).toThrow(
      /^OA_CONFIG_JSON is not valid JSON$/,
    );
  });
});

describe('createConnectorServer', () => {
  it('serves tools whose JSON results and errors the core can read', async () => {
    const server = createConnectorServer({
      name: 't',
      tools: [
        defineTool({
          name: 'add',
          input: { a: z.number(), b: z.number() },
          handler: ({ a, b }) => ({ sum: a + b }),
        }),
        {
          name: 'boom',
          handler: () => {
            throw new Error('kaboom');
          },
        },
      ],
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(clientSide);

    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name).sort()).toEqual(['add', 'boom']);
    const ok = await client.callTool({ name: 'add', arguments: { a: 2, b: 3 } });
    expect(ok.content).toEqual([{ type: 'text', text: '{"sum":5}' }]);
    const bad = await client.callTool({ name: 'boom', arguments: {} });
    expect(bad.isError).toBe(true);
    expect(bad.content).toEqual([{ type: 'text', text: 'kaboom' }]);
    await client.close();
    await server.close();
  });
});

describe('transient errors', () => {
  it('marks a transient handler error in _meta, and only that one', async () => {
    const server = createConnectorServer({
      name: 't',
      tools: [
        { name: 'busy', handler: () => Promise.reject(new TransientError('try later')) },
        {
          name: 'reset',
          handler: () => {
            throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
          },
        },
        {
          name: 'bad',
          handler: () => {
            throw new Error('bad args');
          },
        },
      ],
      transient: isNetworkError,
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(clientSide);

    const busy = await client.callTool({ name: 'busy', arguments: {} });
    expect(busy).toMatchObject({
      isError: true,
      content: [{ type: 'text', text: 'try later' }],
      _meta: { 'oa/transient': true },
    });
    const reset = await client.callTool({ name: 'reset', arguments: {} });
    expect(reset._meta).toEqual({ 'oa/transient': true });
    const bad = await client.callTool({ name: 'bad', arguments: {} });
    expect(bad.isError).toBe(true);
    expect(bad._meta).toBeUndefined();
    await client.close();
    await server.close();
  });

  it('finds the flag and network codes along the cause chain', () => {
    expect(isTransient(new Error('x', { cause: new TransientError('y') }))).toBe(true);
    expect(isTransient(Object.assign(new Error('x'), { transient: true }))).toBe(true);
    expect(isTransient(new Error('x'))).toBe(false);
    expect(isTransient('x')).toBe(false);
    const fetchFailed = new TypeError('fetch failed', {
      cause: Object.assign(new Error('connect'), { code: 'UND_ERR_CONNECT_TIMEOUT' }),
    });
    expect(isNetworkError(fetchFailed)).toBe(true);
    expect(isNetworkError(Object.assign(new Error('x'), { code: 'ENOTFOUND' }))).toBe(false);
    const loop: Error & { cause?: unknown } = new Error('loop');
    loop.cause = loop;
    expect(isNetworkError(loop)).toBe(false);
  });

  it('retries an HTTP failure that did not take effect, or any failure of a repeatable request', () => {
    const http = (status: number, idempotent: boolean, cause?: unknown): boolean =>
      isTransientHttpError({ status, idempotent, cause });
    const refused = new TypeError('fetch failed', {
      cause: Object.assign(new Error('connect'), { code: 'ECONNREFUSED' }),
    });
    const reset = new TypeError('fetch failed', {
      cause: Object.assign(new Error('socket'), { code: 'UND_ERR_SOCKET' }),
    });
    const timedOut = new DOMException('The operation timed out.', 'TimeoutError');
    const notFound = new TypeError('fetch failed', {
      cause: Object.assign(new Error('getaddrinfo'), { code: 'ENOTFOUND' }),
    });
    expect(isConnectError(refused)).toBe(true);
    expect(isConnectError(reset)).toBe(false);
    for (const idempotent of [true, false]) {
      expect(http(0, idempotent, refused)).toBe(true);
      expect(http(429, idempotent)).toBe(true);
      expect(http(503, idempotent)).toBe(true);
      expect(http(0, idempotent, notFound)).toBe(false);
      expect([400, 401, 403, 404, 409, 422, 501].some((s) => http(s, idempotent))).toBe(false);
    }
    expect([408, 500, 502, 504].every((s) => http(s, true))).toBe(true);
    expect([408, 500, 502, 504].some((s) => http(s, false))).toBe(false);
    expect(http(0, true, reset)).toBe(true);
    expect(http(0, true, timedOut)).toBe(true);
    expect(http(0, false, reset)).toBe(false);
    expect(http(0, false, timedOut)).toBe(false);
  });
});

describe('CoreClient', () => {
  let dir: string;
  let http: Server;
  let socket: string;
  let requests: { method: string; url: string; body: string }[];

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'oa-sdk-'));
    socket = join(dir, 'c.sock');
    requests = [];
    http = createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString()));
      req.on('end', () => {
        requests.push({ method: req.method ?? '', url: req.url ?? '', body });
        const reply = (status: number, json: unknown): void => {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(json));
        };
        if (req.url === '/v1/events') {
          reply(201, { status: 'inserted', event: { id: 'evt_1', correlation_id: 'cor_1' } });
        } else if (req.url === '/v1/state/chat/missing') {
          reply(404, { error: 'no state' });
        } else if (req.method === 'PUT') {
          reply(200, {
            namespace: 'chat',
            key: 'sent',
            value: (JSON.parse(body) as { value: unknown }).value,
            updated_at: 'now',
          });
        } else if (req.url === '/v1/state/chat/sent') {
          reply(200, { namespace: 'chat', key: 'sent', value: ['a'], updated_at: 'now' });
        } else {
          reply(500, { error: 'boom' });
        }
      });
    });
    await new Promise<void>((r) => {
      http.listen(socket, r);
    });
  });

  afterEach(async () => {
    await new Promise<void>((r) => {
      http.close(() => {
        r();
      });
    });
    rmSync(dir, { recursive: true, force: true });
  });

  it('emits events with its own name as source and uses its namespace for state', async () => {
    const core = new CoreClient({ socket, name: 'chat' });
    await expect(
      core.emitEvent({ type: 'chat.reply', payload: { ok: true }, correlation_id: 'cor_1' }),
    ).resolves.toMatchObject({ status: 'inserted' });
    expect(requests[0]).toMatchObject({ method: 'POST', url: '/v1/events' });
    expect(JSON.parse(requests[0]?.body ?? '')).toEqual({
      type: 'chat.reply',
      source: 'chat',
      payload: { ok: true },
      correlation_id: 'cor_1',
    });

    await expect(core.getState('sent')).resolves.toEqual(['a']);
    await expect(core.getState('missing')).resolves.toBeUndefined();
    await core.putState('sent', ['a', 'b']);
    expect(requests[3]).toMatchObject({
      method: 'PUT',
      url: '/v1/state/chat/sent',
      body: '{"value":["a","b"]}',
    });
    await expect(core.getState('x', 'other')).rejects.toThrow(CoreApiError);
    await expect(core.getState('x', 'other')).rejects.toThrow('boom');
  });
});

describe('toJson', () => {
  interface Entry {
    name: string;
    size?: number;
  }

  it('returns a record with optional fields unchanged, typed as JsonValue', () => {
    const entries: Entry[] = [{ name: 'a' }, { name: 'b', size: 2 }];
    const out: JsonValue = toJson({ entries, truncated: false });
    expect(out).toEqual({ entries, truncated: false });
  });

  it('rejects values that JSON cannot represent at compile time', () => {
    const bad = (): void => {
      // @ts-expect-error a Date serializes to a string, not to itself
      toJson({ mtime: new Date() });
      // @ts-expect-error JSON.stringify throws on a bigint
      toJson([1n]);
      // @ts-expect-error a Map serializes to {}
      toJson(new Map<string, string>());
    };
    expect(typeof bad).toBe('function');
  });
});

describe('createJsonClient', () => {
  const SECRET = 's3cr3t-token';
  interface Call {
    url: string;
    init: RequestInit;
  }

  function client(respond: (call: Call) => Promise<Response>, calls: Call[] = []) {
    return createJsonClient({
      secrets: [SECRET, ''],
      placeholder: '<token>',
      headers: { 'user-agent': '247-agent' },
      fetch: (url, init) => {
        const call = { url, init };
        calls.push(call);
        return respond(call);
      },
    });
  }

  it('sends JSON with the query, headers and a timeout, and parses the reply', async () => {
    const calls: Call[] = [];
    const http = client(() => Promise.resolve(Response.json({ a: 1 }, { status: 201 })), calls);
    const res = await http.request({
      method: 'POST',
      url: 'https://api.example/v1/things',
      query: { page: 2, all: true, skip: undefined },
      headers: { authorization: `Bearer ${SECRET}` },
      body: { name: 'x' },
      timeoutMs: 1000,
    });
    expect(res).toMatchObject({ status: 201, ok: true, json: true, body: { a: 1 } });
    expect(res.text).toBe('{"a":1}');
    expect(calls[0]?.url).toBe('https://api.example/v1/things?page=2&all=true');
    expect(calls[0]?.init).toMatchObject({ method: 'POST', body: '{"name":"x"}' });
    expect(Object.fromEntries(new Headers(calls[0]?.init.headers))).toEqual({
      accept: 'application/json',
      'user-agent': '247-agent',
      authorization: `Bearer ${SECRET}`,
      'content-type': 'application/json',
    });
    expect(calls[0]?.init.signal).toBeInstanceOf(AbortSignal);
  });

  it('returns error statuses and bodies that are empty or not JSON without throwing', async () => {
    const http = client(({ url }) =>
      Promise.resolve(
        url.endsWith('/empty')
          ? new Response(null, { status: 204 })
          : new Response('<html>bad gateway</html>', { status: 502 }),
      ),
    );
    const empty = await http.request({ method: 'GET', url: 'https://x/empty', timeoutMs: 1000 });
    expect(empty).toMatchObject({ status: 204, ok: true, json: true, body: null, text: '' });
    const html = await http.request({ method: 'GET', url: 'https://x/html', timeoutMs: 1000 });
    expect(html).toMatchObject({ status: 502, ok: false, json: false, body: undefined });
    expect(html.text).toBe('<html>bad gateway</html>');
  });

  it('throws a transport failure with the secret redacted and the cause kept', async () => {
    const refused = Object.assign(new Error(`connect ECONNREFUSED x/bot${SECRET}`), {
      code: 'ECONNREFUSED',
    });
    const http = client(() => Promise.reject(new TypeError('fetch failed', { cause: refused })));
    const err = await http
      .request({ method: 'GET', url: `https://x/bot${SECRET}/getMe`, timeoutMs: 1000 })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpTransportError);
    expect((err as Error).message).toBe('connect ECONNREFUSED x/bot<token>');
    expect(isTransientHttpError({ status: 0, idempotent: false, cause: err })).toBe(true);
  });

  it('treats a body that breaks off mid-read as a transport failure', async () => {
    const broken = new ReadableStream<Uint8Array>({
      start(c) {
        c.error(new TypeError(`terminated at bot${SECRET}`));
      },
    });
    const http = client(() => Promise.resolve(new Response(broken, { status: 200 })));
    const err = await http
      .request({ method: 'GET', url: 'https://x/', timeoutMs: 1000 })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpTransportError);
    expect((err as Error).message).toBe('terminated at bot<token>');
  });

  it('lets a request header override a client header whatever its case', async () => {
    const calls: Call[] = [];
    const http = client(() => Promise.resolve(Response.json({})), calls);
    await http.request({
      method: 'GET',
      url: 'https://x/',
      headers: { Accept: 'text/plain', 'User-Agent': 'other' },
      timeoutMs: 1000,
    });
    const sent = new Headers(calls[0]?.init.headers);
    expect(sent.get('accept')).toBe('text/plain');
    expect(sent.get('user-agent')).toBe('other');
  });

  it('redacts every secret, and ignores empty ones', () => {
    expect(redact('a s1 b s2 s1', ['s1', 's2', ''], '<c>')).toBe('a <c> b <c> <c>');
    expect(redact('abc', [''])).toBe('abc');
    expect(redact('x s1', ['s1'])).toBe('x <redacted>');
    expect(client(() => Promise.reject(new Error())).redact(`t=${SECRET}`)).toBe('t=<token>');
  });
});
