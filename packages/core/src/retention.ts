import {
  listWorkspaces,
  removeWorkspaceDir,
  unpushedCommits,
  type WorkspaceEntry,
} from './actions/agent-workspace.js';
import type { EventBus } from './bus/bus.js';
import { RETENTION_WORKSPACE_KEPT } from './bus/matcher.js';
import type { Clock } from './clock.js';
import type { RetentionPolicy } from './config/retention.js';
import { errorMessage } from './errors.js';
import type { Logger } from './log.js';
import { Metrics } from './metrics.js';
import { purgeStore, type PurgeCounts } from './store/retention.js';
import type { Store } from './store/store.js';
import { ACTIVE_STATUSES } from './store/types.js';

/** The longest delay `setTimeout`/`setInterval` accept (2^31 - 1 ms). */
const MAX_TIMER_MS = 2 ** 31 - 1;

export interface RetentionOptions {
  store: Store;
  /** Publishes `retention.workspace_kept` for a kept worktree. */
  bus: EventBus;
  clock: Clock;
  log: Logger;
  policy: RetentionPolicy;
  /** `<work_dir>` of agent runs; without it no workspace is swept. */
  workDir?: string | undefined;
  /** The environment for the git that detaches a swept worktree (`ctx.childEnv`). */
  env: Readonly<Record<string, string>>;
  metrics?: Metrics | undefined;
}

export interface RetentionReport extends PurgeCounts {
  workspaces: number;
  duration_ms: number;
}

/**
 * The retention pass (docs/internal/config.md, `retention:`): once at start and then every
 * `interval`, delete what the policy says is old: finished runs with their ledger rows,
 * stale ledger rows, conversation entries, dispatched events nothing references, and `work/<run_id>` directories
 * of runs finished long enough ago (or of no run at all). Workspaces of runs still queued,
 * running or waiting are never touched, nor is a git worktree whose branch holds a commit
 * not pushed yet; such a worktree is published once as `retention.workspace_kept`. Errors
 * are logged, counted and retried next time.
 */
export class RetentionJob {
  private readonly store: Store;
  private readonly bus: EventBus;
  private readonly clock: Clock;
  private readonly log: Logger;
  private readonly metrics: Metrics;
  private policy: RetentionPolicy;
  private workDir: string | undefined;
  private readonly env: Readonly<Record<string, string>>;
  private timer: NodeJS.Timeout | undefined;
  private inFlight: Promise<RetentionReport | undefined> | undefined;
  private stopped = true;

  constructor(opts: RetentionOptions) {
    this.store = opts.store;
    this.bus = opts.bus;
    this.clock = opts.clock;
    this.log = opts.log;
    this.metrics = opts.metrics ?? new Metrics();
    this.policy = opts.policy;
    this.workDir = opts.workDir;
    this.env = opts.env;
  }

  /** Arms the timer and runs a first pass in the background. */
  start(): void {
    this.stopped = false;
    this.arm();
    void this.run();
  }

  /**
   * A new policy (reload): a pass is not forced, and the timer is re-armed only when the
   * interval changed, so frequent reloads never keep postponing the next pass.
   */
  configure(policy: RetentionPolicy, workDir: string | undefined): void {
    const rearm = policy.intervalMs !== this.policy.intervalMs;
    this.policy = policy;
    this.workDir = workDir;
    if (rearm && !this.stopped) {
      this.arm();
    }
  }

  /** Disarms the timer and waits for a pass in flight. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    await this.inFlight;
  }

  /** One pass now; a pass already running is awaited instead. Never throws. */
  run(): Promise<RetentionReport | undefined> {
    this.inFlight ??= this.runOnce().finally(() => {
      this.inFlight = undefined;
    });
    return this.inFlight;
  }

