import type { Metrics } from '../metrics.js';
import type { ToolOutcomeKind } from './chat-tools.js';

/**
 * `ctx.chatMetrics`: what a `chat` run counts on the daemon's registry
 * (docs/reference/metrics.md). Bound to the run's task, so a runner names no task label;
 * every other label comes from a closed set, never from a chat, a conversation or what the
 * model wrote.
 */

/** Why a turn refused something, or was refused. */
export type ChatRefusalReason = 'tool' | 'limit' | 'budget' | 'model';

/** How a compaction ended. */
export type CompactionOutcome = 'ok' | 'budget' | 'failed';

export interface ChatMetricsPort {
  /** A turn ended: a reply, a fixed message, or an extension ended it. */
  turn(kind: string): void;
  /**
   * One tool call's outcome. `tool` must be a tool the turn offered: the runner passes
   * `other` for any name the model wrote that the turn did not offer, whatever the outcome
   * (an `unknown` call, or one refused past `max_tool_calls` before it was looked up).
   */
  toolCall(tool: string, outcome: ToolOutcomeKind): void;
  refusal(reason: ChatRefusalReason): void;
  compaction(outcome: CompactionOutcome): void;
}

/** The port for a run of `task`. */
export function bindChatMetrics(metrics: Metrics, task: string): ChatMetricsPort {
  return {
    turn: (kind) => {
      metrics.chatTurns.inc({ task, kind });
    },
    toolCall: (tool, outcome) => {
      metrics.chatToolCalls.inc({ task, tool, outcome });
    },
    refusal: (reason) => {
      metrics.chatRefusals.inc({ task, reason });
    },
    compaction: (outcome) => {
      metrics.chatCompactions.inc({ task, outcome });
    },
  };
}
