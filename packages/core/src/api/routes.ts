import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { z } from 'zod';

import { InvalidParamsError, TaskPausedError, UnknownTaskError } from '../bus/manual.js';
import type { EventExplanation, TaskMatch } from '../bus/explain.js';
import type { TaskEntry } from '../bus/pause.js';
import { answerOrigin } from '../bus/chat-answer.js';
import { InvalidEventError, type PublishResult } from '../bus/publish.js';
import type { Clock } from '../clock.js';
import { DURATION, parseDuration } from '../config/duration.js';
import { validateTypePattern } from '../expr/glob.js';
import { issuesFromZod, type ConfigIssue } from '../config/load.js';
import { NonRetryableError } from '../actions/types.js';
import type { ConnectorStatus } from '../connectors/supervisor.js';
import { conversationRoute } from './conversations.js';
import type { Core } from '../core.js';
import {
  checkHealth,
  type ConnectorsCheck,
  type DatabaseCheck,
  type DispatcherCheck,
  type HealthStatus,
} from '../health.js';
import { RunNotActiveError } from '../executor/executor.js';
import type { ReloadReport } from '../daemon.js';
import type { CostGroup, CostRow, LedgerEntry } from '../store/ledger.js';
import type { StateEntry } from '../store/state.js';
import type { AttemptRecord } from '../store/attempts.js';
import type { TranscriptEntry } from '../store/transcripts.js';
import type { WaitRecord } from '../store/waits.js';
import { toJson } from '../json.js';
import { RUN_STATUSES, type EventRecord, type JsonValue, type RunRecord } from '../store/types.js';

/**
 * The HTTP API (docs/internal/architecture.md), transport-free: `route()` takes a parsed request and
 * returns a status + JSON body, so the handlers are testable without a socket and the
 * server file is plumbing only. `/v1/state` arrives with the KV store.
 */

export interface ApiRequest {
  method: string;
  /** Path without query string, e.g. `/v1/runs/run_…`. */
  path: string;
  query: URLSearchParams;
  /** Parsed JSON body; `undefined` when the body was empty. */
  body?: unknown;
}

export type ApiResponse =
  | { status: number; body: JsonValue }
  /** A non-JSON body (`/metrics`). */
  | { status: number; text: string; contentType: string }
  /** A file the server streams as the body, then deletes (`/v1/backup`). */
  | { status: number; file: string; contentType: string };

export interface RouteContext {
  core: Core;
  clock: Clock;
  startedAt: Date;
  /** Reported by `/v1/health`. */
  configFile: string;
  /** `POST /v1/reload`: the daemon's reload (agent.yaml, manifests, tasks); 404 without it. */
  reload?: (() => Promise<ReloadReport>) | undefined;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly issues?: ConfigIssue[],
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'ApiError';
  }

  toResponse(): ApiResponse {
    const body: Record<string, JsonValue> = { error: this.message };
    if (this.issues !== undefined) {
      body.issues = this.issues.map((i) => ({ path: i.path, message: i.message }));
    }
    return { status: this.status, body };
  }
}

/** 200 while `status` is `ok` or `degraded`, 503 when it is `failing`. */
export interface HealthBody {
  /** `status === 'ok'`. */
  ok: boolean;
  status: HealthStatus;
  pid: number;
  started_at: string;
  uptime_s: number;
  config_file: string;
  tasks: number;
  runs: { pending: number; in_flight: number };
  checks: {
    dispatcher: DispatcherCheck;
    database: DatabaseCheck;
    connectors: ConnectorsCheck;
  };
}

/**
 * `POST /v1/events`: an inserted event comes back with what it does to each task and the
 * waiting runs it ends, worked out before it is dispatched (`oa emit` warns on none).
 */
export type EmitResponse =
  | {
      status: 'inserted';
      event: EventRecord;
      /** `null` when the explanation failed; the event is inserted all the same. */
      tasks: TaskMatch[] | null;
      waiting_runs: string[] | null;
    }
  /** `event` is the stored one that holds the key: whose publish came first. */
  | { status: 'duplicate'; dedup_key: string; event?: EventRecord | undefined };

/** `GET /v1/events/{id}/tasks`: the runs the event started and why each other task did not run. */
export type EventTasksBody = EventExplanation;

/** `GET /v1/runs/{id}/wait`: what a waiting run waits for; `wait` is `null` otherwise. */
export interface RunWaitBody {
  run_id: string;
  wait: Pick<WaitRecord, 'type' | 'filter' | 'expires_at' | 'on_timeout' | 'created_at'> | null;
}

