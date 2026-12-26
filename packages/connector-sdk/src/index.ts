/**
 * Helpers for TypeScript connectors (docs/internal/connectors.md). A connector is a process the core
 * spawns with `OA_CORE_SOCKET`, `OA_CONNECTOR_NAME` and `OA_CONFIG_JSON`; it emits events
 * to the core over the socket and, when it has ops, serves them as an MCP server on stdio.
 *
 * This module has no local imports on purpose: Node can run a connector that imports it
 * straight from source (`node connector.ts`), which the core's tests rely on.
 */
import { request as httpRequest } from 'node:http';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { z } from 'zod';

export type JsonValue =
  null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

/**
 * `T` when every part of it is JSON: primitives, arrays and plain objects whose fields
 * are JSON or absent. Anything else maps to `never`, which `toJson`'s argument rejects.
 * Kept in step with `packages/core/src/json.ts`.
 */
export type JsonCompatible<T> = unknown extends T
  ? never
  : [JsonValue] extends [T] // a field typed `JsonValue` itself; stops the recursion
    ? [T] extends [JsonValue]
      ? T
      : never // wider than JSON, such as `JsonValue | Date`
    : CompatibleParts<T>;

/** Distributes over a union, so each member is checked on its own. */
type CompatibleParts<T> = T extends null | boolean | number | string
  ? T
  : [keyof T] extends [never]
    ? never // `{}` and `object`: a Date or a Map hides behind them
    : T extends readonly unknown[]
      ? { [K in keyof T]: JsonCompatible<T[K]> }
      : T extends Date | Map<unknown, unknown> | Set<unknown> | ((...args: never[]) => unknown)
        ? never
        : T extends object
          ? { [K in keyof T]: JsonCompatible<Exclude<T[K], undefined>> | Absent<T, K> }
          : never;

/**
 * `undefined` where `JSON.stringify` drops the field: an optional field, or the value of an
 * index signature (`Partial<Record<string, number>>`). A required field stays required.
 */
type Absent<T, K extends keyof T> = string extends K
  ? undefined
  : number extends K
    ? undefined
    : object extends Pick<T, K>
      ? undefined
      : never;

/**
 * `value` typed as `JsonValue`, for a handler result with optional fields (which plain
 * `JsonValue` rejects under `exactOptionalPropertyTypes`). Compiles only when the value is
 * JSON-serializable as it stands: a `Date`, `bigint`, `Map`, `Set`, function, `undefined`
 * or `unknown` anywhere in it is a compile error.
 */
export function toJson<T>(value: T & JsonCompatible<T>): JsonValue {
  return value as JsonValue;
}

export interface ConnectorEnv {
  /** The core's Unix socket. */
  socket: string;
  /** This connector's name from its manifest. */
  name: string;
  /** The manifest's `config`, secrets already rendered. */
  config: Record<string, JsonValue>;
}

/**
 * Reads the environment the core provides; throws when not started by the core.
 *
 * `OA_CONFIG_JSON` carries the rendered secrets, so it is removed from `env` once read:
 * a subprocess the connector spawns later must not inherit it. Call this once, at start.
 */
export function connectorEnv(env: NodeJS.ProcessEnv = process.env): ConnectorEnv {
  const socket = env.OA_CORE_SOCKET;
  const name = env.OA_CONNECTOR_NAME;
  if (socket === undefined || socket === '' || name === undefined || name === '') {
    throw new Error('OA_CORE_SOCKET and OA_CONNECTOR_NAME are not set (not started by the core?)');
  }
  const raw = env.OA_CONFIG_JSON;
  delete env.OA_CONFIG_JSON;
  let config: Record<string, JsonValue> = {};
  if (raw !== undefined && raw !== '') {
    try {
      config = JSON.parse(raw) as Record<string, JsonValue>;
    } catch {
      // V8's message would quote the config, which holds the connector's secrets.
      throw new Error('OA_CONFIG_JSON is not valid JSON');
    }
  }
  return { socket, name, config };
}

