/**
 * The dispatcher's half of the confirmation tap (docs/internal/chat-action.md,
 * "Confirmation"): an event a chat turn published starts no task its chat task's `confirm`
 * names. The acting port refuses to publish such an event in the first place, against the
 * pinned and the current lists; this guard holds for the configuration the dispatch itself
 * uses, so no reload between the two lets one through. Waits are not starts: such an event
 * still ends the waits it matches.
 */
import { listsTask } from '../actions/chat-allow.js';
import type { EventRecord } from '../store/types.js';
import type { CompiledConfig } from './matcher.js';
import { chatOrigin } from './origin.js';

const LIFECYCLE = /^task\.[a-z][a-z0-9_]*\.(succeeded|failed|cancelled)$/;

/**
 * Why `event` must start no run of `task`, or undefined: the event is one the chat task
 * `<c>` published from a turn (source `task:<c>`, origin `chat:<c>`, not its run's outcome)
 * and `<c>`'s `confirm` names `task`.
 */
export function chatConfirmReason(
  config: CompiledConfig,
  task: string,
  event: EventRecord,
): string | undefined {
  if (!event.source.startsWith('task:') || LIFECYCLE.test(event.type)) {
    return undefined;
  }
  const chat = config.byName.get(event.source.slice('task:'.length))?.config;
  if (
    chat?.action.kind !== 'chat' ||
    event.origin !== chatOrigin(chat.name) ||
    !listsTask(chat.action.confirm ?? [], task)
  ) {
    return undefined;
  }
  return `the chat task "${chat.name}" published it and its confirm names "${task}", which starts from chat only through run_task and a tap on Start`;
}
