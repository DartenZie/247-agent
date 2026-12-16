/**
 * Event `origin` and the task-level `chat: false` veto (docs/internal/architecture.md,
 * "Chat origin and the veto"). An event's origin is `chat:<task>` when its causal chain
 * began in that `chat` task, else `null`. Only the core sets it: `publishEvent` inherits it
 * through `parent_id`, and the API and connectors have no field for it.
 */
import type { TaskConfig } from '../config/schema.js';

const CHAT_PREFIX = 'chat:';

/** The origin of what the `chat` task `task` publishes: a filter can select its chains. */
export function chatOrigin(task: string): string {
  return `${CHAT_PREFIX}${task}`;
}

/** The action kind whose runs start chat chains (#311); the kind lands with its runner. */
const CHAT_KIND = 'chat';

/** Whether the task's action is a `chat` action. */
export function isChatTask(task: TaskConfig): boolean {
  return (task.action.kind as string) === CHAT_KIND;
}

/**
 * Whether a task with `chat: false` refuses the event: the event has an origin. Any
 * origin counts, so an origin of a kind added later is refused until it is decided
 * otherwise.
 */
export function chatVetoes(
  task: { chat?: boolean | undefined } | undefined,
  event: {
    origin: string | null;
  },
): boolean {
  return task?.chat === false && event.origin !== null;
}

/**
 * The `origin` a finished run publishes its events with; `undefined` inherits the
 * trigger's through `parent_id`. A `chat` run marks what its `emit` rules publish with its
 * own origin and publishes its lifecycle events (`task.<name>.succeeded|failed|cancelled`)
 * without one: they report the turn, they are not something chat asked for.
 */
export interface RunOrigins {
  lifecycle: null | undefined;
  emit: string | undefined;
}

export function runOrigins(task: TaskConfig | undefined): RunOrigins {
  if (task === undefined || !isChatTask(task)) {
    return { lifecycle: undefined, emit: undefined };
  }
  return { lifecycle: null, emit: chatOrigin(task.name) };
}