export interface EmitInput {
  type: string;
  payload?: JsonValue | undefined;
  /** A second event with the same key is dropped by the core. */
  dedup_key?: string | undefined;
  parent_id?: string | undefined;
  correlation_id?: string | undefined;
}

export type EmitResult =
  | { status: 'inserted'; event: { id: string; correlation_id: string; [k: string]: JsonValue } }
  | {
      status: 'duplicate';
      dedup_key: string;
      /** The stored event that holds the key; absent from a core older than this field. */
      event?: { id: string; source: string; payload: JsonValue; [k: string]: JsonValue };
    };

export interface StateEntry {
  namespace: string;
  key: string;
  value: JsonValue;
  updated_at: string;
}

export class CoreApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'CoreApiError';
    this.status = status;
  }
}

/** The connector's view of the core: emit events, read and write its own state namespace. */
export class CoreClient {
  private readonly socket: string;
  private readonly name: string;
  private readonly timeoutMs: number;

  constructor(opts: { socket: string; name: string; timeoutMs?: number }) {
    this.socket = opts.socket;
    this.name = opts.name;
    this.timeoutMs = opts.timeoutMs ?? 10_000;
  }

  /** `POST /v1/events` with `source` set to the connector's name. */
  emitEvent(input: EmitInput): Promise<EmitResult> {
    const body: Record<string, JsonValue> = { type: input.type, source: this.name };
    if (input.payload !== undefined) {
      body.payload = input.payload;
    }
    if (input.dedup_key !== undefined) {
      body.dedup_key = input.dedup_key;
    }
    if (input.parent_id !== undefined) {
      body.parent_id = input.parent_id;
    }
    if (input.correlation_id !== undefined) {
      body.correlation_id = input.correlation_id;
    }
    return this.request<EmitResult>('POST', '/v1/events', body);
  }

  /** `GET /v1/state/<name>/<key>`; `undefined` when unset. */
  async getState(key: string, namespace = this.name): Promise<JsonValue | undefined> {
    try {
      const entry = await this.request<StateEntry>('GET', statePath(namespace, key));
      return entry.value;
    } catch (err) {
      if (err instanceof CoreApiError && err.status === 404) {
        return undefined;
      }
      throw err;
    }
  }

  /** `PUT /v1/state/<name>/<key>`. */
  async putState(key: string, value: JsonValue, namespace = this.name): Promise<void> {
    await this.request<StateEntry>('PUT', statePath(namespace, key), { value });
  }

  private request<T>(method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown): Promise<T> {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    return new Promise<T>((resolve, reject) => {
      const req = httpRequest(
        {
          socketPath: this.socket,
          method,
          path,
          timeout: this.timeoutMs,
          headers: {
            accept: 'application/json',
            connection: 'close',
            ...(payload === undefined
              ? {}
              : {
                  'content-type': 'application/json',
                  'content-length': Buffer.byteLength(payload),
                }),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('error', reject);
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            const status = res.statusCode ?? 0;
            let parsed: unknown = null;
            if (text !== '') {
              try {
                parsed = JSON.parse(text);
              } catch {
                reject(new CoreApiError(status, `non-JSON response: ${text}`));
                return;
              }
            }
            if (status >= 200 && status < 300) {
              resolve(parsed as T);
              return;
            }
            const message =
              parsed !== null && typeof parsed === 'object' && 'error' in parsed
                ? String(parsed.error)
                : `HTTP ${String(status)}`;
            reject(new CoreApiError(status, message));
          });
        },
      );
      req.on('timeout', () => {
        req.destroy(new Error(`request timed out after ${String(this.timeoutMs)}ms`));
      });
      req.on('error', reject);
      req.end(payload);
    });
  }
}

