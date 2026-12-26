import { describe, expect, it } from 'vitest';

import { CHAT_API, createGoogleApi, GoogleError } from './google.js';
import { config, FakeGoogle, KEY, PRIVATE_KEY, SPACE } from './test-helpers.js';

const read = { method: 'GET' as const, url: `${CHAT_API}/${SPACE}`, idempotent: true };

async function failure(p: Promise<unknown>): Promise<GoogleError> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  if (!(err instanceof GoogleError)) {
    throw new Error(`expected a GoogleError, got ${String(err)}`);
  }
  return err;
}

describe('createGoogleApi', () => {
  it('signs in once with a verifiable assertion and renews before the token expires', async () => {
    const google = new FakeGoogle();
    await Promise.all([google.api.request('a', read), google.api.request('b', read)]);
    expect(google.signIns).toHaveLength(1);
    const claims = google.signIns[0] ?? {};
    expect(claims).toMatchObject({
      iss: KEY.client_email,
      aud: 'https://oauth2.googleapis.com/token',
      scope: 'https://www.googleapis.com/auth/chat.bot https://www.googleapis.com/auth/pubsub',
    });
    expect(Number(claims.exp) - Number(claims.iat)).toBe(3600);
    google.now += 54 * 60_000;
    await google.api.request('c', read);
    expect(google.signIns).toHaveLength(1);
    google.now += 2 * 60_000;
    await google.api.request('d', read);
    expect(google.signIns).toHaveLength(2);
  });

  it('signs in again when Google no longer takes the token', async () => {
    const google = new FakeGoogle();
    await google.api.request('a', read);
    google.revokeToken();
    await google.api.request('b', read);
    expect(google.signIns).toHaveLength(2);
  });

  it('reports a refused key as final, and tries again on the next call', async () => {
    const google = new FakeGoogle();
    google.failNext('token', { status: 400, message: 'Invalid JWT Signature.' });
    const err = await failure(google.api.request('a', read));
    expect(err.message).toBe('sign in to Google: invalid_grant: Invalid JWT Signature. (400)');
    expect(err.transient).toBe(false);
    await google.api.request('b', read);
  });

  it('is transient only when a repeat does no harm', async () => {
    const google = new FakeGoogle();
    const write = { ...read, idempotent: false };
    google.failNext('GET space', { status: 502, message: 'bad gateway' });
    expect((await failure(google.api.request('a', read))).transient).toBe(true);
    google.failNext('GET space', { status: 502, message: 'bad gateway' });
    expect((await failure(google.api.request('a', write))).transient).toBe(false);
    google.failNext('GET space', { status: 429, message: 'slow', headers: { 'retry-after': '7' } });
    const limited = await failure(google.api.request('a', write));
    expect([limited.transient, limited.retryAfter]).toEqual([true, 7]);
    google.failNext('GET space', new DOMException('too slow', 'TimeoutError'));
    const timeout = await failure(google.api.request('a', write));
    expect([timeout.transient, timeout.timedOut]).toEqual([false, true]);
  });

  it('never shows the key or the token in an error', async () => {
    const google = new FakeGoogle();
    google.failNext('GET space', { status: 400, message: `bad token-1 and ${PRIVATE_KEY}` });
    const api = await failure(google.api.request('a', read));
    expect(api.message).toBe('a: bad <redacted> and <redacted> (400)');
    const down = createGoogleApi({
      credentials: config().credentials,
      timeoutMs: 10,
      fetch: () => Promise.reject(new TypeError(`fetch failed for ${PRIVATE_KEY}`)),
    });
    expect((await failure(down.request('a', read))).message).not.toContain('PRIVATE KEY');
  });
});
