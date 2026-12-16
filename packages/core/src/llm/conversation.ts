import type { ConverseMessage } from './types.js';

/**
 * Where the tool loop in progress starts (docs/internal/model-actions.md, "Tool-use
 * conversations"): the index of the last user message that, as sent, carries no tool
 * result, that is the last one not answering an assistant turn with tool calls. A user
 * message that comes with or after the results of the previous assistant turn's calls
 * continues the loop. The assistant turns after the index belong to the loop: an adapter
 * replays their thinking, and the worst-case estimate counts their raw content. -1 when
 * there is no such user message.
 */
export function toolLoopStart(messages: readonly ConverseMessage[]): number {
  let start = -1;
  let answering = false;
  messages.forEach((m, i) => {
    if (m.role === 'assistant') {
      answering = m.toolCalls.length > 0;
    } else if (!answering) {
      start = i;
    }
  });
  return start;
}
