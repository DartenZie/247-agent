import type { Database, Statement } from 'better-sqlite3';

import { ACTIVE_STATUSES, type JsonValue, type RunRecord, type RunStatus } from './types.js';

interface RunRow extends Omit<RunRecord, 'result'> {
  result: string | null;
  progress: string | null;
  config: string | null;
  wait_origin: string | null;
}

function rowToRun(row: unknown): RunRecord {
  // `progress`, `config` and `wait_origin` are internal, read through their accessors only.
  const { progress: _progress, config: _config, wait_origin: _origin, ...r } = row as RunRow;
  return { ...r, result: r.result === null ? null : (JSON.parse(r.result) as JsonValue) };
}

export interface NewRun {
  id: string;
  task: string;
  event_id: string;
  correlation_id: string;
  created_at: string;
}

export interface RunFilter {
  status?: RunStatus | undefined;
  task?: string | undefined;
  /** Capped at 1000; default 50. */
  limit?: number | undefined;
}

export interface RunPatch {
  /** Set once: the first attempt's start stays when a later attempt or a resume passes another. */
  started_at?: string;
  finished_at?: string;
  result?: JsonValue;
  /** `null` clears it; left out, it stays. */
  error?: string | null;
  attempt?: number;
}

export class RunStore {
  private readonly db: Database;
  /** `recent`'s queries: by neither, task, status, both; each reads an index in order. */
  private readonly recentStmts: Statement[];
  private readonly insertStmt: Statement;
  private readonly hasActiveStmt: Statement;
  private readonly byStatusStmt: Statement;
  private readonly byIdStmt: Statement;
  private readonly oldestStmt: Statement;
  private readonly lastSucceededStmt: Statement;
  private readonly byTaskEventStmt: Statement;
  private readonly byEventStmt: Statement;
  private readonly countsStmt: Statement;
  private readonly setStatusStmt: Statement;
  private readonly finishedBeforeStmt: Statement;
  private readonly deleteStmt: Statement;
  private readonly progressStmt: Statement;
  private readonly setProgressStmt: Statement;
  private readonly configStmt: Statement;
  private readonly waitOriginStmt: Statement;
  private readonly setWaitOriginStmt: Statement;
  private readonly setConfigStmt: Statement;
  private readonly activeByOriginStmt: Statement;
  private readonly activeByCorrelationStmt: Statement;
  private readonly clearWaitOriginStmt: Statement;

  constructor(db: Database) {
    this.db = db;
    this.recentStmts = [
      '',
      'WHERE task = @task ',
      'WHERE status = @status ',
      'WHERE task = @task AND status = @status ',
    ].map((where) =>
      db.prepare(`SELECT * FROM runs ${where}ORDER BY created_at DESC, id DESC LIMIT @limit`),
    );
    this.insertStmt = db.prepare(
      `INSERT OR IGNORE INTO runs (id, task, event_id, correlation_id, status, created_at)
       VALUES (@id, @task, @event_id, @correlation_id, 'queued', @created_at)`,
    );
    const active = ACTIVE_STATUSES.map((s) => `'${s}'`).join(',');
    this.hasActiveStmt = db.prepare(
      `SELECT 1 FROM runs WHERE task = ? AND status IN (${active}) LIMIT 1`,
    );
    this.byStatusStmt = db.prepare(
      'SELECT * FROM runs WHERE status = ? ORDER BY created_at, id LIMIT ?',
    );
    this.oldestStmt = db.prepare('SELECT MIN(created_at) AS created_at FROM runs WHERE status = ?');
    this.lastSucceededStmt = db.prepare(
      `SELECT task, MAX(finished_at) AS finished_at FROM runs
       WHERE status = 'succeeded' AND finished_at IS NOT NULL GROUP BY task`,
    );
    this.byIdStmt = db.prepare('SELECT * FROM runs WHERE id = ?');
    this.byTaskEventStmt = db.prepare('SELECT * FROM runs WHERE task = ? AND event_id = ?');
    this.countsStmt = db.prepare(
      'SELECT task, status, COUNT(*) AS n FROM runs GROUP BY task, status',
    );
    this.byEventStmt = db.prepare('SELECT * FROM runs WHERE event_id = ? ORDER BY created_at, id');
    this.setStatusStmt = db.prepare(
      `UPDATE runs SET status = @status,
         started_at  = COALESCE(started_at, @started_at),
         finished_at = COALESCE(@finished_at, finished_at),
         result      = COALESCE(@result, result),
         error       = CASE WHEN @clear_error THEN NULL ELSE COALESCE(@error, error) END,
         attempt     = COALESCE(@attempt, attempt)
       WHERE id = @id`,
    );
    this.finishedBeforeStmt = db.prepare(
      `SELECT id FROM runs WHERE status IN ('succeeded','failed','cancelled') AND finished_at < ?
       AND id NOT IN (SELECT run_id FROM llm_batches)
       ORDER BY finished_at LIMIT ?`,
    );
    this.deleteStmt = db.prepare('DELETE FROM runs WHERE id = ?');
    this.progressStmt = db.prepare('SELECT progress FROM runs WHERE id = ?');
    this.setProgressStmt = db.prepare('UPDATE runs SET progress = ? WHERE id = ?');
    this.configStmt = db.prepare('SELECT config FROM runs WHERE id = ?');
    this.waitOriginStmt = db.prepare('SELECT wait_origin FROM runs WHERE id = ?');
    this.setWaitOriginStmt = db.prepare(
      'UPDATE runs SET wait_origin = COALESCE(wait_origin, ?) WHERE id = ?',
    );
    this.clearWaitOriginStmt = db.prepare(
      'UPDATE runs SET wait_origin = NULL WHERE id = ? AND wait_origin = ?',
    );
    this.setConfigStmt = db.prepare('UPDATE runs SET config = ? WHERE id = ?');
    // Through runs_status_created: the active runs are few, whatever the history holds.
    this.activeByCorrelationStmt = db.prepare(
      `SELECT * FROM runs WHERE status IN (${active}) AND correlation_id = ?
       ORDER BY created_at, id`,
    );
    // Through runs_status_created: only active runs are read, each trigger by its key.
    this.activeByOriginStmt = db.prepare(
      `SELECT r.* FROM runs r JOIN events e ON e.id = r.event_id
       WHERE r.status IN (${active}) AND e.origin = ?
       ORDER BY r.created_at, r.id LIMIT ? OFFSET ?`,
    );
  }

