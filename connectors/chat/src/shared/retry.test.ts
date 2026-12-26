import { describe, expect, it } from 'vitest';

import { htmlToPlain } from './markup.js';
import { untilTaken } from './retry.js';

describe('untilTaken', () => {
  const run = async (errors: Error[]) => {
    const lines: string[] = [];
    let calls = 0;
    await untilTaken(
      'message 1',
      () => {
        calls += 1;
        const err = errors.shift();
        return err === undefined ? Promise.resolve() : Promise.reject(err);
      },
      (l) => lines.push(l),
      () => Promise.resolve(),
    );
    return { calls, lines };
  };

  it('waits for an unreachable core without counting, and gives up on anything else', async () => {
    const away = () => Object.assign(new Error('away'), { code: 'ECONNREFUSED' });
    expect((await run(Array.from({ length: 9 }, away))).calls).toBe(10);
    const bad = await run(Array.from({ length: 9 }, () => new Error('bad')));
    expect(bad.calls).toBe(3);
    expect(bad.lines.at(-1)).toBe('chat: giving up on message 1 after 3 attempts: bad');
  });
});

describe('htmlToPlain', () => {
  it('drops tags, keeps line breaks and decodes entities once', () => {
    expect(htmlToPlain('<b>a</b> &lt;b&gt;<br>x < y &amp;lt; <a href="u">z</a>')).toBe(
      'a <b>\nx < y &lt; z',
    );
  });
});
