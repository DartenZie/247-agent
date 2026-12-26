/**
 * The guard that keeps `chat` tasks from feeding themselves (docs/internal/chat-action.md,
 * "Event turns"). A chat task's trigger may name any event type, so a report could cause
 * the next report: a turn that fails for lack of budget would report its own failure
 * forever, two chat tasks would answer each other's outcomes, a turn's emit could come back
 * as a `chat.refused` it reports again. The dispatcher asks this before it starts a run of a
 * chat task, so such an event starts no run at all (`chat_loop`), and the runner asks it
 * again before an event turn.
 */
import type { TaskConfig } from '../config/schema.js';
import { CHAT_GROUP } from '../connectors/chat-group.js';
import { isPersonSource } from '../store/conversations.js';
import type { Store } from '../store/store.js';
import type { EventRecord } from '../store/types.js';
import type { CompiledConfig } from './matcher.js';
import { isChatTask } from './origin.js';

const LIFECYCLE = /^task\.[a-z][a-z0-9_]*\.(succeeded|failed|cancelled)$/;

/** `event` and its ancestors through `parent_id`, nearest first; at most `depth + 1`. */
export function eventChain(store: Pick<Store, 'events'>, event: EventRecord): EventRecord[] {
  const chain: EventRecord[] = [];
  let e: EventRecord | undefined = event;
  for (let hops = 0; e !== undefined && hops <= event.depth; hops += 1) {
    chain.push(e);
    e = e.parent_id === null ? undefined : store.events.getById(e.parent_id);
  }
  return chain;
}

/**
 * Why `event` must start no run of the chat task `task`, or undefined. Walks the event and
 * its ancestors:
 * - a `chat.sent` among them: the chain began with something posted to a chat, an event
 *   turn's report included, so reporting what followed would post again, through any task
 *   on `chat.sent` and back;
 * - an event a chat task's run published that is that run's outcome
 *   (`task.<chat>.succeeded|failed|cancelled`);
 * - an event a chat task's run published in a run that was not a turn a person's message
 *   opened (its trigger, the event's parent, is not a person's `chat.message`).
 * So a user turn's tools and emits may be reported once; a turn's outcome, a post, and
 * anything an event turn caused, never. A person's `chat.message` itself is never refused,
 * and a task that is not a chat task never is.
 */
export function chatLoopReason(
  store: Pick<Store, 'events'>,
  config: CompiledConfig,
  task: Pick<TaskConfig, 'action'>,
  event: EventRecord,
): string | undefined {
  if (task.action.kind !== 'chat' || event.type === 'chat.message') {
    return undefined;
  }
  const chatTaskOf = (source: string): TaskConfig | undefined => {
    if (!source.startsWith('task:')) {
      return undefined;
    }
    const t = config.byName.get(source.slice('task:'.length))?.config;
    return t !== undefined && isChatTask(t) ? t : undefined;
  };
  const chain = eventChain(store, event);
  if (chain.some((e) => e.type === 'chat.sent')) {
    return event.type === 'chat.sent'
      ? 'chat.sent is a message posted to a chat: reporting it would post again'
      : 'it follows from a message posted to a chat (chat.sent): reporting it would post again';
  }
  for (const [i, e] of chain.entries()) {
    const chat = chatTaskOf(e.source);
    if (chat === undefined) {
      continue;
    }
    if (LIFECYCLE.test(e.type)) {
      return i === 0
        ? `${e.type} is the outcome of a chat task's run`
        : `it follows from ${e.type}, the outcome of a chat task's run`;
    }
    const parent = chain[i + 1];
    const connector = chat.action.kind === 'chat' ? chat.action.connector : '';
    // A task on the chat group holds a conversation on each member.
    const own = connector === CHAT_GROUP ? (config.chatGroup ?? [connector]) : [connector];
    if (
      parent?.type !== 'chat.message' ||
      !own.some((name) => isPersonSource(parent.source, name))
    ) {
      return `it follows from what the chat task "${chat.name}" published in a run no person's message started`;
    }
  }
  return undefined;
}
