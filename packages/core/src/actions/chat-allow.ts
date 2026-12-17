import type { TaskConfig } from '../config/schema.js';
import { validateEventType } from '../config/validators.js';
import { compileTypePattern } from '../expr/glob.js';

/**
 * What a `chat` task may start and publish (docs/internal/chat-action.md, "Acting"). Pure:
 * the daemon's port (`bus/chat-control.ts`) asks it before every effect, `oa validate` asks
 * it about the configuration, and every tool and list that says whether chat may start a
 * task gives the answer it gives. Nothing the model writes reaches these functions except
 * the name or type it asks for.
 */

/** A `tasks` entry: a task name, or a pattern in which `*` stands for any characters. */
export const TASK_PATTERN = /^[a-z*][a-z0-9_*]*$/;

/** Whether a `tasks` entry names `task`: exactly, or as a pattern. */
export function taskPatternMatches(pattern: string, task: string): boolean {
  if (!pattern.includes('*')) {
    return pattern === task;
  }
  const source = pattern
    .split('*')
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${source}$`).test(task);
}

/** Whether some entry of `patterns` names `task`. */
export function listsTask(patterns: readonly string[], task: string): boolean {
  return patterns.some((p) => taskPatternMatches(p, task));
}

/**
 * Why chat may not start a task:
 * - `not_allowed`: the action's `tasks` does not list it, or no such task exists. Both get
 *   the same message, so a model cannot probe which names exist.
 * - `chat_task`: it is a `chat` task, the asking one included: a turn never starts a turn.
 * - `vetoed`: it sets `chat: false`.
 * - `paused`: `oa tasks pause` paused it.
 */
export const CHAT_START_REFUSALS = ['not_allowed', 'chat_task', 'vetoed', 'paused'] as const;
export type ChatStartRefusal = (typeof CHAT_START_REFUSALS)[number];

export type ChatStartVerdict =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: ChatStartRefusal; readonly message: string };

export interface ChatStartQuestion {
  /** The task named. */
  readonly task: string;
  /**
   * The `tasks` lists that must all name it: the asking action's as its run started, and
   * its current one when a reload changed it, so a reload that narrows the list applies at
   * once and one that widens it waits for the next turn.
   */
  readonly allow: readonly (readonly string[])[];
  /** The configured task by name; undefined when there is none. */
  lookup(name: string): TaskConfig | undefined;
  /** Whether the task is paused now. */
  paused(name: string): boolean;
}

/** The message for a task that is unlisted or unknown: the same for both. */
export function notAllowedMessage(task: string): string {
  return `task "${task}" is not one chat may start; a person can start it with oa run`;
}

/**
 * The one decision whether a `chat` task may start `task` now, and why not. `run_task`,
 * `cancel_run`, the system text and anything else that says whether chat may start a task
 * use it. Order: unlisted or unknown, a chat task, the veto, the pause.
 */
export function chatStartVerdict(q: ChatStartQuestion): ChatStartVerdict {
  const task = q.lookup(q.task);
  if (task === undefined || q.allow.length === 0 || !q.allow.every((a) => listsTask(a, q.task))) {
    return { ok: false, reason: 'not_allowed', message: notAllowedMessage(q.task) };
  }
  if (task.action.kind === 'chat') {
    return {
      ok: false,
      reason: 'chat_task',
      message: `task "${q.task}" is a chat task: chat never starts a chat task, itself included`,
    };
  }
  if (task.chat === false) {
    return {
      ok: false,
      reason: 'vetoed',
      message: `task "${q.task}" sets chat: false: it is never started from chat`,
    };
  }
  if (q.paused(q.task)) {
    return {
      ok: false,
      reason: 'paused',
      message: `task "${q.task}" is paused: a person can resume it with oa tasks resume ${q.task}`,
    };
  }
  return { ok: true };
}

/**
 * The namespaces of the core's own event types (`cron.tick`, `manual.run`,
 * `task.<name>.succeeded`, `budget.exceeded`, `llm.batch.ended`, `retention.*`,
 * `loop.detected`) and of the chat (`chat.message`, `chat.reply`, `chat.sent`,
 * `chat.refused`). `emit_event` never publishes a type in them, whatever the action's
 * `events` allows: a `cron.tick` or `manual.run` would start a task the allowlist leaves
 * out, a lifecycle event would fake an outcome, a chat event would fake a person or an
 * answer.
 */
export const CORE_EVENT_NAMESPACES: readonly string[] = [
  'budget',
  'chat',
  'cron',
  'llm',
  'loop',
  'manual',
  'retention',
  'task',
];

/** Whether chat may never publish `type`: its first segment is a core namespace. */
export function coreOwnedType(type: string): boolean {
  return CORE_EVENT_NAMESPACES.includes(type.split('.')[0] ?? '');
}

/** Whether an `events` pattern can only match types chat may never publish. */
export function coreOnlyPattern(pattern: string): boolean {
  const first = pattern.split('.')[0] ?? '';
  return first !== '*' && CORE_EVENT_NAMESPACES.includes(first);
}

export type ChatEmitVerdict =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: 'invalid' | 'core' | 'not_allowed';
      readonly message: string;
    };

/**
 * Whether a `chat` task may publish an event of `type`: a valid concrete type, outside the
 * core's namespaces, matched by every `events` list given (see `ChatStartQuestion.allow`).
 * The type is checked as it will be published, never a pattern against a pattern.
 */
export function chatEmitVerdict(
  type: string,
  allow: readonly (readonly string[])[],
): ChatEmitVerdict {
  const invalid = validateEventType(type);
  if (invalid !== null) {
    return { ok: false, reason: 'invalid', message: `invalid event type "${type}": ${invalid}` };
  }
  if (coreOwnedType(type)) {
    return {
      ok: false,
      reason: 'core',
      message: `chat never publishes "${type}": ${type.split('.')[0] ?? ''}.* events belong to the daemon`,
    };
  }
  if (allow.length === 0 || !allow.every((a) => a.some((p) => compileTypePattern(p)(type)))) {
    return {
      ok: false,
      reason: 'not_allowed',
      message: `"${type}" is not an event type chat may publish; a person can publish it with oa emit`,
    };
  }
  return { ok: true };
}

/** The outcomes a run ends with, each published as `task.<name>.<outcome>`. */
export const RUN_OUTCOMES = ['succeeded', 'failed', 'cancelled'] as const;
export type RunOutcome = (typeof RUN_OUTCOMES)[number];

/** The type patterns an event trigger names; none for another kind of trigger. */
export function triggerTypes(task: Pick<TaskConfig, 'trigger'>): readonly string[] {
  const t = task.trigger;
  if (t.kind !== 'event') {
    return [];
  }
  return t.type_any ?? (t.type === undefined ? [] : [t.type]);
}

/**
 * The outcomes of `name`'s runs whose events (`task.<name>.<outcome>`) the trigger of the
 * chat task `chat` takes by type, so an event turn reports them. The filter is not judged:
 * it may still leave one out.
 */
export function takenOutcomes(chat: Pick<TaskConfig, 'trigger'>, name: string): RunOutcome[] {
  const matchers = triggerTypes(chat).map((p) => compileTypePattern(p));
  return RUN_OUTCOMES.filter((o) => matchers.some((m) => m(`task.${name}.${o}`)));
}

/** Whether a manual run of `task` may carry a payload: its manual trigger declares params. */
export function declaresParams(task: Pick<TaskConfig, 'trigger'>): boolean {
  return task.trigger.kind === 'manual' && task.trigger.params !== undefined;
}

/**
 * Whether two event type patterns can match one type. Exact: `*` stands for one whole
 * segment, so they overlap when they have as many segments and each pair is equal or has
 * a `*`.
 */
export function typePatternsOverlap(a: string, b: string): boolean {
  const x = a.split('.');
  const y = b.split('.');
  return x.length === y.length && x.every((s, i) => s === '*' || y[i] === '*' || s === y[i]);
}
