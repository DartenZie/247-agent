import { describe, expect, it } from 'vitest';

import { Outbox, sentHash, type Outgoing } from './outbox.js';
import { splitText } from './split.js';
import { FakeCore } from './test-helpers.js';

const TEXT = 'aaaa bbbb cccc dddd';

function message(parts: string[]): Outgoing {
  return {
    kind: 'message',
    ref: 'r1',
    chat_id: '42',
    parts,
    options: null,
    tap_only: false,
    correlation_id: undefined,
    reply_to: undefined,
    parse_mode: undefined,
  };
}

describe('Outbox with a split limit that changed between two attempts', () => {
  it('hashes the parts as split, so the same text split otherwise is another message', () => {
    expect(sentHash(message(splitText(TEXT, 10)))).not.toBe(sentHash(message(splitText(TEXT, 15))));
    expect(sentHash(message(splitText(TEXT, 10)))).toBe(sentHash(message(splitText(TEXT, 10))));
  });

  it('never resumes an incomplete message with parts of the new split', async () => {
    const outbox = new Outbox(new FakeCore(), () => undefined, false);
    const posted: string[] = [];
    let calls = 0;
    const post = (text: string): Promise<number> => {
      calls += 1;
      if (calls === 2) {
        return Promise.reject(new Error('the connector died here'));
      }
      posted.push(text);
      return Promise.resolve(calls);
    };
    const send = (limit: number) =>
      outbox.once('r1', 'send', (stored) =>
        outbox.deliver(message(splitText(TEXT, limit)), stored, post, () => undefined),
      );
    await expect(send(10)).rejects.toThrow(/died/);
    await expect(send(15)).rejects.toThrow(/1 of 2 parts were posted/);
    expect(posted).toEqual(['aaaa bbbb']);
    await expect(send(10)).resolves.toEqual({ chat_id: '42', message_ids: [1, 3] });
    expect(posted).toEqual(['aaaa bbbb', 'cccc dddd']);
  });

  it('returns a complete message under the old split without posting', async () => {
    const outbox = new Outbox(new FakeCore(), () => undefined, false);
    let calls = 0;
    const post = (): Promise<number> => Promise.resolve(++calls);
    const send = (limit: number) =>
      outbox.once('r1', 'send', (stored) =>
        outbox.deliver(message(splitText(TEXT, limit)), stored, post, () => undefined),
      );
    const first = await send(10);
    expect(await send(15)).toEqual(first);
    expect(calls).toBe(2);
  });
});
