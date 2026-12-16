import { applyParams, type ParamIssue } from '../config/params.js';
import type { EventRecord, JsonValue, RunRecord } from '../store/types.js';
import type { Store } from '../store/store.js';
import type { EventBus } from './bus.js';
import { MANUAL_RUN, type CompiledConfig } from './matcher.js';
import { chatVetoes } from './origin.js';

export interface ManualInput {
  /** Type of the event the action should see as its trigger; defaults to `manual.input`. */
  type?: string | undefined;
  payload?: JsonValue | undefined;
  correlation_id?: string | undefined;
}

/**
 * What the core adds when it runs a task on behalf of a run, such as a `chat` tool call
 * (#311). Never taken from the API: `oa run` and `POST /v1/runs` publish a root event.
 */
export interface ManualChain {
  /** The event the `manual.run` is a child of: its correlation, depth and origin carry over. */
  parent_id?: string | undefined;
  /** The origin to publish with (`chatOrigin(task)`); without it the parent's applies. */
  origin?: string | undefined;
  /** A second call with the same key returns the first call's run and publishes nothing. */
  dedup_key?: string | undefined;
}

/** The `manual.run` has a chat origin and the task sets `chat: false`. */
export class TaskVetoedError extends Error {
  constructor(readonly task: string) {
    super(`task "${task}" sets chat: false: it cannot be started from chat`);
    this.name = 'TaskVetoedError';
  }
}

export class UnknownTaskError extends Error {
  constructor(readonly task: string) {
    super(`unknown task "${task}"`);
    this.name = 'UnknownTaskError';
  }
}

/** The input of a manual run does not fit the params the task declares. */
export class InvalidParamsError extends Error {
  constructor(
    readonly task: string,
    readonly issues: ParamIssue[],
  ) {
    super(`invalid params for task "${task}"`);
    this.name = 'InvalidParamsError';
  }
}

export class TaskPausedError extends Error {
  constructor(readonly task: string) {
    super(`task "${task}" is paused: resume it with oa tasks resume ${task}`);
    this.name = 'TaskPausedError';
  }
}

/**
 * `oa run <task>`: publishes a `manual.run` event for the task and dispatches it
 * synchronously. Works for any task regardless of its trigger kind; filters and cron
 * overlap-skip do not apply; a paused task is refused (`TaskPausedError`), and so is input
 * that does not fit a manual trigger's `params` (`InvalidParamsError`), whose defaults
 * are filled in otherwise. Without a `chain` never deduplicated: every call is a new run.
 *
 * With a `chain` the event is a child of `chain.parent_id` and carries an origin; a repeated
 * `chain.dedup_key` returns the run of the first call. The dispatcher applies `chat: false`
 * as to any event: a vetoed task gets no run and a `chat.refused`, and this throws
 * `TaskVetoedError`.
 *
 * Executor rule: for a `manual.run` trigger event the action context's `event` is
 * `payload.event` when present, otherwise the `manual.run` event itself.
 */
export function runTaskManually(
  bus: EventBus,
  store: Store,
  config: CompiledConfig,
  taskName: string,
  input?: ManualInput,
  chain?: ManualChain,
): { event_id: string; run: RunRecord } {
  const task = config.byName.get(taskName);
  if (task === undefined) {
    throw new UnknownTaskError(taskName);
  }
  if (store.pauses.pausedAt(taskName) !== undefined) {
    throw new TaskPausedError(taskName);
  }
  let event: { type: string; payload: JsonValue } | null =
    input === undefined
      ? null
      : { type: input.type ?? 'manual.input', payload: input.payload ?? null };
  const trigger = task.config.trigger;
  if (trigger.kind === 'manual' && trigger.params !== undefined) {
    const checked = applyParams(trigger.params, input?.payload);
    if (!checked.ok) {
      throw new InvalidParamsError(taskName, checked.issues);
    }
    event = { type: input?.type ?? 'manual.input', payload: checked.payload };
  }
  const published = bus.publish({
    type: MANUAL_RUN,
    source: 'manual',
    correlation_id: input?.correlation_id,
    parent_id: chain?.parent_id,
    origin: chain?.origin,
    dedup_key: chain?.dedup_key,
    payload: {
      task: taskName,
      event,
    },
  });
  let runEvent: EventRecord | undefined;
  if (published.status === 'inserted') {
    runEvent = published.event;
  } else {
    runEvent = store.events.getByDedupKey(published.dedup_key);
    const p = runEvent?.payload;
    const named = p !== null && typeof p === 'object' && !Array.isArray(p) ? p.task : undefined;
    if (runEvent?.type !== MANUAL_RUN || named !== taskName) {
      throw new Error(`dedup key "${published.dedup_key}" belongs to another event`);
    }
  }
  bus.dispatcher.drain();
  const run = store.runs.getByTaskAndEvent(taskName, runEvent.id);
  if (run === undefined) {
    if (chatVetoes(task.config, runEvent)) {
      throw new TaskVetoedError(taskName);
    }
    // Unreachable otherwise: every task matches its manual.run, and a pause is checked above.
    throw new Error(`run for task "${taskName}" was not queued`);
  }
  return { event_id: runEvent.id, run };
}
