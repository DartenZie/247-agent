/** A fake Cloud API behind `fetch`, and webhooks signed as Meta signs them. */
import { createHmac } from 'node:crypto';

import type { HookRequest } from '../shared/http.js';
import { parseConfig, type WhatsAppConfig } from './config.js';
import { createWhatsAppApi, type WhatsAppApi } from './whatsapp.js';

export const TOKEN = 'EAAG-secret-token';
export const APP_SECRET = 'app-secret';
export const PHONE = '420123456789';
export const BSUID = 'CZ.13491208655302741918';
/** The time of every incoming message, in Unix seconds. */
export const NOW = 1_780_000_000;

export function config(overrides: Record<string, unknown> = {}): WhatsAppConfig {
  return parseConfig({
    backend: 'whatsapp',
    access_token: TOKEN,
    app_secret: APP_SECRET,
    verify_token: 'verify-me',
    phone_number_id: '106540352242922',
    listen: { port: 0 },
    chat_id: PHONE,
    ...overrides,
  });
}

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

export class FakeWhatsApp {
  readonly calls: Call[] = [];
  readonly api: WhatsAppApi;
  private readonly failures: { status: number; body: unknown; headers?: Record<string, string> }[] =
    [];
  private seq = 0;

  constructor(cfg: WhatsAppConfig = config()) {
    this.api = createWhatsAppApi(cfg, (url, init) => this.handle(url, init));
  }

  failNext(status: number, error: Record<string, unknown>, headers?: Record<string, string>): void {
    this.failures.push({ status, body: { error }, ...(headers === undefined ? {} : { headers }) });
  }

  get bodies(): Record<string, unknown>[] {
    return this.calls.map((c) => c.body);
  }

  private handle(url: string, init: RequestInit): Promise<Response> {
    const body = (typeof init.body === 'string' ? JSON.parse(init.body) : {}) as Record<
      string,
      unknown
    >;
    this.calls.push({
      method: init.method ?? '',
      url,
      headers: init.headers as Record<string, string>,
      body,
    });
    const failure = this.failures.shift();
    if (failure !== undefined) {
      return Promise.resolve(
        Response.json(failure.body, {
          status: failure.status,
          ...(failure.headers === undefined ? {} : { headers: failure.headers }),
        }),
      );
    }
    this.seq += 1;
    return Promise.resolve(
      Response.json(
        init.method === 'GET'
          ? { verified_name: 'Ops', display_phone_number: '+1 555-078-3881' }
          : body.status === 'read'
            ? { success: true }
            : { messages: [{ id: `wamid.OUT${String(this.seq)}` }] },
      ),
    );
  }
}

let seq = 0;

/** A message from the allowed person; `extra` overrides any field. */
export function incoming(text: string, extra: Record<string, unknown> = {}) {
  seq += 1;
  return {
    from: PHONE,
    from_user_id: BSUID,
    id: `wamid.IN${String(seq)}`,
    timestamp: String(NOW),
    type: 'text',
    text: { body: text },
    ...extra,
  };
}

export function tapOn(id: string, extra: Record<string, unknown> = {}, kind = 'button_reply') {
  return incoming('', {
    type: 'interactive',
    text: undefined,
    interactive: { type: kind, [kind]: { id, title: 'x' } },
    ...extra,
  });
}

export function notification(
  value: Record<string, unknown>,
  phoneNumberId = '106540352242922',
): Record<string, unknown> {
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: '1',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { display_phone_number: '15550783881', phone_number_id: phoneNumberId },
              contacts: [
                { profile: { name: 'Miro', username: 'miro' }, wa_id: PHONE, user_id: BSUID },
              ],
              ...value,
            },
          },
        ],
      },
    ],
  };
}

export function sign(raw: string, secret = APP_SECRET): string {
  return `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`;
}

export function post(body: unknown, signature?: string): HookRequest {
  const raw = JSON.stringify(body);
  return {
    method: 'POST',
    query: new URLSearchParams(),
    headers: { 'x-hub-signature-256': signature ?? sign(raw) },
    raw: Buffer.from(raw),
  };
}
