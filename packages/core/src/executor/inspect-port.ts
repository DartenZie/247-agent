import { isChatTask } from '../bus/origin.js';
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
  /** The event types the active configuration gives a display name, in config order. */
  eventNames(): { type: string; display_name: string }[];
  /**
   * The newest runs, newest first: of every task (`tasks` undefined) or of those named, in
   * any status or in those named; `limit` is capped at 100. Bounded by the (task, status)
   * pairs asked for, whatever the store holds (`RunStore.recent`).
   */
  runs(filter: {
    tasks?: readonly string[] | undefined;
    statuses?: readonly RunStatus[] | undefined;
    limit: number;
  }): RunRecord[];
  /** One run with what explains it; undefined when the store has no such run. */
  run(id: string): RunDetail | undefined;
}

export interface InspectTask {
  name: string;
  /** What people call it; null when the configuration gives no `display_name`. */
  display_name: string | null;
  description: string | null;
  trigger: 'cron' | 'event' | 'manual';
  paused: boolean;
  /** A `chat` task: its runs hold a conversation's text. */
  chat: boolean;
  /** Cron: the schedule and when it fires next. */
  schedule: string | null;
  next_fire: string | null;
  /** Event: the types or patterns the trigger names. */
  types: string[] | null;
}

export interface RunDetail {
  run: RunRecord;
  /** Oldest first, each with its error and output tail. */
  attempts: AttemptRecord[];
  /** What the run waits for, while it is `waiting`. */
  wait: WaitRecord | undefined;
  /** The event that started it; undefined when retention removed it. */
  trigger: EventRecord | undefined;
  /**
   * A run of a `chat` task, by the task's current definition, else the one the run was
   * pinned to; a run of a removed task with no pinned definition counts as one too, since
   * whether it holds a conversation's text cannot be told.
   */
  chat: boolean;
}

function chatRun(run: RunRecord, config: CompiledConfig, pinned?: unknown): boolean {
  const task = config.byName.get(run.task);
  if (task !== undefined) {
    return isChatTask(task.config);
  }
  if (pinned === undefined) {
    return true;
  }
  const action: unknown =
    pinned !== null && typeof pinned === 'object' ? (pinned as { action?: unknown }).action : null;
  return (
    action !== null && typeof action === 'object' && (action as { kind?: unknown }).kind === 'chat'
  );
}

/**
 * The port over the store and the configuration current at each call (a reload changes
 * it). `nextFire` is the cron scheduler's next tick of a task.
 */
export function bindInspect(
  store: Store,
  config: () => CompiledConfig,
  nextFire: (task: string) => Date | null = () => null,
): InspectPort {
  return {
    tasks: () =>
      config().tasks.map((t) => {
        const trigger = t.config.trigger;
        return {
          name: t.name,
          display_name: t.config.display_name ?? null,
          description: t.config.description ?? null,
          trigger: t.kind,
          paused: store.pauses.pausedAt(t.name) !== undefined,
          chat: isChatTask(t.config),
          schedule: trigger.kind === 'cron' ? trigger.schedule : null,
          next_fire: trigger.kind === 'cron' ? (nextFire(t.name)?.toISOString() ?? null) : null,
          types: trigger.kind === 'event' ? [...trigger.type] : null,
        };
      }),
    eventNames: () => (config().eventNames ?? []).map((e) => ({ ...e })),
    runs: (filter) => store.runs.recent(filter),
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
        chat: chatRun(run, config(), store.runs.config(run.id)),
      };
    },
  };
}
