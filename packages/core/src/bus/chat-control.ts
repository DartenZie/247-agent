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
  CONFIRM_OPTIONS,
  CONFIRM_PAYLOAD_CHARS,
  CONFIRM_TEXT_CHARS,
  CONFIRM_TIMEOUT,
  confirmAnswer,
  confirmCorrelation,
  confirmPayloadText,
  confirmsTask,
  confirmText,
  type ConfirmAsker,
  type ConfirmBinding,
} from '../actions/chat-confirm.js';
import {
  chatEmitVerdict,
  chatStartVerdict,
  declaresParams,
  listsTask,
  notAllowedMessage,
  takenOutcomes,
  type ChatStartVerdict,
  type RunOutcome,
} from '../actions/chat-allow.js';
import { parseDuration } from '../config/duration.js';
import { applyParams } from '../config/params.js';
import type { TaskConfig } from '../config/schema.js';
import { redact } from '../secrets/redact.js';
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
import { chatLoopReason, eventChain } from './chat-loop.js';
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
  | 'not_active'
  | 'not_confirmed';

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
  /** What people call it; absent when the task has no `display_name`. */
  display_name?: string | undefined;
  /** The manual trigger's params, as declared; absent when it declares none. */
  params?: JsonValue | undefined;
  /** It starts only after a person taps the confirmation question (`confirm`). */
  confirm?: true | undefined;
}

/**
 * The question `run_task` must post before it starts a task under `confirm`, as the port
 * wrote it: `ask` it on `connector` with these fields, then wait for the answer
 * (`confirmWait`) and hand its event id to `startTask`.
 */
export interface ConfirmQuestion extends ConfirmBinding {
  /** What the question calls the task: its `display_name`, else its name. */
  label: string;
  text: string;
  options: string[];
  tap_only: true;
  /** The call's dedup key: the connector posts the question once under it. */
  ref: string;
  /** `confirm_timeout` as written, and in milliseconds. */
  timeout: string;
  timeout_ms: number;
}

/**
 * What proves the tap to `startTask`: the id of the `chat.reply` that answered, and the
 * question's message as `ask` reported it (absent when it reported none).
 */
