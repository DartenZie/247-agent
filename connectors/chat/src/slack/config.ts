/** The Slack backend's config. */
import { z } from 'zod';

import { askOptions, commonConfig, parseWith } from '../shared/config.js';

/** Buttons in one actions block (docs.slack.dev, actions block). */
export const SLACK_MAX_OPTIONS = 25;

/** A conversation id: `C…` a channel, `G…` a private one, `D…` a direct message. */
const conversationId = z
  .string()
  .trim()
  .regex(/^[CDG][A-Z0-9]{2,}$/, 'must be a Slack conversation id (C…, G… or D…), not a #name');

/** A member id. Names and handles can change hands. */
const memberId = z
  .string()
  .trim()
  .regex(/^[UW][A-Z0-9]{2,}$/, 'must be a Slack member id (U… or W…)');

export const schema = z.strictObject({
  backend: z.literal('slack'),
  ...commonConfig,
  /** The bot user OAuth token: posts, edits and reads names. */
  bot_token: z
    .string()
    .trim()
    .regex(/^xoxb-\S+$/, 'must be a bot user OAuth token (xoxb-…)'),
  /** The app-level token with `connections:write`: opens the Socket Mode connection. */
  app_token: z
    .string()
    .trim()
    .regex(/^xapp-\S+$/, 'must be an app-level token (xapp-…)'),
  /** The conversation `send`/`ask` post to and whose messages become `chat.message` events. */
  chat_id: conversationId,
  /** More conversations that are relayed and that `send`/`ask` may target. */
  allowed_chat_ids: z.array(conversationId).default([]),
  /** The members whose answer resolves an `ask`; unset, anyone in an allowed chat may answer. */
  approvers: z.array(memberId).min(1).optional(),
  ask_options: askOptions(SLACK_MAX_OPTIONS),
  /** Web API base URL; GovSlack and the tests change it. */
  api_base: z
    .url()
    .default('https://slack.com/api')
    .transform((v) => v.replace(/\/+$/, '')),
});

export type SlackConfig = z.infer<typeof schema>;

export function parseConfig(raw: unknown): SlackConfig {
  return parseWith(schema, 'chat', raw);
}
