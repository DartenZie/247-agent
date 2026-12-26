/** The Signal backend's config. */
import { z } from 'zod';

import { askOptions, commonConfig } from '../shared/config.js';
import { ACI, E164, GROUP } from './ids.js';
import { OPTION_KEYS } from './events.js';

/** YAML reads an unquoted `+420…` as a number, which loses the `+`. */
const idString = z.string({ error: 'must be a string: quote it in YAML' }).trim();

/** A person's ACI (a UUID), which never changes hands, unlike a phone number. */
const aci = idString.toLowerCase().regex(ACI, 'must be a Signal account id (a UUID)');

/** `z.string().toLowerCase()` would damage a group id, which is base64. */
const person = idString.transform((v) => (E164.test(v) ? v : v.toLowerCase()));

const account = person.refine((v) => E164.test(v) || ACI.test(v), {
  message: 'must be a phone number with its country code (+420…) or an account id (a UUID)',
});

const chatId = idString
  .transform((v) => (GROUP.test(v) || E164.test(v) ? v : v.toLowerCase()))
  .refine((v) => GROUP.test(v) || E164.test(v) || ACI.test(v), {
    message: 'must be an account id (a UUID), a phone number (+420…) or group:<base64 group id>',
  });

export const schema = z.strictObject({
  backend: z.literal('signal'),
  ...commonConfig,
  /** Where `signal-cli daemon --http` listens. */
  url: z
    .url({ protocol: /^https?$/, error: 'must be an http(s) URL' })
    .refine((v) => new URL(v).username === '' && new URL(v).password === '', {
      message: 'must not carry a user name or a password',
    })
    .default('http://127.0.0.1:8080')
    .transform((v) => v.replace(/\/+$/, '')),
  /** The bot's own account in signal-cli. */
  account,
  /** First start without a stored cursor: `none` skips what signal-cli already received. */
  initial: z.enum(['none', 'all']).default('none'),
  /** The person or group `send`/`ask` post to and whose messages become events. */
  chat_id: chatId,
  allowed_chat_ids: z.array(chatId).default([]),
  /** The users whose answer resolves an `ask`; unset, anyone in an allowed chat may answer. */
  approvers: z.array(aci).min(1).optional(),
  /** Options an `ask` lists when the op passes none (keycaps 1️⃣…🔟, so at most 10). */
  ask_options: askOptions(OPTION_KEYS.length),
});

export type SignalConfig = z.infer<typeof schema>;
