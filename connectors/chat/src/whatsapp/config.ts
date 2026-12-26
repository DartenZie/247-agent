/** The WhatsApp backend's config. */
import { z } from 'zod';

import { askOptions, commonConfig, listenConfig, parseWith } from '../shared/config.js';
import { MAX_ROWS } from './format.js';

/**
 * A person on WhatsApp: the phone number in digits (`wa_id`), or the business-scoped user
 * id (`US.1349…`, `US.ENT.1181…`), all a webhook carries once a username hides the number.
 */
const personId = z
  .union([z.string().trim().min(1), z.number().int()])
  .transform((v) => String(v))
  .refine((v) => /^[1-9]\d{4,14}$/.test(v) || /^[A-Z]{2}\.(ENT\.)?[A-Za-z0-9]{1,128}$/.test(v), {
    message:
      'must be a phone number in digits with the country code and no +, or a business-scoped user id such as US.13491208655302741918',
  });

export const schema = z.strictObject({
  backend: z.literal('whatsapp'),
  ...commonConfig,
  /** A system user's token with `whatsapp_business_messaging`. */
  access_token: z.string().trim().min(1),
  /** The Meta app's secret: it signs every webhook. */
  app_secret: z.string().trim().min(1),
  /** Any string; typed into the app's webhook form, which sends it back once to verify the URL. */
  verify_token: z.string().trim().min(1),
  /** The id of the business number, not the number itself. */
  phone_number_id: z
    .union([z.string().trim(), z.number().int()])
    .transform((v) => String(v))
    .refine((v) => /^\d+$/.test(v), { message: 'must be the numeric id of the phone number' }),
  /** The Graph API version in every URL. */
  api_version: z
    .string()
    .regex(/^v\d+\.\d+$/, 'must look like v27.0')
    .default('v27.0'),
  /** Where Meta's webhooks arrive, behind a TLS reverse proxy. */
  listen: listenConfig,
  path: z
    .string()
    .regex(/^\/[^?#\s]*$/, 'must start with / and have no query')
    .refine((v) => v !== '/healthz', { message: '/healthz is taken by the health check' })
    .default('/whatsapp'),
  chat_id: personId,
  allowed_chat_ids: z.array(personId).default([]),
  /** The users whose answer resolves an `ask`; unset, anyone in an allowed chat may answer. */
  approvers: z.array(personId).min(1).optional(),
  ask_options: askOptions(MAX_ROWS),
  /**
   * An approved template whose body has one variable, `{{1}}`. It carries the text when the
   * 24-hour window is closed; without it such a message is an error.
   */
  template: z
    .strictObject({ name: z.string().trim().min(1), language: z.string().trim().min(1) })
    .optional(),
  /** Graph API base URL; only a test changes it. */
  api_base: z
    .url()
    .default('https://graph.facebook.com')
    .transform((v) => v.replace(/\/+$/, '')),
});

export type WhatsAppConfig = z.infer<typeof schema>;

export function parseConfig(raw: unknown): WhatsAppConfig {
  return parseWith(schema, 'chat', raw);
}
