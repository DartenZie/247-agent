/**
 * The port through which a `chat` run acts: start a task, publish an event, cancel a run
 * (docs/internal/chat-action.md, "Acting"). It is bound to one run of one `chat` task and
 * enforces, on every call and whatever the caller passes, what the configuration allows:
 * only a turn a person's message opened acts, only on what the action lists, never on a
 * chat task or a vetoed one, always with the chat's origin as a child of the turn's
 * trigger and under the caller's dedup key. The tools are a convenience over it, not the
 * boundary.
 */
import type { ChatActionConfig } from '../actions/chat.js';
import {
  chatEmitVerdict,
  chatStartVerdict,
  listsTask,
  notAllowedMessage,
  type ChatStartVerdict,
} from '../actions/chat-allow.js';
import type { TaskConfig } from '../config/schema.js';
import { isPersonSource } from '../store/conversations.js';
import type { Store } from '../store/store.js';
import {
  ACTIVE_STATUSES,
  type EventRecord,
  type JsonValue,
  type RunRecord,
} from '../store/types.js';
import type { EventBus } from './bus.js';
import {
  ChainLimitError,
  InvalidParamsError,
  runTaskManually,
  TaskPausedError,
  TaskVetoedError,
  UnknownTaskError,
} from './manual.js';
import { compileTask, taskSource, type CompiledConfig } from './matcher.js';
import { chatLoopReason } from './chat-loop.js';
import { chatOrigin, isChatTask, runVetoesChat } from './origin.js';

/** Why the port refused to act; the message says it so the model can explain it. */
export type ChatActRefusal =
  | 'not_user_turn'
  | 'not_allowed'
  | 'chat_task'
  | 'vetoed'
  | 'paused'
  | 'chain_limit'
  | 'invalid_params'
  | 'invalid_type'
  | 'core_type'
  | 'not_active';

export class ChatActError extends Error {
  constructor(
    readonly reason: ChatActRefusal,
    message: string,
  ) {
    super(message);
    this.name = 'ChatActError';
  }
}

/** A task chat may start, as the system text lists it. */
export interface StartableTask {
  name: string;
  /** The manual trigger's params, as declared; absent when it declares none. */
  params?: JsonValue | undefined;
}

/** What an event published from chat did when it was dispatched. */
export interface ChatEmitOutcome {
  event_id: string;
  type: string;
  /** Runs it started. */
  started: { task: string; run_id: string }[];
  /** Tasks whose trigger matched and that it did not start, with why (`chat_veto`, `paused`, …). */
  skipped: { task: string; reason: string }[];
  /** Runs whose wait it ended. */
  resumed: string[];
}

export interface ChatControlPort {
  /** Whether this chat task may start `task` now, and why not (`chatStartVerdict`). */
  mayStart(task: string): ChatStartVerdict;
  /** Every task this chat task may start, paused ones included, by name. */
  startable(): StartableTask[];
  /**
   * Why this run may not act, or undefined when it may: only a turn opened by a person's
   * `chat.message` that the task's trigger takes acts.
   */
  actRefusal(): string | undefined;
  /**
   * `oa run <task>` on behalf of the turn: a `manual.run` that is a child of the run's
   * trigger, with the chat's origin and `dedupKey`. A known `dedupKey` returns the run of
   * the first call, whatever changed since. Throws `ChatActError`.
   */
  startTask(
    task: string,
    payload: JsonValue | undefined,
    dedupKey: string,
  ): { event_id: string; run: RunRecord };
  /**
   * `oa emit` on behalf of the turn, a child of the run's trigger with the chat's origin
   * and `dedupKey`, dispatched at once. Throws `ChatActError`.
   */
  publish(type: string, payload: JsonValue | undefined, dedupKey: string): ChatEmitOutcome;
  /**
   * `oa runs cancel` of a run of a task chat may start (a paused one included). The run's
   * `task.<name>.cancelled` carries the chat's origin. A run that already ended is returned
   * as it is. Throws `ChatActError`.
   */
  cancelRun(runId: string): Promise<RunRecord>;
  /** The run's trigger as the event log holds it (a `manual.run`, not what it carries). */
  trigger(): EventRecord | undefined;
  /** The run, for its status; undefined when it does not exist. */
  run(runId: string): RunRecord | undefined;
  /**
   * Runs still queued, running or waiting whose trigger carries this chat task's origin:
   * what its chains started, oldest first. Its own runs and other chat tasks' are left out.
   */
  inFlight(limit?: number): RunRecord[];
  /**
   * Why `event` must open no event turn, or undefined when it may: an outcome of a chat
   * task's run, or anything downstream of what an event turn published, so a turn never
   * reports its own doing and two turns never feed each other.
   */
  eventTurnRefusal(event: EventRecord): string | undefined;
}

