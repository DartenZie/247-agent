/** The Google Chat backend's config. */
import { createPrivateKey } from 'node:crypto';

import { z } from 'zod';

import { askOptions, commonConfig, parseWith } from '../shared/config.js';

/** The parts of a service account key file the backend uses. */
export interface ServiceAccount {
  client_email: string;
  private_key: string;
  private_key_id: string | undefined;
}

export const MAX_OPTIONS = 20;

const spaceId = z
  .string()
  .trim()
  .regex(/^spaces\/[\w-]+$/, { message: 'must be a space name like spaces/AAAABBBBcccc' });

/** A string on purpose: the ids have 21 digits, which a YAML number would round. */
const userId = z
  .string({ error: 'must be a quoted Google Chat user id like "users/123456789012345678901"' })
  .trim()
  .regex(/^(users\/)?\d+$/, {
    message: 'must be a numeric Google Chat user id like users/123456789012345678901',
  })
  .transform((v) => (v.startsWith('users/') ? v : `users/${v}`));

/** Every message here is fixed text: a parser's own message would quote the key. */
const credentials = z.unknown().transform((value, ctx): ServiceAccount => {
  const fail = (message: string): never => {
    ctx.addIssue({ code: 'custom', message });
    return z.NEVER;
  };
  let key = value;
  if (typeof key === 'string') {
    try {
      key = JSON.parse(key) as unknown;
    } catch {
      return fail('must be the JSON of a service account key file');
    }
  }
  const { client_email, private_key, private_key_id } = (key ?? {}) as Record<string, unknown>;
  if (typeof client_email !== 'string' || typeof private_key !== 'string') {
    return fail('must be a service account key with client_email and private_key');
  }
  try {
    if (createPrivateKey(private_key).asymmetricKeyType !== 'rsa') {
      return fail('private_key must be an RSA key');
    }
  } catch {
    return fail('private_key is not a readable PEM key');
  }
  return {
    client_email,
    private_key,
    private_key_id: typeof private_key_id === 'string' ? private_key_id : undefined,
  };
});

export const schema = z.strictObject({
  backend: z.literal('google-chat'),
  ...commonConfig,
  /** The service account's key file, as its JSON text (`${secrets.<name>}`) or an object. */
  credentials,
  /** The Pub/Sub pull subscription on the topic the Chat app publishes its events to. */
  subscription: z
    .string()
    .trim()
    .regex(/^projects\/[a-z0-9][a-z0-9.:-]*\/subscriptions\/[A-Za-z][\w.~+-]{2,254}$/, {
      message: 'must be projects/<project id>/subscriptions/<subscription id>',
    }),
  /** The space (or direct message) `send`/`ask` post to and whose messages are relayed. */
  chat_id: spaceId,
  /** More spaces that are relayed and that `send`/`ask` may target with `chat_id`. */
  allowed_chat_ids: z.array(spaceId).default([]),
  /** The users whose answer resolves an `ask`; unset, anyone in an allowed space may answer. */
  approvers: z.array(userId).min(1).optional(),
  /** Buttons an `ask` shows when the op passes no `options`; the first one means "approved". */
  ask_options: askOptions(MAX_OPTIONS),
});

export type GoogleChatConfig = z.output<typeof schema>;

export function parseConfig(raw: unknown): GoogleChatConfig {
  return parseWith(schema, 'chat', raw);
}
