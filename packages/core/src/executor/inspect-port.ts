import type { CompiledConfig } from '../bus/matcher.js';
import type { AttemptRecord } from '../store/attempts.js';
import type { Store } from '../store/store.js';
import type { EventRecord, RunRecord, RunStatus } from '../store/types.js';
import type { WaitRecord } from '../store/waits.js';

/**
 * `ctx.inspect` (docs/internal/chat-action.md, "Read tools"): the configured tasks and the
 * runs the store holds, as `oa tasks` and `oa runs` show them, read-only. It hides nothing:
 * a caller that may show only some tasks (a `chat` action's `inspect`) filters by task
 * name itself, before anything reaches the model.
 */
export interface InspectPort {
  /** The tasks of the active configuration, in config order. */
  tasks(): InspectTask[];
  /** Runs of the named tasks, newest first; `limit` is capped at 100. */
  runs(filter: {
    tasks: readonly string[];
    status?: RunStatus | undefined;
    limit: number;
  }): RunRecord[];
  /** One run with what explains it; undefined when the store has no such run. */
  run(id: string): RunDetail | undefined;
}

export interface InspectTask {
  name: string;
  description: string | null;
  trigger: 'cron' | 'event' | 'manual';
  paused: boolean;
}

export interface RunDetail {
  run: RunRecord;
  /** Oldest first, each with its error and output tail. */
  attempts: AttemptRecord[];
  /** What the run waits for, while it is `waiting`. */
  wait: WaitRecord | undefined;
  /** The event that started it; undefined when retention removed it. */
  trigger: EventRecord | undefined;
}

/** The port over the store and the configuration current at each call (a reload changes it). */
export function bindInspect(store: Store, config: () => CompiledConfig): InspectPort {
  return {
    tasks: () =>
      config().tasks.map((t) => ({
        name: t.name,
        description: t.config.description ?? null,
        trigger: t.kind,
        paused: store.pauses.pausedAt(t.name) !== undefined,
      })),
    runs: (filter) =>
      filter.tasks.length === 0
        ? []
        : store.runs.list({
            tasks: filter.tasks,
            status: filter.status,
            limit: Math.min(Math.max(filter.limit, 1), 100),
          }),
    run: (id) => {
      const run = store.runs.getById(id);
      if (run === undefined) {
        return undefined;
      }
      const wait = run.status === 'waiting' ? store.waits.get(run.id) : undefined;
      return {
        run,
        attempts: store.attempts.listByRun(run.id),
        wait: wait?.outcome === null ? wait : undefined,
        trigger: store.events.getById(run.event_id),
      };
    },
  };
}