export interface RunResponse {
  event_id: string;
  run: RunRecord;
}

/** `GET /v1/connectors`: a supervised process, or a built-in run in the core. */
export type ConnectorEntry =
  | (ConnectorStatus & { builtin: null })
  | {
      name: string;
      builtin: 'poller';
      transport: 'none';
      managed_by: 'core';
      sandbox: 'none';
      network: 'host';
      state: 'up';
      pid: null;
      restarts: 0;
      error: string | null;
    };

/** `POST /v1/events`: the connector-facing event shape. */
export const EmitBody = z.strictObject({
  type: z.string().min(1),
  /** The connector's name; `api` when omitted. */
  source: z.string().min(1).default('api'),
  payload: z.json().optional(),
  dedup_key: z.string().min(1).optional(),
  parent_id: z.string().min(1).optional(),
  correlation_id: z.string().min(1).optional(),
});

/** `POST /v1/runs`: `oa run <task> [--event …]`. */
export const RunBody = z.strictObject({
  task: z.string().min(1),
  event: z
    .strictObject({
      type: z.string().min(1).optional(),
      payload: z.json().optional(),
    })
    .optional(),
  correlation_id: z.string().min(1).optional(),
});

/** `PUT /v1/state/{ns}/{key}`. */
export const PutStateBody = z.strictObject({ value: z.json() });

/** `GET /v1/cost?since=&by=`: `since` is a duration back from now (`7d`) or an ISO timestamp. */
const CostQuery = z.strictObject({
  since: z.string().min(1).default('24h'),
  by: z.enum(['task', 'model', 'provider', 'day']).default('task'),
});

export interface CostBody {
  since: string;
  by: CostGroup;
  rows: CostRow[];
  total_usd: number;
}

const ListRunsQuery = z.strictObject({
  status: z.enum(RUN_STATUSES).optional(),
  task: z.string().min(1).optional(),
  limit: z.coerce.number().int().positive().optional(),
});

/** `GET /v1/events?type=&after=&limit=`: newest `limit` in order, or those after a `seq`. */
const ListEventsQuery = z.strictObject({
  type: z
    .string()
    .min(1)
    .refine((t) => validateTypePattern(t, { allowWildcard: true }) === null, {
      message: 'an event type or a pattern with * for one segment',
    })
    .optional(),
  after: z.coerce.number().int().nonnegative().optional(),
  limit: z.coerce.number().int().positive().optional(),
});

/** `GET /v1/runs/{id}/transcript?after=&limit=`. */
const TranscriptQuery = z.strictObject({
  after: z.coerce.number().int().nonnegative().optional(),
  limit: z.coerce.number().int().positive().optional(),
});

export interface TranscriptBody {
  run_id: string;
  entries: TranscriptEntry[];
}

/** `GET /v1/runs/{id}/attempts`: oldest first. */
export interface RunAttemptsBody {
  run_id: string;
  attempts: AttemptRecord[];
}

export interface RunLedgerBody {
  run_id: string;
  entries: LedgerEntry[];
  total_usd: number;
}

function parse<T extends z.ZodType>(schema: T, input: unknown, what: string): z.output<T> {
  const r = schema.safeParse(input);
  if (!r.success) {
    throw new ApiError(400, `invalid ${what}`, issuesFromZod(r.error));
  }
  return r.data;
}

function health(ctx: RouteContext): ApiResponse {
  const now = ctx.clock.now();
  const { status, ...checks } = checkHealth(ctx.core, now);
  const body: HealthBody = {
    ok: status === 'ok',
    status,
    pid: process.pid,
    started_at: ctx.startedAt.toISOString(),
    uptime_s: Math.max(0, Math.round((now.getTime() - ctx.startedAt.getTime()) / 1000)),
    config_file: ctx.configFile,
    tasks: ctx.core.config().tasks.length,
    runs: ctx.core.executor.stats(),
    checks,
  };
  return { status: status === 'failing' ? 503 : 200, body: toJson(body) };
}

