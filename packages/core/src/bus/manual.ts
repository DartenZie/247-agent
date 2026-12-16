import { applyParams, type ParamIssue } from '../config/params.js';
import type { EventRecord, JsonValue, RunRecord } from '../store/types.js';
import type { Store } from '../store/store.js';
import type { EventBus } from './bus.js';
import { MANUAL_RUN, type CompiledConfig } from './matcher.js';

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

/**
 * The `manual.run` is a child of an event whose chain is past `limits.max_event_depth`
 * (`depth`) or has started `limits.max_runs_per_chain` runs (`chain_runs`): the dispatcher
 * dropped it, and `loop.detected` reports the chain.
 */
export class ChainLimitError extends Error {
  constructor(
    readonly task: string,
    readonly reason: 'depth' | 'chain_runs',
    detail: string,
  ) {
    super(`task "${task}" was not started: ${detail}`);
    this.name = 'ChainLimitError';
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
 * `chain.dedup_key` returns the run of the first call, before any other check, so a retry
 * after a pause or a reload still gets it. The dispatcher applies `chat: false` and the
 * chain limits as to any event: a vetoed task gets no run and a `chat.refused`, and this
 * throws `TaskVetoedError`; a chain past its limits throws `ChainLimitError`.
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
  // A retried call returns what the first one did, whatever changed since (a pause, a reload).
  if (chain?.dedup_key !== undefined) {
    const earlier = store.events.getByDedupKey(chain.dedup_key);
    if (earlier !== undefined) {
      return settle(bus, store, taskName, earlier, chain.dedup_key);
    }
  }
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
  if (published.status === 'inserted') {
    return settle(bus, store, taskName, published.event, undefined);
  }
  const earlier = store.events.getByDedupKey(published.dedup_key);
  if (earlier === undefined) {
    throw new Error(`dedup key "${published.dedup_key}" names no event`); // retention raced us
  }
  return settle(bus, store, taskName, earlier, published.dedup_key);
}

/**
 * Dispatches the `manual.run` and returns the run it started for the task. Without one,
 * throws why, as the dispatcher explains it: `TaskVetoedError` (and a `chat.refused` was
 * published), `TaskPausedError`, or `ChainLimitError` when the parent's chain is past
 * `limits.max_event_depth` or `limits.max_runs_per_chain`.
 */
function settle(
  bus: EventBus,
  store: Store,
  taskName: string,
  event: EventRecord,
  dedupKey: string | undefined,
): { event_id: string; run: RunRecord } {
  const p = event.payload;
  const named = p !== null && typeof p === 'object' && !Array.isArray(p) ? p.task : undefined;
  if (event.type !== MANUAL_RUN || named !== taskName) {
    throw new Error(`dedup key "${String(dedupKey)}" belongs to another event`);
  }
  bus.dispatcher.drain();
  const run = store.runs.getByTaskAndEvent(taskName, event.id);
  if (run !== undefined) {
    return { event_id: event.id, run };
  }
  const match = bus.dispatcher.explain(event).tasks.find((t) => t.task === taskName);
  switch (match?.reason) {
    case 'chat_veto':
      throw new TaskVetoedError(taskName);
    case 'paused':
      throw new TaskPausedError(taskName);
    case 'depth':
    case 'chain_runs':
      throw new ChainLimitError(taskName, match.reason, match.detail ?? '');
    default:
      if (match === undefined) {
        throw new UnknownTaskError(taskName); // a reload removed it before the first call ran
      }
      throw new Error(`run for task "${taskName}" was not queued`);
  }
}
