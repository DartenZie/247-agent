import type { Database, Statement } from 'better-sqlite3';

/** How a row's `usd` was determined (docs/internal/model-actions.md): no call goes unpriced silently. */
export type PricedBy = 'table' | 'provider' | 'unpriced' | 'estimate';

export interface LedgerEntry {
  id: number;
  run_id: string;
  task: string;
  provider: string;
  model: string;
  in_tok: number;
  out_tok: number;
  cache_read: number;
  cache_write: number;
  usd: number;
  priced_by: PricedBy;
  ts: string;
}

export type NewLedgerEntry = Omit<LedgerEntry, 'id'>;

export type CostGroup = 'task' | 'model' | 'provider' | 'day';

/** One line of `oa cost --by <group>`. */
export interface CostRow {
  key: string;
  calls: number;
  in_tok: number;
  out_tok: number;
  cache_read: number;
  cache_write: number;
  usd: number;
  /** How many of the group's calls each source priced; `unpriced` calls count as $0 in `usd`. */
  priced_by: Record<PricedBy, number>;
}

const PRICED_BY_ORDER: Record<PricedBy, number> = {
  table: 0,
  provider: 1,
  estimate: 2,
  unpriced: 3,
};

/** Every pricing source, in the order `oa cost` lists them; the record keeps it exhaustive. */
export const PRICED_BY = Object.keys(PRICED_BY_ORDER) as readonly PricedBy[];

type CostRowSql = Omit<CostRow, 'priced_by'> & Record<`priced_${PricedBy}`, number>;

const GROUP_EXPR: Record<CostGroup, string> = {
  task: 'task',
  model: 'model',
  provider: 'provider',
  day: 'substr(ts, 1, 10)',
};

/**
 * The cost ledger (docs/internal/model-actions.md): one row per model call. Budgets are derived from it
 * (`sumSince` for the daily cap, `sumForTaskSince` for a task's daily cap, `sumForRun` for a
 * run's `max_usd`), so a restart loses nothing.
 */
export class LedgerStore {
  private readonly insertStmt: Statement;
  private readonly sumSinceStmt: Statement;
  private readonly sumForRunStmt: Statement;
  private readonly sumForTaskSinceStmt: Statement;
  private readonly listByRunStmt: Statement;
  private readonly summaryStmts: Record<CostGroup, Statement>;
  private readonly deleteForRunStmt: Statement;
  private readonly deleteBeforeStmt: Statement;

  constructor(db: Database) {
    this.insertStmt = db.prepare(
      `INSERT INTO ledger (run_id, task, provider, model, in_tok, out_tok, cache_read, cache_write, usd, priced_by, ts)
       VALUES (@run_id, @task, @provider, @model, @in_tok, @out_tok, @cache_read, @cache_write, @usd, @priced_by, @ts)`,
    );
    this.sumSinceStmt = db.prepare('SELECT COALESCE(SUM(usd), 0) AS usd FROM ledger WHERE ts >= ?');
    this.sumForRunStmt = db.prepare(
      'SELECT COALESCE(SUM(usd), 0) AS usd FROM ledger WHERE run_id = ?',
    );
    this.sumForTaskSinceStmt = db.prepare(
      'SELECT COALESCE(SUM(usd), 0) AS usd FROM ledger WHERE task = ? AND ts >= ?',
    );
    this.listByRunStmt = db.prepare('SELECT * FROM ledger WHERE run_id = ? ORDER BY id');
    this.deleteForRunStmt = db.prepare('DELETE FROM ledger WHERE run_id = ?');
    // Never a row of a run still in flight: its `max_usd` check sums them.
    this.deleteBeforeStmt = db.prepare(
      `DELETE FROM ledger WHERE id IN (
         SELECT id FROM ledger WHERE ts < ?
         AND run_id NOT IN (SELECT id FROM runs WHERE status IN ('queued','running','waiting'))
         LIMIT ?)`,
    );
    const summary = (group: CostGroup): Statement =>
      db.prepare(
        `SELECT ${GROUP_EXPR[group]} AS key, COUNT(*) AS calls, SUM(in_tok) AS in_tok,
                SUM(out_tok) AS out_tok, SUM(cache_read) AS cache_read,
                SUM(cache_write) AS cache_write, SUM(usd) AS usd,
                ${PRICED_BY.map((p) => `SUM(priced_by = '${p}') AS priced_${p}`).join(', ')}
         FROM ledger WHERE ts >= ? GROUP BY 1 ORDER BY usd DESC, key`,
      );
    this.summaryStmts = {
      task: summary('task'),
      model: summary('model'),
      provider: summary('provider'),
      day: summary('day'),
    };
  }

  /** Returns the new row id. */
  insert(entry: NewLedgerEntry): number {
    return Number(this.insertStmt.run(entry).lastInsertRowid);
  }

  /** Total USD of rows with `ts >= since` (an ISO timestamp). */
  sumSince(since: string): number {
    return (this.sumSinceStmt.get(since) as { usd: number }).usd;
  }

  sumForRun(runId: string): number {
    return (this.sumForRunStmt.get(runId) as { usd: number }).usd;
  }

  /** A task's spend since `since` (its daily cap). */
  sumForTaskSince(task: string, since: string): number {
    return (this.sumForTaskSinceStmt.get(task, since) as { usd: number }).usd;
  }

  listByRun(runId: string): LedgerEntry[] {
    return this.listByRunStmt.all(runId) as LedgerEntry[];
  }

  /** Retention: removes the rows of the given runs (before the runs themselves). */
  deleteForRuns(runIds: readonly string[]): number {
    let n = 0;
    for (const id of runIds) {
      n += this.deleteForRunStmt.run(id).changes;
    }
    return n;
  }

  /**
   * Retention: removes up to `limit` rows older than `beforeIso` whose run is finished
   * (kept or not). Returns how many went; fewer than `limit` means none are left.
   */
  deleteBefore(beforeIso: string, limit: number): number {
    return this.deleteBeforeStmt.run(beforeIso, limit).changes;
  }

  /** Totals grouped by `by` for rows with `ts >= since`, most expensive first. */
  summary(opts: { since: string; by: CostGroup }): CostRow[] {
    return (this.summaryStmts[opts.by].all(opts.since) as CostRowSql[]).map(
      ({ priced_table, priced_provider, priced_estimate, priced_unpriced, ...sums }) => ({
        ...sums,
        priced_by: {
          table: priced_table,
          provider: priced_provider,
          estimate: priced_estimate,
          unpriced: priced_unpriced,
        },
      }),
    );
  }
}