function emit(ctx: RouteContext, body: unknown): ApiResponse {
  const parsed = parse(EmitBody, body, 'event');
  // The `chat.reply` of an answer a chat run gave carries that chat's origin (#321).
  const origin = answerOrigin(ctx.core.store, ctx.core.config(), parsed);
  const input = origin === undefined ? parsed : { ...parsed, origin };
  let result: PublishResult;
  try {
    result = ctx.core.bus.publish(input);
  } catch (err) {
    if (err instanceof InvalidEventError) {
      throw new ApiError(400, err.message);
    }
    throw err;
  }
  if (result.status === 'duplicate') {
    const answer: EmitResponse = {
      ...result,
      event: ctx.core.store.events.getByDedupKey(result.dedup_key),
    };
    return { status: 200, body: toJson(answer) };
  }
  // Synchronous with the publish: the dispatcher drains on a later macrotask, so a match is
  // still `pending` and the waits it ends are still armed.
  // The event is committed: an explanation that throws must not turn that into a 500, or a
  // connector retrying without a dedup key would publish it twice.
  let explained: Pick<EventExplanation, 'tasks' | 'waiting_runs'> | null = null;
  try {
    explained = ctx.core.bus.dispatcher.explain(result.event);
  } catch {
    // Left null: the answer says the explanation is missing.
  }
  const answer: EmitResponse = {
    ...result,
    tasks: explained?.tasks ?? null,
    waiting_runs: explained?.waiting_runs ?? null,
  };
  return { status: 201, body: toJson(answer) };
}

function runTask(ctx: RouteContext, body: unknown): ApiResponse {
  const input = parse(RunBody, body, 'run request');
  try {
    const result: RunResponse = ctx.core.runTask(input.task, {
      type: input.event?.type,
      payload: input.event?.payload,
      correlation_id: input.correlation_id,
    });
    return { status: 201, body: toJson(result) };
  } catch (err) {
    if (err instanceof UnknownTaskError) {
      throw new ApiError(404, err.message);
    }
    if (err instanceof TaskPausedError) {
      throw new ApiError(409, err.message);
    }
    if (err instanceof InvalidParamsError) {
      throw new ApiError(400, err.message, err.issues);
    }
    throw err;
  }
}

/** 200 with the run once it is `cancelled`; 202 while an aborted attempt is still stopping. */
async function cancelRun(ctx: RouteContext, id: string): Promise<ApiResponse> {
  let run: RunRecord | undefined;
  try {
    run = await ctx.core.cancelRun(id);
  } catch (err) {
    if (err instanceof RunNotActiveError) {
      throw new ApiError(409, err.message);
    }
    throw err;
  }
  if (run === undefined) {
    throw new ApiError(404, `unknown run "${id}"`);
  }
  return { status: run.status === 'running' ? 202 : 200, body: toJson(run) };
}

function listTasks(ctx: RouteContext): ApiResponse {
  const tasks: TaskEntry[] = ctx.core.listTasks();
  return { status: 200, body: { tasks: toJson(tasks) } };
}

function setPaused(ctx: RouteContext, name: string, paused: boolean): ApiResponse {
  try {
    const task: TaskEntry = paused ? ctx.core.pauseTask(name) : ctx.core.resumeTask(name);
    return { status: 200, body: toJson(task) };
  } catch (err) {
    if (err instanceof UnknownTaskError) {
      throw new ApiError(404, err.message);
    }
    throw err;
  }
}

function listRuns(ctx: RouteContext, query: URLSearchParams): ApiResponse {
  const q = parse(ListRunsQuery, Object.fromEntries(query), 'query');
  const runs: RunRecord[] = ctx.core.store.runs.list({
    status: q.status,
    task: q.task,
    limit: q.limit,
  });
  return { status: 200, body: { runs: toJson(runs) } };
}

function costSummary(ctx: RouteContext, query: URLSearchParams): ApiResponse {
  const q = parse(CostQuery, Object.fromEntries(query), 'query');
  let since: string;
  if (DURATION.test(q.since)) {
    since = new Date(ctx.clock.now().getTime() - parseDuration(q.since)).toISOString();
  } else {
    const t = new Date(q.since);
    if (Number.isNaN(t.getTime())) {
      throw new ApiError(400, 'invalid query', [
        { path: 'since', message: 'a duration like 7d or an ISO timestamp' },
      ]);
    }
    since = t.toISOString();
  }
  const rows = ctx.core.store.ledger.summary({ since, by: q.by });
  const body: CostBody = {
    since,
    by: q.by,
    rows,
    total_usd: rows.reduce((sum, r) => sum + r.usd, 0),
  };
  return { status: 200, body: toJson(body) };
}

function getRun(ctx: RouteContext, id: string): ApiResponse {
  return { status: 200, body: toJson(requireRun(ctx, id)) };
}