  private arm(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
    }
    // Node fires a longer delay after 1 ms; cap it at the ~24.8 days a timer can hold.
    this.timer = setInterval(
      () => {
        void this.run();
      },
      Math.min(this.policy.intervalMs, MAX_TIMER_MS),
    );
    this.timer.unref();
  }

  private async runOnce(): Promise<RetentionReport | undefined> {
    const startedAt = Date.now();
    try {
      const now = this.clock.now();
      const counts = await purgeStore(this.store, now, this.policy);
      const workspaces = await this.sweepWorkspaces(now);
      const report: RetentionReport = {
        ...counts,
        workspaces,
        duration_ms: Date.now() - startedAt,
      };
      this.metrics.retentionDeleted.inc({ kind: 'runs' }, counts.runs);
      this.metrics.retentionDeleted.inc({ kind: 'ledger' }, counts.ledger);
      this.metrics.retentionDeleted.inc({ kind: 'transcripts' }, counts.transcripts);
      this.metrics.retentionDeleted.inc({ kind: 'events' }, counts.events);
      this.metrics.retentionDeleted.inc({ kind: 'conversations' }, counts.conversations);
      this.metrics.retentionDeleted.inc({ kind: 'workspaces' }, workspaces);
      this.metrics.retentionRuns.inc({ result: 'ok' });
      this.metrics.retentionLastSuccess.set(undefined, Math.floor(now.getTime() / 1000));
      const deleted =
        counts.runs +
        counts.ledger +
        counts.transcripts +
        counts.events +
        counts.conversations +
        workspaces;
      const level = deleted > 0 ? 'info' : 'debug';
      this.log[level]('retention.purged', { ...report });
      return report;
    } catch (err) {
      this.metrics.retentionRuns.inc({ result: 'failed' });
      this.log.error('retention.failed', {
        error: errorMessage(err),
        duration_ms: Date.now() - startedAt,
      });
      return undefined;
    }
  }

  /**
   * A directory goes when its run finished before the cutoff, or when it has no run at all
   * and was last modified before the cutoff (its run was purged, or a crash left it).
   */
  private async sweepWorkspaces(now: Date): Promise<number> {
    const ms = this.policy.workspacesMs;
    if (ms === undefined || this.workDir === undefined) {
      return 0;
    }
    const cutoff = now.getTime() - ms;
    let removed = 0;
    let kept = 0;
    for (const entry of listWorkspaces(this.workDir)) {
      if (!this.stale(entry, cutoff)) {
        continue;
      }
      // A later run may still push the change from here (docs/examples/website-updates.yaml).
      // When git cannot tell, keeping the directory is the side that loses nothing.
      const unpushed = await unpushedCommits(entry, this.env);
      if (unpushed !== 0) {
        kept++;
        const details = {
          run_id: entry.runId,
          path: entry.path,
          reason: unpushed === undefined ? 'unknown' : 'unpushed',
          ...(unpushed === undefined ? {} : { commits: unpushed }),
        };
        this.log.warn(RETENTION_WORKSPACE_KEPT, details);
        // Once per worktree, so every pass does not repeat it to whoever is notified. A
        // failed publish is retried next pass and must not stop the sweep of the others.
        try {
          this.bus.publish({
            type: RETENTION_WORKSPACE_KEPT,
            source: 'core',
            dedup_key: `${RETENTION_WORKSPACE_KEPT}:${entry.runId}`,
            payload: { ...details, task: this.store.runs.getById(entry.runId)?.task ?? null },
          });
        } catch (err) {
          this.log.error('retention.publish_failed', {
            run_id: entry.runId,
            error: errorMessage(err),
          });
        }
        continue;
      }
      await removeWorkspaceDir(entry, this.env);
      removed++;
      this.log.info('retention.workspace_removed', { run_id: entry.runId, path: entry.path });
    }
    this.metrics.retentionWorkspacesKept.set(undefined, kept);
    return removed;
  }

  private stale(entry: WorkspaceEntry, cutoff: number): boolean {
    const run = this.store.runs.getById(entry.runId);
    if (run === undefined) {
      return entry.mtime.getTime() < cutoff;
    }
    if ((ACTIVE_STATUSES as readonly string[]).includes(run.status)) {
      return false;
    }
    const finished = run.finished_at === null ? entry.mtime.getTime() : Date.parse(run.finished_at);
    return finished < cutoff;
  }
}