  /**
   * Queued, running and waiting runs whose trigger carries `origin`, oldest first: what a
   * chat started and is still going. Reads the active runs only, never the history. Pages
   * with `offset`.
   */
  listActiveByOrigin(origin: string, limit = 50, offset = 0): RunRecord[] {
    return this.activeByOriginStmt.all(origin, limit, offset).map(rowToRun);
  }

  /**
   * Queued, running and waiting runs with `correlationId`, oldest first: the runs an answer
   * to a question asked under it may resume. Reads the active runs only.
   */
  listActiveByCorrelation(correlationId: string): RunRecord[] {
    return this.activeByCorrelationStmt.all(correlationId).map(rowToRun);
  }

  /** Inserts a `queued` run. Returns false when `(task, event_id)` already has one. */
  insertQueued(run: NewRun): boolean {
    return this.insertStmt.run(run).changes === 1;
  }

  /** True when the task has a run in `queued`, `running` or `waiting`. */
  hasActive(task: string): boolean {
    return this.hasActiveStmt.get(task) !== undefined;
  }

  /** `created_at` of the oldest run in `status`, or `undefined` when there is none. */
  oldestCreatedAt(status: RunStatus): string | undefined {
    const row = this.oldestStmt.get(status) as { created_at: string | null };
    return row.created_at ?? undefined;
  }

  /** The newest `finished_at` of a succeeded run, per task that has one. */
  lastSucceeded(): { task: string; finished_at: string }[] {
    return this.lastSucceededStmt.all() as { task: string; finished_at: string }[];
  }

  listByStatus(status: RunStatus, limit = 1000): RunRecord[] {
    return this.byStatusStmt.all(status, limit).map(rowToRun);
  }

