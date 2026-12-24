/**
 * The HTTP listener of a backend whose service pushes: bounded bodies and connections, one
 * path, the raw bytes for the signature check. Handlers answer only after the core took
 * the events, so a service that repeats a failed delivery loses nothing.
 */
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
} from 'node:http';

import { CoreApiError } from '@247-agent/connector-sdk';

import { errorText } from './state.js';

/** Bytes of a request body at most: Meta's webhooks have up to 3 MB. */
const MAX_BODY = 3 * 1024 * 1024;
const MAX_CONNECTIONS = 100;
const SHUTDOWN_GRACE_MS = 4000;
/** How long a new connection may wait before its first request. */
const SILENT_MS = 10_000;

export interface HookRequest {
  method: string;
  query: URLSearchParams;
  headers: IncomingHttpHeaders;
  /** The body's bytes, as signed. */
  raw: Buffer;
}

export interface HookResponse {
  status: number;
  /** An object is sent as JSON, a string as plain text; nothing when unset. */
  body?: Record<string, unknown> | string;
}

export interface HookOptions {
  listen: { host: string; port: number };
  /** The one path served; any other is a 404. `/healthz` answers 200. */
  path: string;
  handler: (req: HookRequest) => Promise<HookResponse>;
  log: (line: string) => void;
}

/** An answer a handler ends with by throwing; the message goes to the log, not to the sender. */
export class HookRefused extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'HookRefused';
  }
}

/** A header's first value. */
export function header(headers: IncomingHttpHeaders, name: string): string | undefined {
  const v = headers[name.toLowerCase()];
  return Array.isArray(v) ? v[0] : v;
}

/** The body as a JSON object; a 400 for anything else. */
export function jsonBody(raw: Buffer): Record<string, unknown> {
  let body: unknown;
  try {
    body = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new HookRefused(400, 'the body is not JSON');
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new HookRefused(400, 'the body is not a JSON object');
  }
  return body as Record<string, unknown>;
}

async function answer(req: IncomingMessage, opts: HookOptions): Promise<HookResponse> {
  const url = new URL(req.url ?? '/', 'http://hook.invalid');
  const method = (req.method ?? 'GET').toUpperCase();
  if (url.pathname === '/healthz' && method === 'GET') {
    return { status: 200, body: { ok: true } };
  }
  if (url.pathname !== opts.path) {
    return { status: 404 };
  }
  if (method !== 'GET' && method !== 'POST') {
    return { status: 405 };
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY) {
      return { status: 413 };
    }
    chunks.push(chunk);
  }
  try {
    return await opts.handler({
      method,
      query: url.searchParams,
      headers: req.headers,
      raw: Buffer.concat(chunks),
    });
  } catch (err) {
    opts.log(`chat: ${method} ${opts.path} failed: ${errorText(err)}`);
    if (err instanceof HookRefused) {
      return { status: err.status };
    }
    // An event the core refuses would be refused again: no repeat. Anything else may pass.
    const refused = err instanceof CoreApiError && err.status >= 400 && err.status < 500;
    return { status: refused ? 200 : 503 };
  }
}

/** Starts listening; rejects when the port is taken. */
export async function listen(opts: HookOptions): Promise<{ server: Server; port: number }> {
  const server = createServer((req, res) => {
    void answer(req, opts)
      .catch((err: unknown): HookResponse => {
        // The sender went away mid-body.
        opts.log(`chat: a request to ${opts.path} broke off: ${errorText(err)}`);
        return { status: 400 };
      })
      .then(({ status, body }) => {
        if (status === 413) {
          res.setHeader('connection', 'close');
        }
        if (typeof body === 'object') {
          res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
        } else {
          res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' }).end(body ?? '');
        }
      });
  });
  server.maxConnections = MAX_CONNECTIONS;
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  server.on('connection', (socket) => {
    // `headersTimeout` runs only once bytes arrive: a silent socket would hold its slot.
    const timer = setTimeout(() => {
      if (socket.bytesRead === 0) {
        socket.destroy();
      }
    }, SILENT_MS);
    timer.unref();
    socket.once('close', () => {
      clearTimeout(timer);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.listen.port, opts.listen.host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const at = server.address();
  return { server, port: at !== null && typeof at === 'object' ? at.port : opts.listen.port };
}

/** On SIGTERM and SIGINT: takes no new request, lets those in flight end, then exits. */
export function closeOnExit(server: Server): void {
  const stop = (): void => {
    server.close(() => process.exit(0));
    server.closeIdleConnections();
    setTimeout(() => process.exit(0), SHUTDOWN_GRACE_MS).unref();
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}