function statePath(namespace: string, key: string): string {
  return `/v1/state/${encodeURIComponent(namespace)}/${encodeURIComponent(key)}`;
}

/**
 * The `_meta` key of an `isError` tool result that tells the core the failure is transient:
 * a later call may succeed and repeating the op is safe, because it did not take effect
 * or because it can run twice. The core then retries the run under the task's `retry`
 * policy. Any other op error fails the run for good.
 */
export const TRANSIENT_META_KEY = 'oa/transient';

/**
 * The `_meta` key of a listed tool that an `agent` may call only when its task names the
 * op in an `mcp_servers` grant's `ops`: a grant with no ops (every op) leaves it out. For
 * an op whose caller vouches for something the connector cannot check, such as the chat
 * connector's `answer`, which records an answer in the name of any user it is given.
 */
export const EXPLICIT_GRANT_META_KEY = 'oa/explicit_grant';

/** An op failure worth retrying. Throw it, or any error with `transient: true`, from a handler. */
export class TransientError extends Error {
  readonly transient = true as const;
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'TransientError';
  }
}

/** Whether `err`, or an error in its `cause` chain, carries `transient: true`. */
export function isTransient(err: unknown): boolean {
  return causes(err).some((e) => (e as { transient?: unknown }).transient === true);
}

/**
 * Node's and undici's codes for a connection that could not be made, so nothing was sent,
 * and for a resolver that did not answer. `ENOTFOUND` is not among them: a name that does
 * not exist is a config error.
 */
const CONNECT_CODES = new Set([
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'EHOSTDOWN',
  'ENETUNREACH',
  'ENETDOWN',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/** Codes for a connection that broke or timed out once open: the request may have arrived. */
const BROKEN_CODES = new Set([
  'ECONNRESET',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EPIPE',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
]);

function hasCode(err: unknown, codes: Set<string>): boolean {
  return causes(err).some((e) => {
    const code = (e as { code?: unknown }).code;
    return typeof code === 'string' && codes.has(code);
  });
}

/** Whether `err`, or its `cause` chain, is a connection that could not be made: nothing was sent. */
export function isConnectError(err: unknown): boolean {
  return hasCode(err, CONNECT_CODES);
}

/**
 * Whether `err`, or its `cause` chain, is any network failure by its `code`: one that
 * `isConnectError` matches, or a connection that broke or timed out once open.
 */
export function isNetworkError(err: unknown): boolean {
  return isConnectError(err) || hasCode(err, BROKEN_CODES);
}

/**
 * Whether an HTTP request that failed is worth retrying. `status` 0 means no response,
 * with `cause` the error `fetch` threw. `idempotent` says whether the request can run
 * twice (a read, a PUT or a DELETE); a write that is not (a POST that creates something)
 * is retried only when it surely did not take effect.
 *
 * - Always: a connection that could not be made, 429 and 503.
 * - Idempotent only: a timeout (`AbortSignal.timeout`), a connection that broke, 408 and
 *   every other 5xx but 501.
 */
export function isTransientHttpError(failure: {
  status: number;
  idempotent: boolean;
  cause?: unknown;
}): boolean {
  const { status, idempotent, cause } = failure;
  if (status === 0) {
    if (isConnectError(cause)) {
      return true;
    }
    const timedOut = causes(cause).some((e) => (e as { name?: unknown }).name === 'TimeoutError');
    return idempotent && (timedOut || hasCode(cause, BROKEN_CODES));
  }
  if (status === 429 || status === 503) {
    return true;
  }
  return idempotent && (status === 408 || (status >= 500 && status !== 501));
}

/** `fetch`'s shape, so a test can pass a fake. */
export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

/** `text` with every non-empty string of `secrets` replaced by `placeholder`. */
export function redact(
  text: string,
  secrets: readonly string[],
  placeholder = '<redacted>',
): string {
  return secrets.reduce((t, s) => (s === '' ? t : t.split(s).join(placeholder)), text);
}

export interface JsonRequest {
  method: string;
  url: string;
  /** Appended to `url`; `undefined` values are left out. */
  query?: Record<string, string | number | boolean | undefined> | undefined;
  /** Added to the client's headers, overriding them whatever the case of the name. */
  headers?: Record<string, string> | undefined;
  /** Sent as JSON with `content-type: application/json`; no body when `undefined`. */
  body?: unknown;
  timeoutMs: number;
}

export interface JsonResponse {
  status: number;
  ok: boolean;
  headers: Headers;
  /** The raw body. */
  text: string;
  /** Whether `text` is JSON or empty. */
  json: boolean;
  /** `text` parsed: `null` when empty, `undefined` when not JSON. */
  body: unknown;
}

/**
 * A request that got no full response: `fetch` failed, or the body read broke off. The
 * message is redacted; `cause` is the original error.
 */
export class HttpTransportError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'HttpTransportError';
  }
}

