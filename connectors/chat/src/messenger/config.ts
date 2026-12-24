/** The Messenger backend's config. */
import { z } from 'zod';

import { askOptions, commonConfig, listenConfig, parseWith } from '../shared/config.js';

/** Quick replies one message can carry. */
export const MAX_OPTIONS = 13;

/**
 * A Graph id: digits, as a string or a number. A long one does not survive as a YAML
 * number, so a number past 2^53 is refused rather than read wrong.
 */
const graphId = (what: string) =>
  z
    .union([z.string().trim(), z.number()])
    .refine((v) => (typeof v === 'string' ? /^\d+$/.test(v) : Number.isSafeInteger(v) && v > 0), {
      message: `must be ${what}: digits, in quotes`,
    })
    .transform((v) => String(v));

const psid = graphId("a person's page-scoped id (PSID)");

export const schema = z
  .strictObject({
    backend: z.literal('messenger'),
    ...commonConfig,
    /** The Facebook Page the bot speaks for. */
    page_id: graphId('the id of the Facebook Page'),
    /** The Page access token, with `pages_messaging`. */
    page_access_token: z.string().trim().min(1),
    /** The Meta app's secret: it signs the webhooks and proves the token's calls. */
    app_secret: z.string().trim().min(1),
    /** The string typed as "Verify token" when the webhook is configured. */
    verify_token: z.string().trim().min(1),
    /** The person `send`/`ask` write to and whose messages become `chat.message` events. */
    chat_id: psid,
    /** More people whose messages are relayed (and that `send`/`ask` may target). */
    allowed_chat_ids: z.array(psid).default([]),
    /** The people whose answer resolves an `ask`; unset, anyone in an allowed chat may answer. */
    approvers: z.array(psid).min(1).optional(),
    ask_options: askOptions(MAX_OPTIONS),
    listen: listenConfig,
    /** The path Meta's requests come in on. */
    path: z
      .string()
      .regex(/^\/[^\s?#]*$/, 'must start with / and hold no query')
      .default('/messenger'),
    graph_version: z
      .string()
      .regex(/^v\d+\.\d+$/, 'must look like v27.0')
      .default('v27.0'),
    /** Graph API base URL; only a test changes it. */
    api_base: z
      .url()
      .default('https://graph.facebook.com')
      .transform((v) => v.replace(/\/+$/, '')),
  })
  .refine((c) => c.chat_id !== c.page_id && !c.allowed_chat_ids.includes(c.page_id), {
    path: ['chat_id'],
    message: "must be a person's page-scoped id (PSID), not the Page's own id",
  });

export type MessengerConfig = z.output<typeof schema>;

export function parseConfig(raw: unknown): MessengerConfig {
  return parseWith(schema, 'chat', raw);
}
