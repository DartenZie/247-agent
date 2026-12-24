/** The Matrix backend's config. */
import { z } from 'zod';

import { askOptions, commonConfig, parseWith } from '../shared/config.js';

/** A Matrix room id (`!opaque:server`) or alias (`#name:server`), resolved by joining at start. */
const matrixRoom = z
  .string()
  .trim()
  .regex(/^[!#][^:\s]+:\S+$/, 'must be a room id (!abc:example.org) or alias (#ops:example.org)');

/** A Matrix user id (`@localpart:server`). */
const matrixUserId = z
  .string()
  .trim()
  .regex(/^@[^:\s]+:\S+$/, 'must be a Matrix user id (@miro:example.org)');

export const schema = z.object({
  backend: z.literal('matrix').default('matrix'),
  ...commonConfig,
  /** The bot user's access token (`${secrets.<name>}`). */
  token: z.string().trim().min(1),
  /** First start without a stored cursor: `none` skips the backlog, `all` delivers it. */
  initial: z.enum(['none', 'all']).default('none'),
  /** The homeserver's client API base, e.g. `https://matrix.example.org`. */
  homeserver: z.url().transform((v) => v.replace(/\/+$/, '')),
  /** The room `send`/`ask` post to and whose messages become `chat.message` events. */
  chat_id: matrixRoom,
  /** More rooms whose messages are relayed (and that `send`/`ask` may target with `chat_id`). */
  allowed_chat_ids: z.array(matrixRoom).default([]),
  /** The users whose answer resolves an `ask`; unset, anyone in an allowed room may answer. */
  approvers: z.array(matrixUserId).min(1).optional(),
  /** Long-poll wait in seconds for `/sync` (0 = short polling). */
  poll_timeout: z.number().int().min(0).max(120).default(30),
  /** Options an `ask` lists when the op passes none (reactions 1️⃣…🔟, so at most 10). */
  ask_options: askOptions(10),
});

export type MatrixConfig = z.infer<typeof schema>;

export function parseConfig(raw: unknown): MatrixConfig {
  return parseWith(schema, 'chat', raw);
}