export interface JsonClient {
  /**
   * Sends one request and reads the whole body. Resolves for every HTTP status, so the
   * caller builds its own error from `status` and `body`, passing any text from the body
   * through `redact`. Rejects only with `HttpTransportError` when no full response came.
   */
  request(req: JsonRequest): Promise<JsonResponse>;
  /** Replaces the client's secrets in `text`. */
  redact(text: string): string;
}

/**
 * A JSON-over-HTTP client for an external API. `secrets` (tokens, passwords) are redacted
 * from the transport errors it throws and by its `redact`, so an error message never
 * carries a credential even when the credential is in the URL.
 */
export function createJsonClient(opts: {
  secrets: readonly string[];
  /** What replaces a secret; `<redacted>` by default. */
  placeholder?: string;
  /** Sent on every request after `accept: application/json`. */
  headers?: Record<string, string>;
  fetch?: FetchLike;
}): JsonClient {
  const doFetch: FetchLike = opts.fetch ?? ((input, init) => fetch(input, init));
  const hide = (text: string): string => redact(text, opts.secrets, opts.placeholder);
  return {
    redact: hide,
    async request(req: JsonRequest): Promise<JsonResponse> {
      const url = new URL(req.url);
      for (const [k, v] of Object.entries(req.query ?? {})) {
        if (v !== undefined) {
          url.searchParams.set(k, String(v));
        }
      }
      const headers = new Headers({ accept: 'application/json' });
      for (const [k, v] of [
        ...Object.entries(opts.headers ?? {}),
        ...Object.entries(req.headers ?? {}),
      ]) {
        headers.set(k, v);
      }
      if (req.body !== undefined) {
        headers.set('content-type', 'application/json');
      }
      let res: Response;
      let text: string;
      try {
        res = await doFetch(url.toString(), {
          method: req.method,
          headers: Object.fromEntries(headers),
          ...(req.body === undefined ? {} : { body: JSON.stringify(req.body) }),
          signal: AbortSignal.timeout(req.timeoutMs),
        });
        // A timeout or a reset can also cut the body off once the headers are in.
        text = await res.text();
      } catch (err) {
        const cause = err instanceof Error ? (err.cause ?? err) : err;
        throw new HttpTransportError(hide(cause instanceof Error ? cause.message : String(cause)), {
          cause: err,
        });
      }
      let body: unknown = null;
      let json = true;
      if (text !== '') {
        try {
          body = JSON.parse(text);
        } catch {
          body = undefined;
          json = false;
        }
      }
      return { status: res.status, ok: res.ok, headers: res.headers, text, json, body };
    },
  };
}

/** `err` and its `cause`s, at most eight deep, objects only. */
function causes(err: unknown): object[] {
  const out: object[] = [];
  let e = err;
  while (typeof e === 'object' && e !== null && out.length < 8 && !out.includes(e)) {
    out.push(e);
    e = (e as { cause?: unknown }).cause;
  }
  return out;
}

