import { isTransient } from '@247-agent/connector-sdk';
import { describe, expect, it } from 'vitest';

import { LineError, retryKey } from './api.js';
import { FakeLine, GROUP, id, MIRO, SECRET, TOKEN } from './test-helpers.js';

const PUSH = '/v2/bot/message/push';
const text = { type: 'text', text: 'hi' };

async function failure(p: Promise<unknown>): Promise<LineError> {
  const err: unknown = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  if (!(err instanceof LineError)) {
    throw new Error(`expected a LineError, got ${String(err)}`);
  }
  return err;
}

describe('retryKey', () => {
  it('is a UUID, the same for the same target and key', () => {
    const key = retryKey(MIRO, 'run_1#0');
    expect(key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(retryKey(MIRO, 'run_1#0')).toBe(key);
    expect(retryKey(MIRO, 'run_1#1')).not.toBe(key);
    expect(retryKey(GROUP, 'run_1#0')).not.toBe(key);
  });
});

describe('push', () => {
  it('sends the retry key only with an idempotency key', async () => {
    const line = new FakeLine();
    await line.api.push(MIRO, text);
    await line.api.push(MIRO, text, 'k');
    expect(line.pushes.map((c) => c.headers['x-line-retry-key'])).toEqual([
      undefined,
      retryKey(MIRO, 'k'),
    ]);
    expect(line.pushes[0]?.body).toEqual({ to: MIRO, messages: [text] });
  });

  it('takes the 409 of an accepted key as the first success', async () => {
    const line = new FakeLine();
    const first = await line.api.push(MIRO, text, 'k');
    expect(await line.api.push(MIRO, text, 'k')).toEqual(first);
  });

  it('fails for good when a 409 names no message', async () => {
    const line = new FakeLine();
    line.next(PUSH, { status: 409, body: { message: 'The retry key is already accepted' } });
    const err: unknown = await line.api.push(MIRO, text, 'k').catch((e: unknown) => e);
    expect(String(err)).toMatch(/accepted the message but named no message id/);
    expect(isTransient(err)).toBe(false);
  });

  it('retries a 5xx or a timeout only with an idempotency key', async () => {
    const line = new FakeLine();
    const server = { status: 500, body: { message: 'Internal error' } };
    const timeout = new DOMException('timed out', 'TimeoutError');
    line.next(PUSH, server);
    line.next(PUSH, server);
    line.next(PUSH, timeout);
    line.next(PUSH, timeout);
    const outcomes: boolean[] = [];
    for (const key of [undefined, 'k', undefined, 'k']) {
      outcomes.push((await failure(line.api.push(MIRO, text, key))).transient);
    }
    expect(outcomes).toEqual([false, true, false, true]);
  });

  it('waits out a rate limit, but not an exhausted monthly quota', async () => {
    const line = new FakeLine();
    const limited = { message: 'The API rate limit has been exceeded. Try again later.' };
    line.next(PUSH, { status: 429, body: limited });
    line.next(PUSH, { status: 429, body: limited, headers: { 'retry-after': '3' } });
    line.next(PUSH, { status: 429, body: { message: 'You have reached your monthly limit.' } });
    const a = await failure(line.api.push(MIRO, text));
    const b = await failure(line.api.push(MIRO, text));
    const c = await failure(line.api.push(MIRO, text, 'k'));
    expect([a.rateLimitMs, a.transient]).toEqual([1000, true]);
    expect(b.rateLimitMs).toBe(3000);
    expect([c.rateLimitMs, c.transient]).toEqual([undefined, false]);
    expect(c.message).toContain('monthly limit');
  });

  it('names the details of a refusal and never a credential', async () => {
    const line = new FakeLine();
    line.next(PUSH, {
      status: 400,
      body: {
        message: `bad ${TOKEN} ${SECRET}`,
        details: [{ message: 'Length must be between 0 and 5000', property: 'messages[0].text' }],
      },
    });
    line.next(PUSH, new Error(`connect failed for ${TOKEN}`));
    const refused = await failure(line.api.push(MIRO, text));
    expect(refused.message).toBe(
      'push message: bad <redacted> <redacted>: messages[0].text: Length must be between 0 and 5000 (400)',
    );
    expect(refused.transient).toBe(false);
    expect((await failure(line.api.push(MIRO, text))).message).not.toContain(TOKEN);
  });
});

describe('displayName', () => {
  it('asks the endpoint of the kind of chat', async () => {
    const line = new FakeLine();
    const room = id('R', 'c');
    for (const chat of [MIRO, GROUP, room]) {
      expect(await line.api.displayName(chat, MIRO, 1000)).toBe('Miro');
    }
    expect(line.calls.map((c) => c.path)).toEqual([
      `/v2/bot/profile/${MIRO}`,
      `/v2/bot/group/${GROUP}/member/${MIRO}`,
      `/v2/bot/room/${room}/member/${MIRO}`,
    ]);
  });
});