function listEvents(ctx: RouteContext, query: URLSearchParams): ApiResponse {
  const q = parse(ListEventsQuery, Object.fromEntries(query), 'query');
  const events: EventRecord[] = ctx.core.store.events.list({
    type: q.type,
    after: q.after,
    limit: q.limit,
  });
  return { status: 200, body: { events: toJson(events) } };
}

function requireRun(ctx: RouteContext, id: string): RunRecord {
  const run = ctx.core.store.runs.getById(id);
  if (run === undefined) {
    throw new ApiError(404, `unknown run "${id}"`);
  }
  return run;
}

function getTranscript(ctx: RouteContext, id: string, query: URLSearchParams): ApiResponse {
  const q = parse(TranscriptQuery, Object.fromEntries(query), 'query');
  const run = requireRun(ctx, id);
  const body: TranscriptBody = {
    run_id: run.id,
    entries: ctx.core.store.transcripts.listByRun(run.id, { after: q.after, limit: q.limit }),
  };
  return { status: 200, body: toJson(body) };
}

function getRunAttempts(ctx: RouteContext, id: string): ApiResponse {
  const run = requireRun(ctx, id);
  const body: RunAttemptsBody = {
    run_id: run.id,
    attempts: ctx.core.store.attempts.listByRun(run.id),
  };
  return { status: 200, body: toJson(body) };
}

function getRunLedger(ctx: RouteContext, id: string): ApiResponse {
  const run = requireRun(ctx, id);
  const entries = ctx.core.store.ledger.listByRun(run.id);
  const body: RunLedgerBody = {
    run_id: run.id,
    entries,
    total_usd: entries.reduce((sum, e) => sum + e.usd, 0),
  };
  return { status: 200, body: toJson(body) };
}

function getEvent(ctx: RouteContext, id: string): ApiResponse {
  const event: EventRecord | undefined = ctx.core.store.events.getById(id);
  if (event === undefined) {
    throw new ApiError(404, `unknown event "${id}"`);
  }
  return { status: 200, body: toJson(event) };
}

function getEventTasks(ctx: RouteContext, id: string): ApiResponse {
  const event = ctx.core.store.events.getById(id);
  if (event === undefined) {
    throw new ApiError(404, `unknown event "${id}"`);
  }
  const body: EventTasksBody = ctx.core.bus.dispatcher.explain(event);
  return { status: 200, body: toJson(body) };
}

function getRunWait(ctx: RouteContext, id: string): ApiResponse {
  const run = requireRun(ctx, id);
  const wait = run.status === 'waiting' ? ctx.core.store.waits.get(run.id) : undefined;
  const body: RunWaitBody = {
    run_id: run.id,
    wait:
      wait?.outcome !== null
        ? null
        : {
            type: wait.type,
            filter: wait.filter,
            expires_at: wait.expires_at,
            on_timeout: wait.on_timeout,
            created_at: wait.created_at,
          },
  };
  return { status: 200, body: toJson(body) };
}

function getState(ctx: RouteContext, ns: string, key: string): ApiResponse {
  const entry: StateEntry | undefined = ctx.core.store.state.get(ns, key);
  if (entry === undefined) {
    throw new ApiError(404, `no state for ${ns}/${key}`);
  }
  return { status: 200, body: toJson(entry) };
}

function putState(ctx: RouteContext, ns: string, key: string, body: unknown): ApiResponse {
  const input = parse(PutStateBody, body, 'state value');
  const now = ctx.clock.now().toISOString();
  ctx.core.store.state.put(ns, key, input.value, now);
  return { status: 200, body: { namespace: ns, key, value: input.value, updated_at: now } };
}

function deleteState(ctx: RouteContext, ns: string, key: string): ApiResponse {
  return { status: 200, body: { deleted: ctx.core.store.state.delete(ns, key) } };
}

function listState(ctx: RouteContext, ns: string): ApiResponse {
  const entries: StateEntry[] = ctx.core.store.state.list(ns);
  return { status: 200, body: { entries: toJson(entries) } };
}

function listConnectors(ctx: RouteContext): ApiResponse {
  const processes: ConnectorEntry[] = (ctx.core.supervisor?.status() ?? []).map((c) => ({
    ...c,
    builtin: null,
  }));
  const builtins: ConnectorEntry[] = ctx.core.pollers.map((p) => ({
    name: p.status().name,
    builtin: 'poller',
    transport: 'none',
    managed_by: 'core',
    sandbox: 'none',
    network: 'host',
    state: 'up',
    pid: null,
    restarts: 0,
    error: p.status().last_error,
  }));
  const connectors = [...processes, ...builtins];
  return { status: 200, body: { connectors: toJson(connectors) } };
}

