/** The Mattermost backend's config. */
import { z } from 'zod';

import { askOptions, commonConfig, parseWith } from '../shared/config.js';
import { KEYCAPS } from './text.js';

/** Every Mattermost id: 26 lower-case letters and digits. */
export const MATTERMOST_ID = /^[a-z0-9]{26}$/;

const id = (what: string) =>
  z.string().trim().regex(MATTERMOST_ID, `must be a Mattermost ${what} id (26 letters and digits)`);

export const schema = z.strictObject({
  backend: z.literal('mattermost'),
  ...commonConfig,
  /** The server's address, with its subpath if it has one: `https://chat.example.org`. */
  url: z
    .url({ protocol: /^https?$/ })
    .refine((v) => /^[^/]+\/\/[^/?#@]+(\/[^?#]*)?$/.test(v), {
      message: 'must be the plain server address, without a query, a fragment or credentials',
    })
    .transform((v) => v.replace(/\/+$/, '')),
  /** The bot account's token (`${secrets.<name>}`). */
  token: z.string().trim().min(1),
  /** The channel `send`/`ask` post to and whose messages become `chat.message` events. */
  chat_id: id('channel'),
  /** More channels whose messages are relayed (and that `send`/`ask` may target). */
  allowed_chat_ids: z.array(id('channel')).default([]),
  /** The users whose answer resolves an `ask`; unset, anyone in an allowed channel may answer. */
  approvers: z.array(id('user')).min(1).optional(),
  /** A channel without a stored cursor: `none` skips its backlog, `all` delivers it. */
  initial: z.enum(['none', 'all']).default('none'),
  /** Options an `ask` lists when the op passes none; one keycap reaction each. */
  ask_options: askOptions(KEYCAPS.length),
});

export type MattermostConfig = z.infer<typeof schema>;

export function parseConfig(raw: unknown): MattermostConfig {
  return parseWith(schema, 'chat', raw);
}
