import { z } from 'zod';

import { parseDuration, timerDuration } from '../config/duration.js';
import { CHAT_GROUP } from '../connectors/chat-group.js';
import type { JsonValue } from '../store/types.js';
import { callChatGroup } from './chat-fanout.js';
import { NonRetryableError, type ActionContext } from './types.js';

const NAME = /^[a-z][a-z0-9_-]*$/;

/** docs/internal/actions.md: one MCP tool call on a connector. `args` values take `${…}` templates. */
export const ConnectorAction = z.strictObject({
  kind: z.literal('connector'),
  connector: z.string().regex(NAME, 'connector names are [a-z][a-z0-9_-]*'),
  op: z.string().min(1),
  args: z.record(z.string(), z.unknown()).default({}),
  /** Per call; the task `timeout` still applies to the whole run. */
  timeout: timerDuration({ hint: 'durations look like 30s, 15m, 24h', zero: false }).optional(),
});

export type ConnectorActionConfig = z.infer<typeof ConnectorAction>;

export async function runConnector(action: unknown, ctx: ActionContext): Promise<JsonValue> {
  const cfg = ConnectorAction.parse(action);
  if (ctx.connectors === undefined) {
    throw new NonRetryableError('no connector supervisor is configured');
  }
  const group = cfg.connector === CHAT_GROUP ? ctx.chatGroup?.members() : undefined;
  if (group === undefined && !ctx.connectors.names().includes(cfg.connector)) {
    throw new NonRetryableError(`unknown connector "${cfg.connector}"`);
  }
  const args = ctx.render(cfg.args) as Record<string, JsonValue>;
  const startedAt = Date.now();
  const opts = {
    signal: ctx.signal,
    timeoutMs: cfg.timeout === undefined ? undefined : parseDuration(cfg.timeout),
  };
  const result =
    group === undefined
      ? await ctx.connectors.call(cfg.connector, cfg.op, args, opts)
      : await callChatGroup(group, cfg.op, args, ctx, opts);
  ctx.log.info('connector.called', {
    connector: cfg.connector,
    op: cfg.op,
    duration_ms: Date.now() - startedAt,
  });
  return result;
}
