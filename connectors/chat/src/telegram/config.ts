/** The Telegram backend's config. */
import { z } from 'zod';

import { askOptions, commonConfig, parseWith } from '../shared/config.js';

/** Telegram chat ids are integers (negative for groups); accept them as numbers or strings. */
const telegramChatId = z
  .union([z.string().trim().min(1), z.number().int()])
  .transform((v) => String(v))
  .refine((v) => /^-?\d+$/.test(v) || v.startsWith('@'), {
    message: 'must be a numeric chat id or a public @channelname',
  });

/** A Telegram user id (`from.id`): an integer, as a number or a string. Usernames can change hands. */
const telegramUserId = z
  .union([z.string().trim().min(1), z.number().int()])
  .transform((v) => String(v))
  .refine((v) => /^\d+$/.test(v), { message: 'must be a numeric Telegram user id' });

export const schema = z.object({
  backend: z.literal('telegram').default('telegram'),
  ...commonConfig,
  /** The Bot API token (`${secrets.<name>}`). */
  token: z.string().trim().min(1),
  /** First start without a stored cursor: `none` skips the backlog, `all` delivers it. */
  initial: z.enum(['none', 'all']).default('none'),
  /** The chat `send`/`ask` post to and whose messages become `chat.message` events. */
  chat_id: telegramChatId,
  /** More chats whose messages are relayed (and that `send`/`ask` may target with `chat_id`). */
  allowed_chat_ids: z.array(telegramChatId).default([]),
  /** The users whose answer resolves an `ask`; unset, anyone in an allowed chat may answer. */
  approvers: z.array(telegramUserId).min(1).optional(),
  /** Long-poll wait in seconds for `getUpdates` (0 = short polling; Telegram caps it at 50). */
  poll_timeout: z.number().int().min(0).max(50).default(30),
  /** Buttons an `ask` shows when the op passes no `options`; the first one means "approved". */
  ask_options: askOptions(20),
  /** Bot API base URL; only a test or a local Bot API server changes it. */
  api_base: z
    .url()
    .default('https://api.telegram.org')
    .transform((v) => v.replace(/\/+$/, '')),
});

export type TelegramConfig = z.infer<typeof schema>;

export function parseConfig(raw: unknown): TelegramConfig {
  return parseWith(schema, 'chat', raw);
}
