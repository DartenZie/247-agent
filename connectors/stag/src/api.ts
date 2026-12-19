/**
 * A thin IS/STAG REST client over `fetch`: GET only, JSON out, credentials only in the
 * `Authorization` header, errors that carry IS/STAG's text but never a credential.
 */
import {
  createJsonClient,
  HttpTransportError,
  isTransientHttpError,
  type FetchLike,
  type JsonResponse,
} from '@247-agent/connector-sdk';

import { authorization, credentials, type StagConfig } from './config.js';

export type { FetchLike };

export type Query = Record<string, string | number | boolean | undefined>;

export interface StagApi {
  /** `service` is relative to the REST root, such as `terminy/getTerminyProStudenta`. */
  get(service: string, query?: Query): Promise<unknown>;
}

export class StagError extends Error {
  /** HTTP status, or 0 for a transport failure. */
  readonly status: number;
  /** Worth retrying (`isTransientHttpError`; every call is a GET). */
  readonly transient: boolean;
  constructor(
    service: string,
    status: number,
    message: string,
    opts: { cause?: unknown; final?: boolean } = {},
  ) {
    super(
      `${service}: ${message}${status > 0 ? ` (${String(status)})` : ''}`,
      opts.cause === undefined ? undefined : { cause: opts.cause },
    );
    this.name = 'StagError';
    this.status = status;
    this.transient =
      opts.final !== true && isTransientHttpError({ status, idempotent: true, cause: opts.cause });
  }
}

/** IS/STAG answers a missing or malformed parameter with a 500 and this kind of text. */
const PARAMETER_ERROR = /mandatory param|parametr|invalid value|neplatn/i;

export function createStagApi(config: StagConfig, fetchFn?: FetchLike): StagApi {
  const http = createJsonClient({
    secrets: credentials(config),
    placeholder: '<credential>',
    headers: { authorization: authorization(config), 'user-agent': '247-agent' },
    ...(fetchFn === undefined ? {} : { fetch: fetchFn }),
  });
  const how = config.ticket !== undefined ? 'ticket' : 'password';

  return {
    async get(service: string, query: Query = {}): Promise<unknown> {
      let res: JsonResponse;
      try {
        res = await http.request({
          method: 'GET',
          url: `${config.base_url}/${service}`,
          query: { ...query, outputFormat: 'JSON' },
          timeoutMs: config.timeout,
        });
      } catch (err) {
        throw err instanceof HttpTransportError
          ? new StagError(service, 0, err.message, { cause: err })
          : err;
      }
      const said = http.redact(serverText(res));
      if (res.status === 401) {
        throw new StagError(
          service,
          401,
          how === 'ticket'
            ? `authentication failed: the ticket is invalid or expired; log in again and store a new one (IS/STAG: ${said})`
            : `authentication failed: IS/STAG refused the username and password (IS/STAG: ${said})`,
          { final: true },
        );
      }
      if (res.status === 403) {
        throw new StagError(service, 403, `access denied: ${said}`, { final: true });
      }
      if (!res.ok) {
        throw new StagError(service, res.status, said, {
          final: res.status === 500 && PARAMETER_ERROR.test(res.text),
        });
      }
      if (!res.json) {
        const type = res.headers.get('content-type') ?? 'no content type';
        throw new StagError(service, res.status, `expected JSON, got ${type}: ${said}`, {
          final: true,
        });
      }
      return res.body;
    },
  };
}

/** IS/STAG's error text (plain text, sometimes JSON), on one line and at most 300 characters. */
function serverText(res: JsonResponse): string {
  let t = res.text;
  if (typeof res.body === 'object' && res.body !== null) {
    const b = res.body as { message?: unknown; error?: unknown };
    t = typeof b.message === 'string' ? b.message : typeof b.error === 'string' ? b.error : t;
  }
  t = t.replace(/\s+/g, ' ').trim();
  if (t === '') {
    return `HTTP ${String(res.status)}`;
  }
  return t.length > 300 ? `${t.slice(0, 300)}…` : t;
}
