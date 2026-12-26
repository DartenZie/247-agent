/** The Microsoft Teams backend's config. */
import { z } from 'zod';

import { askOptions, commonConfig, listenConfig, parseWith } from '../shared/config.js';

/** Buttons Teams shows on one card at most; it silently leaves out any beyond that. */
export const MAX_OPTIONS = 6;

/**
 * Where the bot's token may go: the public and the GCC cloud. A validated activity names one
 * of these too, so even a forged claim cannot send the token elsewhere.
 */
const SERVICE_HOSTS: ReadonlySet<string> = new Set([
  'smba.trafficmanager.net',
  'smba.infra.gcc.teams.microsoft.com',
]);

/** The service URL without its trailing slashes; undefined for one the token must not go to. */
export function trustedServiceUrl(raw: string): string | undefined {
  if (!URL.canParse(raw)) {
    return undefined;
  }
  const url = new URL(raw);
  const plain =
    url.protocol === 'https:' &&
    url.port === '' &&
    url.username === '' &&
    url.password === '' &&
    url.search === '' &&
    url.hash === '';
  return plain && SERVICE_HOSTS.has(url.hostname) ? url.href.replace(/\/+$/, '') : undefined;
}

const guid = (what: string) =>
  z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/, {
      message: `must be ${what}, a GUID`,
    });

/** `a:…` is a personal chat, `19:…@thread.v2` a group chat, `19:…@thread.tacv2` a channel. */
const conversationId = z
  .string()
  .trim()
  .regex(/^(a|19):[^\s;/]+$/, {
    message:
      'must be a Teams conversation id, a:… or 19:…@thread.…, without a ;messageid= part at the end',
  });

export const schema = z.strictObject({
  backend: z.literal('teams'),
  ...commonConfig,
  /** The bot's Microsoft App ID (Entra application id). */
  app_id: guid("the bot's Microsoft App ID"),
  /** A client secret of that app (`${secrets.<name>}`). */
  app_secret: z.string().trim().min(1),
  /** The Entra tenant of the bot and of the people it talks to; any other is refused. */
  tenant_id: guid('the Microsoft Entra tenant id'),
  chat_id: conversationId,
  allowed_chat_ids: z.array(conversationId).default([]),
  /** Entra object ids; a display name or a UPN can change hands. */
  approvers: z.array(guid("the user's Microsoft Entra object id")).min(1).optional(),
  ask_options: askOptions(MAX_OPTIONS),
  listen: listenConfig,
  /** The path of the messaging endpoint. */
  path: z
    .string()
    .regex(/^\/[^\s?#]*$/, { message: 'must start with /' })
    .default('/teams'),
  /** Used for a chat that has not written to the bot yet; after that, what its activities name. */
  service_url: z
    .string()
    .default('https://smba.trafficmanager.net/teams/')
    .transform((raw, ctx) => {
      const url = trustedServiceUrl(raw);
      if (url === undefined) {
        ctx.addIssue({
          code: 'custom',
          message: `must be an https URL on ${[...SERVICE_HOSTS].join(', ')}`,
        });
        return z.NEVER;
      }
      return url;
    }),
});

export type TeamsConfig = z.infer<typeof schema>;

export function parseConfig(raw: unknown): TeamsConfig {
  return parseWith(schema, 'chat', raw);
}
