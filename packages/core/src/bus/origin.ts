/**
 * Event `origin` and the task-level `chat: false` veto (docs/internal/architecture.md,
 * "Chat origin and the veto"). An event's origin is `chat:<task>` when its causal chain
 * began in that `chat` task, else `null`. Only the core sets it: `publishEvent` inherits it
 * through `parent_id`, and the API and connectors have no field for it.
 */
import type { TaskConfig } from '../config/schema.js';
import type { Store } from '../store/store.js';
import type { CompiledConfig } from './matcher.js';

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
 * Whether a run belongs to a vetoed task: its task sets `chat: false` in the configuration
 * now or in the definition the run is pinned to (`runs.config`). Either is enough, so a
 * reload that adds the veto holds for runs in flight and one that removes it does not free
 * a run pinned with it. The dispatcher asks it before a chat-origin event ends a wait;
 * anything that lets chat act on a run asks it too.
 */
export function runVetoesChat(
  store: Pick<Store, 'runs'>,
  config: CompiledConfig,
  run: { id: string; task: string },
): boolean {
  if (config.byName.get(run.task)?.config.chat === false) {
    return true;
  }
  const pinned = store.runs.config(run.id) as { chat?: boolean } | undefined;
  return pinned?.chat === false;
}

/**
 * The `origin` a finished run publishes its events with; `undefined` inherits the
 * trigger's through `parent_id`.
 *
 * - A `chat` run marks what its `emit` rules publish with its own origin. Its lifecycle
 *   events (`task.<name>.succeeded|failed|cancelled`) inherit the trigger's and never take
 *   the chat task's own or a resuming event's: a turn a person's message opened reports
 *   with no origin, an event turn with that event's.
 * - Any other run publishes everything with `waitOrigin` when given: the origin of the
 *   first event with one that ended a wait of the run (`runs.wait_origin`), passed only
 *   when the trigger has none. Chat that answered the run's question caused what it does
 *   next, so a vetoed task downstream refuses it.
 */
export interface RunOrigins {
  lifecycle: string | undefined;
  emit: string | undefined;
}

export function runOrigins(task: TaskConfig | undefined, waitOrigin?: string): RunOrigins {
  if (task !== undefined && isChatTask(task)) {
    return { lifecycle: undefined, emit: chatOrigin(task.name) };
  }
  return { lifecycle: waitOrigin, emit: waitOrigin };
}
