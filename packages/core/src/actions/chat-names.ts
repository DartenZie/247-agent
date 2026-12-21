import type { JsonValue } from '../store/types.js';
import type { ChatActionConfig } from './chat.js';
import type { ChatExtension, ChatTurn } from './chat-extension.js';
import { inspectable, namedTask } from './chat-inspect.js';
import type { ActionContext } from './types.js';

/**
 * The display names of a `chat` turn (docs/internal/chat-action.md, "Display names"): one
 * system block that maps each task name and event type the model may meet to what people
 * call it. One list covers ids wherever they turn up: a tool result, a notification's
 * `task`, a reported event, an older message or the summary. The preamble holds the rule
 * for an id without a display name.
 */
function namesBlock(turn: ChatTurn, action: ChatActionConfig, ctx: ActionContext): string[] {
  const port = ctx.inspect;
  if (port === undefined) {
    return [];
  }
  const visible = inspectable(action);
  // What the model is told of anyway: the tasks it may start, and the one an event turn reports.
  const told = new Set((ctx.chatControl?.startable() ?? []).map((t) => t.name));
  const reported = turn.kind === 'event' ? namedTask(turn.trigger.type) : undefined;
  if (reported !== undefined) {
    told.add(reported);
  }
  const known = (task: string): boolean => visible(task) || told.has(task);
  const lines: Record<string, JsonValue>[] = [
    ...port
      .tasks()
      .flatMap((t) =>
        t.display_name === null || !known(t.name)
          ? []
          : [{ task: t.name, display_name: t.display_name }],
      ),
    ...port.eventNames().flatMap((e) => {
      const task = namedTask(e.type);
      return task !== undefined && !known(task)
        ? []
        : [{ event: e.type, display_name: e.display_name }];
    }),
  ];
  if (lines.length === 0) {
    return [];
  }
  return [
    [
      'Display names',
      'What people call the tasks and event types of this daemon. In a reply write the display_name alone, without the id in parentheses or anywhere else, also when a message, a tool result, the summary or an earlier reply of yours has the id. When a person uses a display name, or words close to it, pass the id to your tools.',
      ...lines.map((l) => JSON.stringify(l)),
    ].join('\n'),
  ];
}

export const chatNames: ChatExtension = { name: 'names', system: namesBlock };