async function restartConnector(ctx: RouteContext, name: string): Promise<ApiResponse> {
  if (ctx.core.pollers.some((p) => p.status().name === name)) {
    throw new ApiError(
      409,
      `connector "${name}" is built in: it re-reads its secrets on every poll, nothing to restart`,
    );
  }
  const supervisor = ctx.core.supervisor;
  if (!supervisor?.names().includes(name)) {
    throw new ApiError(404, `unknown connector "${name}"`);
  }
  // By the manifest, not the state: one being (re)attached is `stopped`/`starting` for a moment.
  const manifest = supervisor.manifests().find((m) => m.name === name);
  if (manifest?.managed_by === 'systemd' && manifest.transport !== 'stdio') {
    throw new ApiError(
      409,
      `connector "${name}" runs in its own unit and serves no ops: restart it with systemctl restart 247-agent-connector@${name}`,
    );
  }
  try {
    const status = await supervisor.restart(name);
    return { status: 200, body: toJson(status) };
  } catch (err) {
    if (err instanceof NonRetryableError) {
      throw new ApiError(404, err.message);
    }
    throw err;
  }
}

/** The media type of a SQLite database file. */
export const SQLITE_CONTENT_TYPE = 'application/vnd.sqlite3';

/**
 * Copies the database next to itself, where the daemon can always write, for the server
 * to stream and delete. The copy is consistent while runs go on (`oa backup`).
 */
async function backup(ctx: RouteContext): Promise<ApiResponse> {
  const db = ctx.core.store.db.name;
  const dir = db === ':memory:' || db === '' ? tmpdir() : dirname(db);
  const file = join(dir, `.backup-${randomBytes(6).toString('hex')}.db`);
  await ctx.core.store.backup(file);
  return { status: 200, file, contentType: SQLITE_CONTENT_TYPE };
}

async function reload(ctx: RouteContext): Promise<ApiResponse> {
  if (ctx.reload === undefined) {
    throw new ApiError(404, 'this core has no config to reload');
  }
  const report = await ctx.reload();
  return { status: 200, body: toJson(report) };
}

/** Prometheus text exposition (version 0.0.4). */
export const METRICS_CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';

const RUN_PATH = /^\/v1\/runs\/([^/]+)$/;
const RUN_CANCEL_PATH = /^\/v1\/runs\/([^/]+)\/cancel$/;
const TASK_PAUSE_PATH = /^\/v1\/tasks\/([^/]+)\/(pause|resume)$/;
const RUN_TRANSCRIPT_PATH = /^\/v1\/runs\/([^/]+)\/transcript$/;
const RUN_LEDGER_PATH = /^\/v1\/runs\/([^/]+)\/ledger$/;
const RUN_WAIT_PATH = /^\/v1\/runs\/([^/]+)\/wait$/;
const EVENT_TASKS_PATH = /^\/v1\/events\/([^/]+)\/tasks$/;
const RUN_ATTEMPTS_PATH = /^\/v1\/runs\/([^/]+)\/attempts$/;
const CONNECTOR_RESTART_PATH = /^\/v1\/connectors\/([^/]+)\/restart$/;
const EVENT_PATH = /^\/v1\/events\/([^/]+)$/;
const STATE_NS_PATH = /^\/v1\/state\/([^/]+)$/;
const STATE_KEY_PATH = /^\/v1\/state\/([^/]+)\/([^/]+)$/;