  /** Newest first, for the API and CLI. */
  list(filter: RunFilter = {}): RunRecord[] {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (filter.status !== undefined) {
      where.push('status = ?');
      params.push(filter.status);
    }
    if (filter.task !== undefined) {
      where.push('task = ?');
      params.push(filter.task);
    }
    const clause = where.length === 0 ? '' : `WHERE ${where.join(' AND ')} `;
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 1000);
    return this.db
      .prepare(`SELECT * FROM runs ${clause}ORDER BY created_at DESC, id DESC LIMIT ?`)
      .all(...params, limit)
      .map(rowToRun);
  }

  /**
   * The newest `limit` runs (capped at 100), newest first: of every task (`tasks`
   * undefined) or of the tasks named, in any status or in those named. Each (task, status)
   * pair is one query that reads an index in order and stops at `limit`, so the cost is
   * bounded by the pairs, not by how many runs the store holds.
   */
  recent(filter: {
    tasks?: readonly string[] | undefined;
    statuses?: readonly RunStatus[] | undefined;
    limit: number;
  }): RunRecord[] {
    const limit = Math.min(Math.max(filter.limit, 1), 100);
    const tasks: (string | undefined)[] =
      filter.tasks === undefined ? [undefined] : [...new Set(filter.tasks)];
    const statuses: (RunStatus | undefined)[] =
      filter.statuses === undefined ? [undefined] : [...new Set(filter.statuses)];
    const rows: RunRecord[] = [];
    for (const task of tasks) {
      for (const status of statuses) {
        const stmt =
          this.recentStmts[(task === undefined ? 0 : 1) + (status === undefined ? 0 : 2)];
        rows.push(...(stmt?.all({ task, status, limit }) ?? []).map(rowToRun));
      }
    }
    return rows
      .sort((a, b) =>
        a.created_at === b.created_at
          ? a.id < b.id
            ? 1
            : -1
          : a.created_at < b.created_at
            ? 1
            : -1,
      )
      .slice(0, limit);
  }

  getById(id: string): RunRecord | undefined {
    const row: unknown = this.byIdStmt.get(id);
    return row === undefined ? undefined : rowToRun(row);
  }

  getByTaskAndEvent(task: string, eventId: string): RunRecord | undefined {
    const row: unknown = this.byTaskEventStmt.get(task, eventId);
    return row === undefined ? undefined : rowToRun(row);
  }

  /** How many runs each task has, per status, for `oa tasks ls`. */
  countsByTask(): Map<string, Partial<Record<RunStatus, number>>> {
    const out = new Map<string, Partial<Record<RunStatus, number>>>();
    for (const row of this.countsStmt.all() as { task: string; status: RunStatus; n: number }[]) {
      const counts = out.get(row.task) ?? {};
      counts[row.status] = row.n;
      out.set(row.task, counts);
    }
    return out;
  }

  /** The runs an event started, oldest first. */
  listByEvent(eventId: string): RunRecord[] {
    return this.byEventStmt.all(eventId).map(rowToRun);
  }

  /** What an earlier attempt of the run saved with `setProgress`; `undefined` when nothing. */
  progress(id: string): JsonValue | undefined {
    const row = this.progressStmt.get(id) as { progress: string | null } | undefined;
    return row?.progress == null ? undefined : (JSON.parse(row.progress) as JsonValue);
  }

  /** Records how far the run's action got; `null` clears it. */
  setProgress(id: string, progress: JsonValue | null): void {
    this.setProgressStmt.run(progress === null ? null : JSON.stringify(progress), id);
  }

  /** The task definition the run was pinned to with `setConfig`; `undefined` when none. */
  config(id: string): unknown {
    const row = this.configStmt.get(id) as { config: string | null } | undefined;
    return row?.config == null ? undefined : (JSON.parse(row.config) as unknown);
  }

  /**
   * The origin of the first event with one that ended a wait of the run
   * (`setWaitOrigin`); `undefined` when none did.
   */
  waitOrigin(id: string): string | undefined {
    const row = this.waitOriginStmt.get(id) as { wait_origin: string | null } | undefined;
    return row?.wait_origin ?? undefined;
  }

  /** Records the origin of an event that ended a wait of the run; the first one stays. */
  setWaitOrigin(id: string, origin: string): void {
    this.setWaitOriginStmt.run(origin, id);
  }

  /**
   * Takes back an origin `setWaitOrigin` recorded ahead of an event that never came: only
   * while the run still holds `origin`.
   */
  clearWaitOrigin(id: string, origin: string): void {
    this.clearWaitOriginStmt.run(id, origin);
  }

  /** Pins the task definition the run runs under; `null` clears it. */
  setConfig(id: string, config: object | null): void {
    this.setConfigStmt.run(config === null ? null : JSON.stringify(config), id);
  }

  /**
   * Retention: ids of runs in a terminal status finished before `beforeIso`, oldest first.
   * A run with a batch still in flight stays: its ledger row is yet to be written.
   */
  listFinishedBefore(beforeIso: string, limit: number): string[] {
    return this.finishedBeforeStmt.all(beforeIso, limit).map((row) => (row as { id: string }).id);
  }

  /** Retention: removes the runs (callers delete their ledger rows and waits first). */
  deleteByIds(ids: readonly string[]): number {
    let n = 0;
    for (const id of ids) {
      n += this.deleteStmt.run(id).changes;
    }
    return n;
  }

  /** Executor seam: transitions status and fills in timestamps/result as they become known. */
  setStatus(id: string, status: RunStatus, patch: RunPatch = {}): void {
    this.setStatusStmt.run({
      id,
      status,
      started_at: patch.started_at ?? null,
      finished_at: patch.finished_at ?? null,
      result: patch.result === undefined ? null : JSON.stringify(patch.result),
      error: patch.error ?? null,
      clear_error: patch.error === null ? 1 : 0,
      attempt: patch.attempt ?? null,
    });
  }
}