/** One op. `input` is a zod raw shape (`{ folder: z.string() }`); the handler gets parsed args. */
export interface ToolDef<Shape extends z.ZodRawShape = z.ZodRawShape> {
  name: string;
  description?: string;
  input?: Shape;
  /** Offered to an agent only when its grant names the op (`EXPLICIT_GRANT_META_KEY`). */
  explicitGrant?: boolean;
  handler: (args: z.infer<z.ZodObject<Shape>>) => JsonValue | Promise<JsonValue>;
}

/** Types a tool's handler from its `input` shape; returns the erased form `tools` lists take. */
export function defineTool<Shape extends z.ZodRawShape>(def: ToolDef<Shape>): ToolDef {
  return def as unknown as ToolDef;
}

export interface ConnectorServerOptions {
  name: string;
  version?: string;
  tools: ToolDef[];
  /**
   * Which thrown errors are transient besides those `isTransient` already finds: the
   * connector's own rule for its libraries' errors (an SMTP 4xx, an HTTP 503).
   */
  transient?: (err: unknown) => boolean;
}

/**
 * An MCP server exposing `tools` as ops. Each handler's JSON result is returned as one text
 * content block (the core parses it back); a thrown error becomes an `isError` result,
 * marked with `_meta["oa/transient"]: true` when it is transient (`TRANSIENT_META_KEY`).
 */
export function createConnectorServer(opts: ConnectorServerOptions): McpServer {
  const server = new McpServer({ name: opts.name, version: opts.version ?? '0.0.0' });
  for (const tool of opts.tools) {
    server.registerTool(
      tool.name,
      {
        ...(tool.description === undefined ? {} : { description: tool.description }),
        ...(tool.input === undefined ? {} : { inputSchema: tool.input }),
        ...(tool.explicitGrant === true ? { _meta: { [EXPLICIT_GRANT_META_KEY]: true } } : {}),
      },
      async (args: unknown) => {
        try {
          const result = await tool.handler(args as never);
          return { content: [{ type: 'text' as const, text: JSON.stringify(result) }] };
        } catch (err) {
          const transient = isTransient(err) || opts.transient?.(err) === true;
          return {
            isError: true,
            content: [
              { type: 'text' as const, text: err instanceof Error ? err.message : String(err) },
            ],
            ...(transient ? { _meta: { [TRANSIENT_META_KEY]: true } } : {}),
          };
        }
      },
    );
  }
  return server;
}

/** Serves the ops on stdin/stdout, as the core's supervisor expects. Logs go to stderr. */
export async function serveStdio(server: McpServer): Promise<void> {
  await server.connect(new StdioServerTransport());
}

export interface ConnectorRuntime {
  env: ConnectorEnv;
  core: CoreClient;
  /** Writes one line to stderr, which the core logs as `connector.output`. */
  log: (line: string) => void;
}

/**
 * The whole boilerplate: read the environment, build the core client, register `tools`
 * and serve them on stdio. `setup` runs first and can start pollers or bots.
 */
export async function runConnector(opts: {
  version?: string;
  tools: (rt: ConnectorRuntime) => ToolDef[];
  setup?: (rt: ConnectorRuntime) => void | Promise<void>;
  /** As in `createConnectorServer`. */
  transient?: (err: unknown) => boolean;
}): Promise<ConnectorRuntime> {
  const env = connectorEnv();
  const rt: ConnectorRuntime = {
    env,
    core: new CoreClient({ socket: env.socket, name: env.name }),
    log: (line) => {
      process.stderr.write(line + '\n');
    },
  };
  await opts.setup?.(rt);
  const server = createConnectorServer({
    name: env.name,
    ...(opts.version === undefined ? {} : { version: opts.version }),
    tools: opts.tools(rt),
    ...(opts.transient === undefined ? {} : { transient: opts.transient }),
  });
  await serveStdio(server);
  return rt;
}