export interface ChatControlDeps {
  store: Store;
  bus: EventBus;
  /** The active configuration, read on every call. */
  config(): CompiledConfig;
  /** `Executor.cancel`. */
  cancel(runId: string): Promise<RunRecord | undefined>;
}

function chatAction(task: TaskConfig | undefined): ChatActionConfig | undefined {
  return task?.action.kind === 'chat' ? task.action : undefined;
}

/**
 * The port for one run of the `chat` task `task` (its pinned definition). Every effect
 * checks `actRefusal()` and the allowlists first.
 */
export function bindChatControl(
  deps: ChatControlDeps,
  run: RunRecord,
  task: TaskConfig,
): ChatControlPort {
  const { store, bus } = deps;
  const origin = chatOrigin(task.name);
  const pinned = chatAction(task);
  const lookup = (name: string): TaskConfig | undefined => deps.config().byName.get(name)?.config;
  /** The pinned lists, and the current ones when the task is still configured as chat. */
  const lists = (field: 'tasks' | 'events'): string[][] => {
    const current = chatAction(lookup(task.name));
    const out = [pinned?.[field] ?? []];
    if (current !== undefined) {
      out.push(current[field] ?? []);
    }
    return out;
  };
  const mayStart = (name: string): ChatStartVerdict =>
    chatStartVerdict({
      task: name,
      allow: lists('tasks'),
      lookup,
      paused: (n) => store.pauses.pausedAt(n) !== undefined,
    });

  const actRefusal = (): string | undefined => {
    if (pinned === undefined) {
      return 'only a chat task acts';
    }
    const trigger = store.events.getById(run.event_id);
    const p = trigger?.payload;
    const chatId = p !== null && typeof p === 'object' && !Array.isArray(p) ? p.chat_id : undefined;
    if (
      trigger?.type !== 'chat.message' ||
      chatId === undefined ||
      chatId === null ||
      !isPersonSource(trigger.source, pinned.connector) ||
      !compileTask(task).explain(trigger).matched
    ) {
      return "this turn was not opened by a person's message to the assistant: nothing can be started, published or cancelled in it";
    }
    return undefined;
  };
  const mustAct = (): void => {
    const why = actRefusal();
    if (why !== undefined) {
      throw new ChatActError('not_user_turn', why);
    }
  };

  return {
    mayStart,
    actRefusal,

    startable() {
      const allow = lists('tasks');
      return deps
        .config()
        .tasks.filter((t) => allow.every((a) => listsTask(a, t.name)))
        .map((t) => ({ name: t.name, verdict: mayStart(t.name), config: t.config }))
        .filter((t) => t.verdict.ok || t.verdict.reason === 'paused')
        .map((t) => {
          const trigger = t.config.trigger;
          const params =
            trigger.kind === 'manual' && trigger.params !== undefined
              ? (JSON.parse(JSON.stringify(trigger.params)) as JsonValue)
              : undefined;
          return params === undefined ? { name: t.name } : { name: t.name, params };
        })
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    },

    startTask(name, payload, dedupKey) {
      mustAct();
      // A repeat after a retry or a restart returns the first call's run before any check.
      if (store.events.getByDedupKey(dedupKey) === undefined) {
        const verdict = mayStart(name);
        if (!verdict.ok) {
          throw new ChatActError(verdict.reason, verdict.message);
        }
      }
      try {
        return runTaskManually(
          bus,
          store,
          deps.config(),
          name,
          payload === undefined ? undefined : { payload },
          { parent_id: run.event_id, origin, dedup_key: dedupKey },
        );
      } catch (err) {
        if (err instanceof UnknownTaskError) {
          throw new ChatActError('not_allowed', notAllowedMessage(name));
        }
        if (err instanceof TaskPausedError) {
          throw new ChatActError('paused', err.message);
        }
        if (err instanceof TaskVetoedError) {
          throw new ChatActError('vetoed', err.message);
        }
        if (err instanceof ChainLimitError) {
          throw new ChatActError(
            'chain_limit',
            `${err.message}: the chain of events this conversation started is at the daemon's limit`,
          );
        }
        if (err instanceof InvalidParamsError) {
          const issues = err.issues
            .map((i) => (i.path === '' ? i.message : `${i.path}: ${i.message}`))
            .join('; ');
          throw new ChatActError('invalid_params', `${err.message}: ${issues}`);
        }
        throw err;
      }
    },

    publish(type, payload, dedupKey) {
      mustAct();
      let event = store.events.getByDedupKey(dedupKey);
      if (event === undefined) {
        const verdict = chatEmitVerdict(type, lists('events'));
        if (!verdict.ok) {
          throw new ChatActError(
            verdict.reason === 'core'
              ? 'core_type'
              : verdict.reason === 'invalid'
                ? 'invalid_type'
                : 'not_allowed',
            verdict.message,
          );
        }
        const r = bus.publish({
          type,
          source: taskSource(task.name),
          parent_id: run.event_id,
          origin,
          dedup_key: dedupKey,
          payload: payload ?? null,
        });
        event = r.status === 'inserted' ? r.event : store.events.getByDedupKey(dedupKey);
        if (event === undefined) {
          throw new Error(`dedup key "${dedupKey}" names no event`);
        }
      }
      // Before the drain: the waits it is about to end.
      const before = bus.dispatcher.explain(event);
      bus.dispatcher.drain();
      const after = bus.dispatcher.explain(event);
      return {
        event_id: event.id,
        type: event.type,
        started: after.runs.map((r) => ({ task: r.task, run_id: r.id })),
        skipped: after.tasks
          .filter((t) => t.outcome === 'skipped')
          .map((t) => ({ task: t.task, reason: t.reason ?? 'unknown' })),
        resumed: before.waiting_runs,
      };
    },

    async cancelRun(runId) {
      mustAct();
      const target = store.runs.getById(runId);
      const notMine = new ChatActError(
        'not_allowed',
        `run "${runId}" is not a run chat may cancel; a person can cancel it with oa runs cancel`,
      );
      if (target === undefined) {
        throw notMine;
      }
      const verdict = mayStart(target.task);
      if (!verdict.ok && verdict.reason !== 'paused') {
        if (verdict.reason === 'not_allowed') {
          throw notMine;
        }
        throw new ChatActError(verdict.reason, verdict.message);
      }
      if (runVetoesChat(store, deps.config(), target)) {
        throw new ChatActError(
          'vetoed',
          `run "${runId}" belongs to a task with chat: false: chat never cancels it`,
        );
      }
      if (!(ACTIVE_STATUSES as readonly string[]).includes(target.status)) {
        return target;
      }
      // Before the cancel: its `task.<name>.cancelled` then carries the chat's origin, so a
      // task with `chat: false` never runs on it.
      store.runs.setWaitOrigin(runId, origin);
      try {
        return (await deps.cancel(runId)) ?? target;
      } catch (err) {
        if ((err as Error).name === 'RunNotActiveError') {
          return store.runs.getById(runId) ?? target;
        }
        throw err;
      }
    },

    trigger: () => store.events.getById(run.event_id),

    run: (runId) => store.runs.getById(runId),

    inFlight(limit = 20) {
      const config = deps.config();
      return store.runs
        .listActiveByOrigin(origin, 200)
        .filter((r) => {
          const t = config.byName.get(r.task)?.config;
          return r.task !== task.name && (t === undefined || !isChatTask(t));
        })
        .slice(0, limit);
    },

    eventTurnRefusal(event) {
      return chatLoopReason(store, deps.config(), task, event);
    },
  };
}
