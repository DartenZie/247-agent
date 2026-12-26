/** Pure: checks Meta's webhook requests and reads what one carries for our number. */
import { createHmac, timingSafeEqual } from 'node:crypto';

import { z } from 'zod';

import { header, HookRefused, type HookRequest, type HookResponse } from '../shared/http.js';

function same(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Answers the GET that Meta sends when the callback URL is saved. */
export function verifyUrl(req: HookRequest, verifyToken: string): HookResponse {
  const challenge = req.query.get('hub.challenge');
  if (
    req.query.get('hub.mode') !== 'subscribe' ||
    challenge === null ||
    !same(req.query.get('hub.verify_token') ?? '', verifyToken)
  ) {
    throw new HookRefused(403, 'the verify token is wrong or missing');
  }
  return { status: 200, body: challenge };
}

/** Throws unless `X-Hub-Signature-256` is the HMAC of the raw body under the app secret. */
export function checkSignature(req: HookRequest, appSecret: string): void {
  const given = header(req.headers, 'x-hub-signature-256') ?? '';
  const wanted = `sha256=${createHmac('sha256', appSecret).update(req.raw).digest('hex')}`;
  if (!same(given, wanted)) {
    throw new HookRefused(401, 'the signature is wrong or missing (check app_secret)');
  }
}

const text = z.string().optional();
const media = z.object({ caption: text }).optional();
const reply = z.object({ id: z.string(), title: z.string() }).optional();

const messageSchema = z.object({
  id: z.string().min(1),
  /** The phone number; absent when a username hides it. */
  from: text,
  /** The business-scoped user id. */
  from_user_id: text,
  from_parent_user_id: text,
  group_id: text,
  /** Unix seconds. */
  timestamp: z.string().regex(/^\d+$/),
  type: z.string(),
  text: z.object({ body: z.string() }).optional(),
  image: media,
  video: media,
  document: media,
  /** A tap on a quick reply of a template. */
  button: z.object({ text }).optional(),
  interactive: z.object({ button_reply: reply, list_reply: reply }).optional(),
  context: z
    .object({
      id: text,
      forwarded: z.boolean().optional(),
      frequently_forwarded: z.boolean().optional(),
    })
    .optional(),
  system: z.object({ type: text }).optional(),
});
export type WaMessage = z.infer<typeof messageSchema>;

const contactSchema = z.object({
  wa_id: text,
  user_id: text,
  profile: z.object({ name: text, username: text }).optional(),
});
export type WaContact = z.infer<typeof contactSchema>;

const errorSchema = z.object({
  code: z.number().optional(),
  title: text,
  message: text,
  error_data: z.object({ details: text }).optional(),
});
const statusSchema = z.object({
  id: z.string(),
  status: z.string(),
  recipient_id: text,
  recipient_user_id: text,
  errors: z.array(errorSchema).default([]),
});
export type WaStatus = z.infer<typeof statusSchema>;

export interface Notification {
  messages: { message: WaMessage; contact: WaContact | undefined }[];
  /** Messages of ours that did not arrive. */
  failed: WaStatus[];
  /** Entries of a shape not known here. */
  unread: number;
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

/** What a notification holds for `phoneNumberId`; another number of the account is left out. */
export function readNotification(body: unknown, phoneNumberId: string): Notification {
  const out: Notification = { messages: [], failed: [], unread: 0 };
  if (field(body, 'object') !== 'whatsapp_business_account') {
    return out;
  }
  for (const change of list(field(body, 'entry')).flatMap((e) => list(field(e, 'changes')))) {
    const value = field(change, 'value');
    if (
      field(change, 'field') !== 'messages' ||
      field(field(value, 'metadata'), 'phone_number_id') !== phoneNumberId
    ) {
      continue;
    }
    const contacts = list(field(value, 'contacts')).flatMap((c) => {
      const parsed = contactSchema.safeParse(c);
      return parsed.success ? [parsed.data] : [];
    });
    for (const raw of list(field(value, 'messages'))) {
      const parsed = messageSchema.safeParse(raw);
      if (!parsed.success) {
        out.unread += 1;
        continue;
      }
      const m = parsed.data;
      const contact = contacts.find(
        (c) =>
          (c.user_id !== undefined && c.user_id === m.from_user_id) ||
          (c.wa_id !== undefined && c.wa_id === m.from),
      );
      out.messages.push({ message: m, contact });
    }
    for (const raw of list(field(value, 'statuses'))) {
      const parsed = statusSchema.safeParse(raw);
      if (parsed.success && parsed.data.status === 'failed') {
        out.failed.push(parsed.data);
      }
    }
  }
  return out;
}

/** What the person wrote: a text, a caption, or the label of a button that is not ours. */
export function writtenText(m: WaMessage): string {
  return (
    m.text?.body ??
    m.image?.caption ??
    m.video?.caption ??
    m.document?.caption ??
    m.button?.text ??
    m.interactive?.button_reply?.title ??
    m.interactive?.list_reply?.title ??
    ''
  );
}
