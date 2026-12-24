/** The LINE backend's config. */
import { z } from 'zod';

import { askOptions, commonConfig, listenConfig, parseWith } from '../shared/config.js';

/** The most options an `ask` shows. */
export const LINE_MAX_OPTIONS = 20;

const USER_ID = /^U[0-9a-f]{32}$/;

const chatId = z
  .string()
  .trim()
  .refine((v) => USER_ID.test(v) || /^[CR][0-9a-f]+$/.test(v), {
    message: 'must be a LINE user id (U…), group id (C…) or room id (R…)',
  });

const userId = z
  .string()
  .trim()
  .regex(USER_ID, 'must be a LINE user id (U and 32 hex digits), not a LINE ID or a display name');

export const schema = z.strictObject({
  backend: z.literal('line'),
  ...commonConfig,
  /** The Messaging API channel's access token (`${secrets.<name>}`). */
  channel_access_token: z.string().trim().min(1),
  /** The channel secret: the key of every webhook's signature. */
  channel_secret: z.string().trim().min(1),
  /** The user, group or room `send`/`ask` post to and whose messages become events. */
  chat_id: chatId,
  allowed_chat_ids: z.array(chatId).default([]),
  approvers: z.array(userId).min(1).optional(),
  ask_options: askOptions(LINE_MAX_OPTIONS),
  listen: listenConfig,
  /** The path of the webhook URL. */
  path: z
    .string()
    .regex(/^\/[^?#\s]*$/, 'must start with / and have no query')
    .refine((v) => v !== '/healthz', 'must not be /healthz')
    .default('/line'),
  /** API base URL; only a test changes it. */
  api_base: z
    .url()
    .default('https://api.line.me')
    .transform((v) => v.replace(/\/+$/, '')),
});

export type LineConfig = z.infer<typeof schema>;

export function parseConfig(raw: unknown): LineConfig {
  return parseWith(schema, 'chat', raw);
}