export interface ConfirmProof {
  reply_id: string;
  message_id?: string | number | undefined;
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
   * The question to post before `task` starts with `payload` under `dedupKey`, or
   * undefined when it needs none: the task is under neither the pinned nor the current
   * `confirm`, or the call already started its run. Throws `ChatActError` for whatever
   * `startTask` would refuse before it asks: the turn, the lists, the veto, the pause, the
   * params, and a payload that holds a configured secret's value, which the question could
   * not show as it would start.
   */
  confirmation(
    task: string,
    payload: JsonValue | undefined,
    dedupKey: string,
    askedBy: readonly ConfirmAsker[],
  ): ConfirmQuestion | undefined;
  /**
   * `oa run <task>` on behalf of the turn: a `manual.run` that is a child of the run's
   * trigger, with the chat's origin and `dedupKey`. A known `dedupKey` returns the run of
   * the first call, whatever changed since. A task under `confirm` (pinned or current)
   * starts only when `confirmedBy` names the approving `chat.reply` to the question
   * `confirmation` wrote for the same call, task and payload (`confirmAnswer`), posted as
   * the message `ask` reported, and the payload is still what the question showed; else
   * `not_confirmed`. Every other check runs again after the tap. Throws `ChatActError`.
   */
  startTask(
    task: string,
    payload: JsonValue | undefined,
    dedupKey: string,
    confirmedBy?: ConfirmProof,
  ): { event_id: string; run: RunRecord };
  /**
   * `oa emit` on behalf of the turn, a child of the run's trigger with the chat's origin
   * and `dedupKey`, dispatched at once. An event the dispatch would start a task under
   * `confirm` (pinned or current) with is not published (`not_confirmed`): such a task
   * starts from chat only through `run_task` and a tap. Throws `ChatActError`.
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
   * what its chains started, oldest first. Its own runs and other chat tasks' are left out,
   * and so is every run `keep` refuses, before `limit` counts.
   */
  inFlight(keep?: (run: RunRecord) => boolean, limit?: number): RunRecord[];
  /** The first event of `event`'s chain, the event itself when it has no parent. */
  chainRoot(event: EventRecord): EventRecord;
  /**
   * The outcomes of `task`'s runs that this chat task's trigger takes by type, so a later
   * event turn reports them (`takenOutcomes` on the pinned definition).
   */
  reportedOutcomes(task: string): RunOutcome[];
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

/** How many active runs `inFlight` reads at a time. */
const IN_FLIGHT_PAGE = 200;

/** What the model is told about params the task refuses. */
function invalidParams(err: InvalidParamsError): string {
  const issues = err.issues
    .map((i) => (i.path === '' ? i.message : `${i.path}: ${i.message}`))
    .join('; ');
  return `${err.message}: ${issues}`;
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
  /** The redaction pairs of every configured secret (`ctx.redactions`). */
  hide: readonly (readonly [string, string])[] = [],
): ChatControlPort {
  const { store, bus } = deps;
  const origin = chatOrigin(task.name);
  const pinned = chatAction(task);
  const lookup = (name: string): TaskConfig | undefined => deps.config().byName.get(name)?.config;
  /**
   * The pinned lists and the current ones, both of which must allow: a reload that narrows
   * a list applies to a turn in flight, and one that removes the task or makes it another
   * kind leaves the current list empty.
   */
  const lists = (field: 'tasks' | 'events' | 'confirm'): string[][] => [
    pinned?.[field] ?? [],
    chatAction(lookup(task.name))?.[field] ?? [],
  ];
  const mayStart = (name: string): ChatStartVerdict =>
    chatStartVerdict({
      task: name,
      allow: lists('tasks'),
      lookup,
      paused: (n) => store.pauses.pausedAt(n) !== undefined,
      confirm: lists('confirm'),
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

  /**
   * The checks before a start (the lists, the veto, the pause, the params) and the payload
   * the task would receive, its params' defaults filled in: what a question shows.
   */
  const prepare = (name: string, payload: JsonValue | undefined): JsonValue => {
    const verdict = mayStart(name);
    if (!verdict.ok) {
      throw new ChatActError(verdict.reason, verdict.message);
    }
    // Without declared params, whatever the model wrote would reach the task's
    // `${event.payload…}` templates unchecked.
    const target = lookup(name);
    const empty =
      payload === undefined ||
      payload === null ||
      (typeof payload === 'object' && Object.keys(payload).length === 0);
    if (target !== undefined && !declaresParams(target) && !empty) {
      throw new ChatActError(
        'invalid_params',
        `task "${name}" declares no params, so chat starts it without a payload: call run_task again with no payload`,
      );
    }
    const trigger = target?.trigger;
    if (trigger?.kind !== 'manual' || trigger.params === undefined) {
      return payload ?? null;
    }
    const checked = applyParams(trigger.params, payload);
    if (!checked.ok) {
      throw new ChatActError(
        'invalid_params',
        invalidParams(new InvalidParamsError(name, checked.issues)),
      );
    }
    return checked.payload;
  };

  /** What identifies the question of one call to start `name` with `shown`. */
  const binding = (name: string, shown: JsonValue, dedupKey: string): ConfirmBinding => {
    const p = store.events.getById(run.event_id)?.payload;
    const chatId = p !== null && typeof p === 'object' && !Array.isArray(p) ? p.chat_id : undefined;
    return {
      connector: pinned?.connector ?? '',
      chat_id: typeof chatId === 'string' || typeof chatId === 'number' ? String(chatId) : '',
      correlation_id: confirmCorrelation(dedupKey, name, shown),
    };
  };

  /**
   * The first task under `confirm` (pinned or current) that the dispatch of the event
   * `publish` is about to write would start, judged by the dispatcher on the event as it
   * will be stored: its trigger's type and filter, the veto, the chat loop guard.
   */
  const confirmedStarts = (type: string, payload: JsonValue | undefined): string | undefined => {
    const parent = store.events.getById(run.event_id);
    if (parent === undefined) {
      return undefined;
    }
    const now = new Date().toISOString();
    const candidate: EventRecord = {
      seq: Number.MAX_SAFE_INTEGER,
      id: 'evt_unpublished',
      type,
      source: taskSource(task.name),
      ts: now,
      correlation_id: parent.correlation_id,
      parent_id: parent.id,
      dedup_key: null,
      depth: parent.depth + 1,
      origin,
      payload: payload ?? null,
    };
    const confirm = lists('confirm');
    return bus.dispatcher.wouldStart(candidate).find((name) => confirmsTask(confirm, name));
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
          return {
            name: t.name,
            ...(t.config.display_name === undefined ? {} : { display_name: t.config.display_name }),
            ...(params === undefined ? {} : { params }),
            ...(confirmsTask(lists('confirm'), t.name) ? { confirm: true as const } : {}),
          };
        })
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    },

    confirmation(name, payload, dedupKey, askedBy) {
      mustAct();
      // The call already started its run: `startTask` returns it, nothing is asked again.
      if (store.events.getByDedupKey(dedupKey) !== undefined) {
        return undefined;
      }
      const shown = prepare(name, payload);
      if (!confirmsTask(lists('confirm'), name)) {
        return undefined;
      }
      if (redact(JSON.stringify(shown), hide) !== JSON.stringify(shown)) {
        throw new ChatActError(
          'invalid_params',
          `the payload for task "${name}" holds the value of a configured secret, which the question could not show: nothing was asked or started`,
        );
      }
      const length = confirmPayloadText(shown)?.length ?? 0;
      if (length > CONFIRM_PAYLOAD_CHARS) {
        throw new ChatActError(
          'invalid_params',
          `the payload for task "${name}" is ${String(length)} characters as the question would show it, and a question shows at most ${String(CONFIRM_PAYLOAD_CHARS)}: the person could not see what they approve, so the question cannot show it whole and nothing was asked or started. Start it with a shorter payload, or a person can start it with oa run`,
        );
      }
      const timeout = pinned?.confirm_timeout ?? CONFIRM_TIMEOUT;
      const label = redact(lookup(name)?.display_name ?? name, hide);
      const text = redact(confirmText({ task: label, payload: shown, askedBy, timeout }), hide);
      if (text.length > CONFIRM_TEXT_CHARS) {
        throw new ChatActError(
          'invalid_params',
          `the question to start task "${name}" would be ${String(text.length)} characters, over the ${String(CONFIRM_TEXT_CHARS)} one chat message holds, so the question cannot show it whole and nothing was asked or started. Start it with a shorter payload, or a person can start it with oa run`,
        );
      }
      return {
        ...binding(name, shown, dedupKey),
        label,
        text,
        options: [...CONFIRM_OPTIONS],
        tap_only: true,
        ref: dedupKey,
        timeout,
        timeout_ms: parseDuration(timeout),
      };
    },

    startTask(name, payload, dedupKey, confirmedBy) {
      mustAct();
      // A repeat after a retry or a restart returns the first call's run before any check.
      if (store.events.getByDedupKey(dedupKey) === undefined) {
        const shown = prepare(name, payload);
        // The tap, of exactly the question this call, task and payload got: whoever calls,
        // whatever it passes. The payload is bound into the question's correlation id.
        if (confirmsTask(lists('confirm'), name)) {
          const reply =
            confirmedBy === undefined ? undefined : store.events.getById(confirmedBy.reply_id);
          const asked = {
            ...binding(name, shown, dedupKey),
            ...(confirmedBy?.message_id === undefined
              ? {}
              : { message_id: confirmedBy.message_id }),
          };
          if (confirmAnswer(reply, asked) !== 'approved') {
            throw new ChatActError(
              'not_confirmed',
              `task "${name}" starts only after a person taps ${CONFIRM_OPTIONS[0]} on the question run_task posts in the chat: nothing was started`,
            );
          }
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
          throw new ChatActError('invalid_params', invalidParams(err));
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
        // From here to the drain nothing yields: the dispatch sees the configuration this
        // check saw, and the dispatcher's own guard holds for the current confirm besides.
        const held = confirmedStarts(type, payload);
        if (held !== undefined) {
          const may = mayStart(held);
          throw new ChatActError(
            'not_confirmed',
            `the event "${type}" would start the task "${held}", which starts from chat only after a person taps ${CONFIRM_OPTIONS[0]} on the question run_task posts: nothing was published. ${
              may.ok
                ? `Call run_task for "${held}" instead.`
                : 'Chat cannot start it; a person can start it with oa run.'
            }`,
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

    inFlight(keep = () => true, limit = 20) {
      const config = deps.config();
      const out: RunRecord[] = [];
      for (let offset = 0; out.length < limit; offset += IN_FLIGHT_PAGE) {
        const page = store.runs.listActiveByOrigin(origin, IN_FLIGHT_PAGE, offset);
        for (const r of page) {
          const t = config.byName.get(r.task)?.config;
          if (r.task !== task.name && (t === undefined || !isChatTask(t)) && keep(r)) {
            out.push(r);
          }
        }
        if (page.length < IN_FLIGHT_PAGE) {
          break;
        }
      }
      return out.slice(0, limit);
    },

    chainRoot: (event) => eventChain(store, event).at(-1) ?? event,

    reportedOutcomes: (name) => takenOutcomes(task, name),

    eventTurnRefusal(event) {
      return chatLoopReason(store, deps.config(), task, event);
    },
  };
}