/** Throws `ApiError` for client errors; anything else is a 500 for the server to map. */
export function route(ctx: RouteContext, req: ApiRequest): ApiResponse | Promise<ApiResponse> {
  const { method, path } = req;
  if (path === '/v1/health') {
    return only(method, 'GET', () => health(ctx));
  }
  if (path === '/metrics') {
    return only(method, 'GET', () => ({
      status: 200,
      text: ctx.core.metrics.render(),
      contentType: METRICS_CONTENT_TYPE,
    }));
  }
  if (path === '/v1/reload') {
    if (method !== 'POST') {
      throw new ApiError(405, `method ${method} not allowed; use POST`);
    }
    return reload(ctx);
  }
  if (path === '/v1/backup') {
    if (method !== 'POST') {
      throw new ApiError(405, `method ${method} not allowed; use POST`);
    }
    return backup(ctx);
  }
  if (path === '/v1/connectors') {
    return only(method, 'GET', () => listConnectors(ctx));
  }
  const restart = CONNECTOR_RESTART_PATH.exec(path);
  if (restart?.[1] !== undefined) {
    const name = decodeURIComponent(restart[1]);
    if (method !== 'POST') {
      throw new ApiError(405, `method ${method} not allowed; use POST`);
    }
    return restartConnector(ctx, name);
  }
  if (path === '/v1/events') {
    if (method === 'GET') {
      return listEvents(ctx, req.query);
    }
    return only(method, 'POST', () => emit(ctx, req.body));
  }
  if (path === '/v1/cost') {
    return only(method, 'GET', () => costSummary(ctx, req.query));
  }
  if (path === '/v1/runs') {
    if (method === 'GET') {
      return listRuns(ctx, req.query);
    }
    return only(method, 'POST', () => runTask(ctx, req.body));
  }
  const run = RUN_PATH.exec(path);
  if (run?.[1] !== undefined) {
    const id = run[1];
    return only(method, 'GET', () => getRun(ctx, id));
  }
  const cancel = RUN_CANCEL_PATH.exec(path);
  if (cancel?.[1] !== undefined) {
    const id = cancel[1];
    if (method !== 'POST') {
      throw new ApiError(405, `method ${method} not allowed; use POST`);
    }
    return cancelRun(ctx, id);
  }
  if (path === '/v1/tasks') {
    return only(method, 'GET', () => listTasks(ctx));
  }
  const pause = TASK_PAUSE_PATH.exec(path);
  if (pause?.[1] !== undefined) {
    const name = decodeURIComponent(pause[1]);
    const paused = pause[2] === 'pause';
    return only(method, 'POST', () => setPaused(ctx, name, paused));
  }
  const transcript = RUN_TRANSCRIPT_PATH.exec(path);
  if (transcript?.[1] !== undefined) {
    const id = transcript[1];
    return only(method, 'GET', () => getTranscript(ctx, id, req.query));
  }
  const attempts = RUN_ATTEMPTS_PATH.exec(path);
  if (attempts?.[1] !== undefined) {
    const id = attempts[1];
    return only(method, 'GET', () => getRunAttempts(ctx, id));
  }
  const ledger = RUN_LEDGER_PATH.exec(path);
  if (ledger?.[1] !== undefined) {
    const id = ledger[1];
    return only(method, 'GET', () => getRunLedger(ctx, id));
  }
  const wait = RUN_WAIT_PATH.exec(path);
  if (wait?.[1] !== undefined) {
    const id = wait[1];
    return only(method, 'GET', () => getRunWait(ctx, id));
  }
  const eventTasks = EVENT_TASKS_PATH.exec(path);
  if (eventTasks?.[1] !== undefined) {
    const id = eventTasks[1];
    return only(method, 'GET', () => getEventTasks(ctx, id));
  }
  const event = EVENT_PATH.exec(path);
  if (event?.[1] !== undefined) {
    const id = event[1];
    return only(method, 'GET', () => getEvent(ctx, id));
  }
  const stateKey = STATE_KEY_PATH.exec(path);
  if (stateKey?.[1] !== undefined && stateKey[2] !== undefined) {
    const ns = decodeURIComponent(stateKey[1]);
    const key = decodeURIComponent(stateKey[2]);
    switch (method) {
      case 'GET':
        return getState(ctx, ns, key);
      case 'PUT':
        return putState(ctx, ns, key, req.body);
      case 'DELETE':
        return deleteState(ctx, ns, key);
      default:
        throw new ApiError(405, `method ${method} not allowed; use GET, PUT or DELETE`);
    }
  }
  const stateNs = STATE_NS_PATH.exec(path);
  if (stateNs?.[1] !== undefined) {
    const ns = decodeURIComponent(stateNs[1]);
    return only(method, 'GET', () => listState(ctx, ns));
  }
  const conversations = conversationRoute(ctx, req);
  if (conversations !== undefined) {
    return conversations;
  }
  throw new ApiError(404, `no route for ${method} ${path}`);
}

function only(method: string, allowed: string, handler: () => ApiResponse): ApiResponse {
  if (method !== allowed) {
    throw new ApiError(405, `method ${method} not allowed; use ${allowed}`);
  }
  return handler();
}
