import { randomBytes } from 'node:crypto';
import { link, open, rename, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { basename, dirname, join } from 'node:path';
import type { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import type { ManualInput } from '../bus/manual.js';
import type { TaskEntry } from '../bus/pause.js';
import type { ConfigIssue } from '../config/load.js';
import type { ConnectorStatus } from '../connectors/supervisor.js';
import type { ReloadReport } from '../daemon.js';
import type { EventFilter } from '../store/events.js';
import type { RunFilter } from '../store/runs.js';
import type { StateEntry } from '../store/state.js';
import type { TranscriptFilter } from '../store/transcripts.js';
import type { EventRecord, JsonValue, NewEvent, RunRecord } from '../store/types.js';
import type { CostGroup } from '../store/ledger.js';
import type {
  ConversationBody,
  ConversationChangeBody,
  ConversationEntriesBody,
  ConversationListBody,
  RunInputsBody,
} from './conversations.js';
import type {
  ConnectorEntry,
  CostBody,
  EmitResponse,
  EventTasksBody,
  HealthBody,
  RunAttemptsBody,
  RunLedgerBody,
  RunResponse,
  RunWaitBody,
  TranscriptBody,
} from './routes.js';

export const DEFAULT_SOCKET = '/run/247-agent/core.sock';

export interface ApiClientOptions {
  socketPath: string;
  /** Per request; the daemon answers everything synchronously, so this is a safety net. */
  timeoutMs?: number;
}

/** The daemon answered with an error status. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly issues: ConfigIssue[] = [],
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/** The socket could not be reached: the daemon is down, the path is wrong, or the user may not open it. */
export class ApiConnectionError extends Error {
  constructor(
    readonly socketPath: string,
    readonly code: string,
  ) {
    super(`cannot connect to the daemon at ${socketPath} (${code})`);
    this.name = 'ApiConnectionError';
  }
}

interface ErrorBody {
  error?: unknown;
  issues?: unknown;
}

function parseIssues(v: unknown): ConfigIssue[] {
  if (!Array.isArray(v)) {
    return [];
  }
  return v.flatMap((i: unknown) =>
    i !== null && typeof i === 'object' && 'message' in i && typeof i.message === 'string'
      ? [{ path: 'path' in i && typeof i.path === 'string' ? i.path : '', message: i.message }]
      : [],
  );
}

/** Typed client for the daemon's socket API; used by the CLI and by TypeScript connectors. */
export class ApiClient {
  private readonly socketPath: string;
  private readonly timeoutMs: number;

  constructor(opts: ApiClientOptions) {
    this.socketPath = opts.socketPath;
    this.timeoutMs = opts.timeoutMs ?? 10_000;
  }

  /** The report also when the daemon answers 503 (`status: failing`). */
  async health(): Promise<HealthBody> {
    const { status, text } = await this.raw('GET', '/v1/health');
    return this.parse(status === 503 ? 200 : status, text) as HealthBody;
  }

  /** `POST /v1/events`. There is no `origin`: only the core sets it. */
  emit(event: Omit<NewEvent, 'origin'>): Promise<EmitResponse> {
    return this.request<EmitResponse>('POST', '/v1/events', event);
  }

  run(task: string, input?: ManualInput): Promise<RunResponse> {
    const body: Record<string, unknown> = { task };
    if (input?.type !== undefined || input?.payload !== undefined) {
      body.event = { type: input.type, payload: input.payload };
    }
    if (input?.correlation_id !== undefined) {
      body.correlation_id = input.correlation_id;
    }
    return this.request<RunResponse>('POST', '/v1/runs', body);
  }

  getRun(id: string): Promise<RunRecord> {
    return this.request<RunRecord>('GET', `/v1/runs/${encodeURIComponent(id)}`);
  }

  /**
   * Ends a queued, running or waiting run as `cancelled`. The run comes back still `running`
   * when its action has not stopped yet; it ends `cancelled` once it does.
   */
  cancelRun(id: string): Promise<RunRecord> {
    return this.request<RunRecord>('POST', `/v1/runs/${encodeURIComponent(id)}/cancel`);
  }

  /** The configured tasks, with `paused_at` set on the paused ones. */
  async listTasks(): Promise<TaskEntry[]> {
    const { tasks } = await this.request<{ tasks: TaskEntry[] }>('GET', '/v1/tasks');
    return tasks;
  }

  /** No new runs of the task until it is resumed. */
  pauseTask(name: string): Promise<TaskEntry> {
    return this.request<TaskEntry>('POST', `/v1/tasks/${encodeURIComponent(name)}/pause`);
  }

  resumeTask(name: string): Promise<TaskEntry> {
    return this.request<TaskEntry>('POST', `/v1/tasks/${encodeURIComponent(name)}/resume`);
  }

  async listRuns(filter: RunFilter = {}): Promise<RunRecord[]> {
    const q = new URLSearchParams();
    if (filter.status !== undefined) {
      q.set('status', filter.status);
    }
    if (filter.task !== undefined) {
      q.set('task', filter.task);
    }
    if (filter.limit !== undefined) {
      q.set('limit', String(filter.limit));
    }
    const qs = q.size === 0 ? '' : `?${q.toString()}`;
    const { runs } = await this.request<{ runs: RunRecord[] }>('GET', `/v1/runs${qs}`);
    return runs;
  }

  /** The run's agent transcript (empty for other action kinds); `after` an entry id to follow. */
  getTranscript(id: string, filter: TranscriptFilter = {}): Promise<TranscriptBody> {
    const q = new URLSearchParams();
    if (filter.after !== undefined) {
      q.set('after', String(filter.after));
    }
    if (filter.limit !== undefined) {
      q.set('limit', String(filter.limit));
    }
    const qs = q.size === 0 ? '' : `?${q.toString()}`;
    return this.request<TranscriptBody>(
      'GET',
      `/v1/runs/${encodeURIComponent(id)}/transcript${qs}`,
    );
  }

  /** Chat conversations, most recently active first. */
  async listConversations(limit?: number): Promise<ConversationListBody['conversations']> {
    const qs = limit === undefined ? '' : `?limit=${String(limit)}`;
    const { conversations } = await this.request<ConversationListBody>(
      'GET',
      `/v1/conversations${qs}`,
    );
    return conversations;
  }

  /** One conversation with its summary and remembered notes. */
  getConversation(id: number | string): Promise<ConversationBody> {
    return this.request<ConversationBody>(
      'GET',
      `/v1/conversations/${encodeURIComponent(String(id))}`,
    );
  }

  /** A conversation's entries, oldest first: all of them, the summarised ones too. */
  getConversationEntries(
    id: number | string,
    filter: {
      after?: number | undefined;
      limit?: number | undefined;
      last?: number | undefined;
    } = {},
  ): Promise<ConversationEntriesBody> {
    const q = new URLSearchParams();
    if (filter.after !== undefined) {
      q.set('after', String(filter.after));
    }
    if (filter.limit !== undefined) {
      q.set('limit', String(filter.limit));
    }
    if (filter.last !== undefined) {
      q.set('last', String(filter.last));
    }
    const qs = q.size === 0 ? '' : `?${q.toString()}`;
    return this.request<ConversationEntriesBody>(
      'GET',
      `/v1/conversations/${encodeURIComponent(String(id))}/entries${qs}`,
    );
  }

  /** Asks for a compaction, which the conversation's next turn makes. */
  compactConversation(id: number | string): Promise<ConversationChangeBody> {
    return this.request<ConversationChangeBody>(
      'POST',
      `/v1/conversations/${encodeURIComponent(String(id))}/compact`,
    );
  }

  /** Starts the window afresh, keeping the transcript; refused (409) while a turn holds it. */
  resetConversation(id: number | string): Promise<ConversationChangeBody> {
    return this.request<ConversationChangeBody>(
      'POST',
      `/v1/conversations/${encodeURIComponent(String(id))}/reset`,
    );
  }

  /** What each model call of a run was sent, oldest first. */
  getRunInputs(id: string, filter: { name?: string | undefined } = {}): Promise<RunInputsBody> {
    const qs =
      filter.name === undefined ? '' : `?${new URLSearchParams({ name: filter.name }).toString()}`;
    return this.request<RunInputsBody>('GET', `/v1/runs/${encodeURIComponent(id)}/inputs${qs}`);
  }

  /** The run's attempts, oldest first: times, status, error and output tail. */
  getRunAttempts(id: string): Promise<RunAttemptsBody> {
    return this.request<RunAttemptsBody>('GET', `/v1/runs/${encodeURIComponent(id)}/attempts`);
  }

  /** The run's ledger rows (one per model call or agent turn) and their total. */
  getRunLedger(id: string): Promise<RunLedgerBody> {
    return this.request<RunLedgerBody>('GET', `/v1/runs/${encodeURIComponent(id)}/ledger`);
  }

  getEvent(id: string): Promise<EventRecord> {
    return this.request<EventRecord>('GET', `/v1/events/${encodeURIComponent(id)}`);
  }

  /** The runs the event started and, per configured task, whether it matched and why not. */
  getEventTasks(id: string): Promise<EventTasksBody> {
    return this.request<EventTasksBody>('GET', `/v1/events/${encodeURIComponent(id)}/tasks`);
  }

  /** What a waiting run waits for; `wait` is `null` for a run that is not waiting. */
  getRunWait(id: string): Promise<RunWaitBody> {
    return this.request<RunWaitBody>('GET', `/v1/runs/${encodeURIComponent(id)}/wait`);
  }

  /** Events in `seq` order: the newest `limit`, or those after a `seq` (`after`). */
  async listEvents(filter: EventFilter = {}): Promise<EventRecord[]> {
    const q = new URLSearchParams();
    if (filter.type !== undefined) {
      q.set('type', filter.type);
    }
    if (filter.after !== undefined) {
      q.set('after', String(filter.after));
    }
    if (filter.limit !== undefined) {
      q.set('limit', String(filter.limit));
    }
    const qs = q.size === 0 ? '' : `?${q.toString()}`;
    const { events } = await this.request<{ events: EventRecord[] }>('GET', `/v1/events${qs}`);
    return events;
  }

  /** `undefined` when the key is not set. */
  async getState(namespace: string, key: string): Promise<StateEntry | undefined> {
    try {
      return await this.request<StateEntry>('GET', statePath(namespace, key));
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        return undefined;
      }
      throw err;
    }
  }

  putState(namespace: string, key: string, value: JsonValue): Promise<StateEntry> {
    return this.request<StateEntry>('PUT', statePath(namespace, key), { value });
  }

  async deleteState(namespace: string, key: string): Promise<boolean> {
    const r = await this.request<{ deleted: boolean }>('DELETE', statePath(namespace, key));
    return r.deleted;
  }

  async listState(namespace: string): Promise<StateEntry[]> {
    const r = await this.request<{ entries: StateEntry[] }>(
      'GET',
      `/v1/state/${encodeURIComponent(namespace)}`,
    );
    return r.entries;
  }

  /** The ledger summed since a duration back (`7d`) or an ISO timestamp, grouped by `by`. */
  cost(opts: { since?: string | undefined; by?: CostGroup | undefined } = {}): Promise<CostBody> {
    const q = new URLSearchParams();
    if (opts.since !== undefined) {
      q.set('since', opts.since);
    }
    if (opts.by !== undefined) {
      q.set('by', opts.by);
    }
    const qs = q.size === 0 ? '' : `?${q.toString()}`;
    return this.request<CostBody>('GET', `/v1/cost${qs}`);
  }

  async listConnectors(): Promise<ConnectorEntry[]> {
    const r = await this.request<{ connectors: ConnectorEntry[] }>('GET', '/v1/connectors');
    return r.connectors;
  }

  /** Kills and respawns one connector, re-resolving its secrets. */
  restartConnector(name: string): Promise<ConnectorStatus> {
    return this.request<ConnectorStatus>(
      'POST',
      `/v1/connectors/${encodeURIComponent(name)}/restart`,
    );
  }

  /** Re-reads agent.yaml, the manifests and the tasks files (like SIGHUP); `ok: false` = nothing changed. */
  reload(): Promise<ReloadReport> {
    return this.request<ReloadReport>('POST', '/v1/reload');
  }

  /** The Prometheus text exposition. */
  async metrics(): Promise<string> {
    const { status, text } = await this.raw('GET', '/metrics');
    if (status !== 200) {
      throw new ApiError(status, `HTTP ${String(status)}`);
    }
    return text;
  }

  /**
   * Writes a consistent copy of the daemon's database to `dest`, a new 0600 file, while the
   * daemon runs. The copy lands in a hidden file next to `dest` first, so `dest` is either
   * the whole copy or untouched. An existing `dest` is replaced only with `replace`; else
   * the call rejects with `EEXIST`. No request timeout: a large database takes a while.
   */
  async backup(dest: string, opts: { replace?: boolean } = {}): Promise<void> {
    const partial = join(
      dirname(dest),
      `.${basename(dest)}.${randomBytes(4).toString('hex')}.partial`,
    );
    const out = await open(partial, 'wx', 0o600);
    try {
      // The stream closes `out` once the body is written.
      await this.download('POST', '/v1/backup', out.createWriteStream());
      const written = await open(partial, 'r+');
      try {
        await written.sync();
      } finally {
        await written.close();
      }
      if (opts.replace === true) {
        await rename(partial, dest);
      } else {
        await link(partial, dest);
        // `dest` is complete now; a stale `.partial` is not worth failing the backup for.
        await rm(partial, { force: true }).catch(() => undefined);
      }
    } catch (err) {
      await out.close().catch(() => undefined);
      await rm(partial, { force: true });
      throw err;
    }
  }

  /** Streams a 200 body into `sink`, checking it against `content-length`. */
  private download(method: 'POST', path: string, sink: Writable): Promise<void> {
    return new Promise((resolve, reject) => {
      const req = httpRequest(
        {
          socketPath: this.socketPath,
          method,
          path,
          headers: { accept: '*/*', connection: 'close' },
        },
        (res) => {
          const status = res.statusCode ?? 0;
          if (status !== 200) {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('error', reject);
            res.on('end', () => {
              try {
                this.parse(status, Buffer.concat(chunks).toString('utf8'));
                reject(new ApiError(status, `HTTP ${String(status)}`));
              } catch (err) {
                reject(err instanceof Error ? err : new Error(String(err)));
              }
            });
            return;
          }
          const expected = Number(res.headers['content-length']);
          let received = 0;
          res.on('data', (c: Buffer) => {
            received += c.length;
          });
          pipeline(res, sink).then(() => {
            if (Number.isFinite(expected) && received !== expected) {
              reject(new Error(`the daemon sent ${String(received)} of ${String(expected)} bytes`));
            } else {
              resolve();
            }
          }, reject);
        },
      );
      req.on('error', (err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT' || err.code === 'ECONNREFUSED' || err.code === 'EACCES') {
          reject(new ApiConnectionError(this.socketPath, err.code));
        } else {
          reject(err);
        }
      });
      req.end();
    });
  }

  private async request<T>(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    body?: unknown,
  ): Promise<T> {
    const { status, text } = await this.raw(method, path, body);
    return this.parse(status, text) as T;
  }

  private parse(status: number, text: string): unknown {
    let parsed: unknown = null;
    if (text !== '') {
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new ApiError(status, `non-JSON response: ${text}`);
      }
    }
    if (status >= 200 && status < 300) {
      return parsed;
    }
    const e = (parsed ?? {}) as ErrorBody;
    const message = typeof e.error === 'string' ? e.error : `HTTP ${String(status)}`;
    throw new ApiError(status, message, parseIssues(e.issues));
  }

  private raw(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    body?: unknown,
  ): Promise<{ status: number; text: string }> {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const req = httpRequest(
        {
          socketPath: this.socketPath,
          method,
          path,
          timeout: this.timeoutMs,
          headers: {
            accept: path === '/metrics' ? 'text/plain' : 'application/json',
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
            resolve({
              status: res.statusCode ?? 0,
              text: Buffer.concat(chunks).toString('utf8'),
            });
          });
        },
      );
      req.on('timeout', () => {
        req.destroy(new Error(`request timed out after ${String(this.timeoutMs)}ms`));
      });
      req.on('error', (err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT' || err.code === 'ECONNREFUSED' || err.code === 'EACCES') {
          reject(new ApiConnectionError(this.socketPath, err.code));
        } else {
          reject(err);
        }
      });
      req.end(payload);
    });
  }
}

function statePath(namespace: string, key: string): string {
  return `/v1/state/${encodeURIComponent(namespace)}/${encodeURIComponent(key)}`;
}
