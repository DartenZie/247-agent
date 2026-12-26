/** The Discord backend's config. */
import { z } from 'zod';

import { askOptions, commonConfig, parseWith } from '../shared/config.js';

/** A message shows at most five rows of five buttons. */
export const MAX_OPTIONS = 25;

/**
 * A Discord id: a 64-bit integer. YAML reads an unquoted one as a number and rounds its
 * last digits away, so a number is refused rather than turned into another id.
 */
const snowflake = (what: string) =>
  z
    .string({ error: `must be ${what} in quotes: unquoted, YAML rounds it` })
    .trim()
    .regex(/^\d{17,20}$/, { error: `must be ${what}: 17 to 20 digits, not a name` });

const channelId = snowflake('a Discord channel id');

export const schema = z.strictObject({
  backend: z.literal('discord'),
  ...commonConfig,
  /** The bot token (`${secrets.<name>}`), without the `Bot ` prefix. */
  token: z.string().trim().regex(/^\S+$/, { error: 'must be the bare bot token, without "Bot "' }),
  /** The channel, thread or DM channel `send`/`ask` post to and whose messages are relayed. */
  chat_id: channelId,
  /** More channels whose messages are relayed (and that `send`/`ask` may target). */
  allowed_chat_ids: z.array(channelId).default([]),
  /** The users whose answer resolves an `ask`; unset, anyone in an allowed channel may answer. */
  approvers: z.array(snowflake('a Discord user id')).min(1).optional(),
  ask_options: askOptions(MAX_OPTIONS),
  /** REST base URL; only a test changes it. */
  api_base: z
    .url()
    .default('https://discord.com/api/v10')
    .transform((v) => v.replace(/\/+$/, '')),
});

export type DiscordConfig = z.infer<typeof schema>;

export function parseConfig(raw: unknown): DiscordConfig {
  return parseWith(schema, 'chat', raw);
}
