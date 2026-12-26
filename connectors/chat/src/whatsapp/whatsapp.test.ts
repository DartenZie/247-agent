import { describe, expect, it } from 'vitest';

import { config, FakeWhatsApp, PHONE, BSUID, TOKEN } from './test-helpers.js';
import { createWhatsAppApi, type WhatsAppError } from './whatsapp.js';

const failed = (p: Promise<unknown>) =>
  p.then(
    () => {
      throw new Error('did not fail');
    },
    (e: unknown) => e as WhatsAppError,
  );

describe('the Cloud API client', () => {
  it('addresses the number under its version, a phone with `to`, a user id with `recipient`', async () => {
    const wa = new FakeWhatsApp();
    expect(await wa.api.whoAmI()).toBe('Ops +1 555-078-3881');
    await wa.api.send(PHONE, { type: 'text' });
    await wa.api.send(BSUID, { type: 'text' });
    const base = 'https://graph.facebook.com/v27.0/106540352242922';
    expect(wa.calls.map((c) => c.url)).toEqual([
      `${base}?fields=display_phone_number,verified_name`,
      `${base}/messages`,
      `${base}/messages`,
    ]);
    expect(wa.calls[0]?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(wa.bodies[1]).toMatchObject({ to: PHONE });
    expect(wa.bodies[2]).toMatchObject({ recipient: BSUID });
    expect(wa.bodies[2]).not.toHaveProperty('to');
  });

  it('tells rate limits and outages from final errors', async () => {
    const wa = new FakeWhatsApp();
    const send = async (status: number, code: number, headers?: Record<string, string>) => {
      wa.failNext(status, { message: 'm', code }, headers);
      const e = await failed(wa.api.send(PHONE, {}));
      return [e.transient, e.retryAfterMs];
    };
    expect(await send(400, 131056)).toEqual([true, 6000]);
    expect(await send(400, 130429)).toEqual([true, 1000]);
    expect(await send(400, 80007)).toEqual([true, undefined]);
    expect(await send(429, 0, { 'retry-after': '7' })).toEqual([true, 7000]);
    expect(await send(500, 131016)).toEqual([true, undefined]);
    expect(await send(500, 131000)).toEqual([false, undefined]);
    expect(await send(401, 190)).toEqual([false, undefined]);
    expect(await send(400, 100)).toEqual([false, undefined]);
  });

  it('says what to do about a closed window', async () => {
    const wa = new FakeWhatsApp();
    wa.failNext(400, {
      message: '(#131047) Re-engagement message',
      code: 131047,
      error_data: { details: 'More than 24 hours have passed.' },
    });
    const e = await failed(wa.api.send(PHONE, {}));
    expect(e.message).toMatch(
      /^send: \(#131047\) Re-engagement message: More than 24 hours have passed\. \(131047\)\. .*within 24 hours.*template/,
    );
  });

  it('never repeats a send that may have gone out, nor shows the token', async () => {
    const timeout = new DOMException('timed out', 'TimeoutError');
    const api = createWhatsAppApi(config(), () => Promise.reject(timeout));
    expect((await failed(api.send(PHONE, {}))).transient).toBe(false);
    expect((await failed(api.typing('wamid.a'))).transient).toBe(true);

    const broken = createWhatsAppApi(config(), () =>
      Promise.reject(new TypeError('fetch failed', { cause: new Error(`bad header ${TOKEN}`) })),
    );
    expect((await failed(broken.whoAmI())).message).toBe('phone number: bad header <token>');
    const wa = new FakeWhatsApp();
    wa.failNext(401, { message: `Error validating access token ${TOKEN}`, code: 190 });
    expect((await failed(wa.api.whoAmI())).message).not.toContain(TOKEN);
    const html = createWhatsAppApi(config(), () =>
      Promise.resolve(new Response('<html>', { status: 502 })),
    );
    expect((await failed(html.send(PHONE, {}))).message).toBe('send: unexpected answer (HTTP 502)');
  });
});
