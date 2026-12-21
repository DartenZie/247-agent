import { PassThrough } from 'node:stream';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createLogger } from '../log.js';
import {
  LastLines,
  LineReader,
  MAX_LINE_CHARS,
  OutputLimiter,
  pipeLines,
  START_ERROR_TAIL_CHARS,
} from './output.js';

let lines: Record<string, unknown>[];
const log = () =>
  createLogger({
    level: 'debug',
    sink: (l) => lines.push(JSON.parse(l) as Record<string, unknown>),
  });

beforeEach(() => {
  lines = [];
});

/** Writes `chunks` to a fresh stream piped to the log and resolves once it is drained. */
async function feed(
  chunks: string[],
  limiter?: OutputLimiter,
  name = 'stderr',
): Promise<Record<string, unknown>[]> {
  const stream = new PassThrough();
  const done = pipeLines(stream, name, log(), { limiter });
  for (const c of chunks) {
    stream.write(c);
  }
  stream.end();
  await done;
  return lines;
}

const outputs = () => lines.filter((l) => l.msg === 'connector.output');

describe('pipeLines', () => {
  it('logs each line as connector.output with its stream', async () => {
    await feed(['one\ntw', 'o\r\n', 'three']);
    expect(outputs()).toMatchObject([
      { level: 'info', stream: 'stderr', line: 'one' },
      { level: 'info', stream: 'stderr', line: 'two' },
      { level: 'info', stream: 'stderr', line: 'three' },
    ]);
  });

  it(`cuts a long line at ${String(MAX_LINE_CHARS)} characters and marks it truncated`, async () => {
    await feed(['x'.repeat(5000) + '\nshort\n']);
    expect(outputs()).toHaveLength(2);
    expect(outputs()[0]).toMatchObject({ truncated: true, chars: 5000 });
    expect(String(outputs()[0]?.line)).toHaveLength(MAX_LINE_CHARS);
    expect(outputs()[1]).toMatchObject({ line: 'short' });
    expect(outputs()[1]?.truncated).toBeUndefined();
  });

  it('does not mark a line of exactly the cut, ended by CRLF, as truncated', async () => {
    await feed(['a'.repeat(MAX_LINE_CHARS) + '\r', '\n']);
    expect(outputs()).toHaveLength(1);
    expect(String(outputs()[0]?.line)).toHaveLength(MAX_LINE_CHARS);
    expect(outputs()[0]?.truncated).toBeUndefined();
  });

  it('keeps no more than the cut of an unterminated line, however much arrives', () => {
    const got: { line: string; chars: number }[] = [];
    const reader = new LineReader(MAX_LINE_CHARS, (line, chars) => got.push({ line, chars }));
    const chunk = 'y'.repeat(64 * 1024);
    for (let i = 0; i < 160; i++) {
      reader.push(chunk); // 10 MB, no newline
      expect(reader.pending).toBeLessThanOrEqual(MAX_LINE_CHARS);
    }
    reader.end();
    expect(got).toHaveLength(1);
    expect(got[0]?.chars).toBe(160 * 64 * 1024);
    expect(got[0]?.line).toHaveLength(MAX_LINE_CHARS);
  });

  it('drops lines past the rate limit and reports how many at warn', async () => {
    const limiter = new OutputLimiter({ lines: 100, windowMs: 10_000, clock: () => 0 });
    await feed(
      Array.from({ length: 150 }, (_, i) => `line ${String(i)}\n`),
      limiter,
    );
    expect(outputs()).toHaveLength(100);
    expect(outputs()[99]).toMatchObject({ line: 'line 99' });
    expect(lines.filter((l) => l.msg === 'connector.output_dropped')).toMatchObject([
      { level: 'warn', lines: 50 },
    ]);
  });

  it('logs again in the next window and reports the drop first', async () => {
    let now = 0;
    const limiter = new OutputLimiter({ lines: 2, windowMs: 1000, clock: () => now });
    const stream = new PassThrough();
    const done = pipeLines(stream, 'stderr', log(), { limiter });
    const write = async (s: string) => {
      stream.write(s);
      await new Promise((r) => setImmediate(r));
    };
    await write('a\nb\nc\nd\n');
    now = 1000;
    await write('e\n');
    stream.end();
    await done;
    expect(lines.map((l) => [l.msg, l.line ?? l.lines])).toEqual([
      ['connector.output', 'a'],
      ['connector.output', 'b'],
      ['connector.output_dropped', 2],
      ['connector.output', 'e'],
    ]);
  });

  it('shares one limit across the streams of a process', async () => {
    const dropped: number[] = [];
    const limiter = new OutputLimiter({
      lines: 3,
      windowMs: 10_000,
      clock: () => 0,
      onDrop: (n) => dropped.push(n),
    });
    await feed(['1\n2\n'], limiter, 'stdout');
    await feed(['3\n4\n5\n'], limiter, 'stderr');
    expect(outputs().map((l) => l.line)).toEqual(['1', '2', '3']);
    expect(dropped).toEqual([1, 1]);
    expect(lines.filter((l) => l.msg === 'connector.output_dropped')).toMatchObject([{ lines: 2 }]);
  });

  it('reports a drop at the end of its window when the process has gone quiet', async () => {
    vi.useFakeTimers();
    try {
      const limiter = new OutputLimiter({ lines: 1, windowMs: 1000 });
      const stream = new PassThrough();
      void pipeLines(stream, 'stderr', log(), { limiter });
      stream.write('a\nb\nc\n');
      await vi.advanceTimersByTimeAsync(10);
      expect(lines.map((l) => l.msg)).toEqual(['connector.output']);
      await vi.advanceTimersByTimeAsync(1000);
      expect(lines.filter((l) => l.msg === 'connector.output_dropped')).toMatchObject([
        { level: 'warn', lines: 2 },
      ]);
      stream.end();
      await vi.advanceTimersByTimeAsync(10);
      expect(lines.filter((l) => l.msg === 'connector.output_dropped')).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('resolves at once for a missing stream', async () => {
    await expect(pipeLines(undefined, 'stdout', log())).resolves.toBeUndefined();
  });
});

describe('pipeLines with redactions (#372)', () => {
  const secret = 'tok-canary-372';
  const hide: [string, string][] = [
    [secret, '[secret:tok]'],
    ['https://internal.canary.test', '[env:API_URL]'],
  ];
  const redacted = async (chunks: string[]): Promise<Record<string, unknown>[]> => {
    const stream = new PassThrough();
    const done = pipeLines(stream, 'stderr', log(), { redactions: hide });
    for (const c of chunks) {
      stream.write(c);
    }
    stream.end();
    await done;
    return outputs();
  };

  it('replaces every value in a line, whichever chunks it came in', async () => {
    await redacted(['auth tok-can', 'ary-372 at https://internal.canary.test\n']);
    expect(outputs()).toMatchObject([{ line: 'auth [secret:tok] at [env:API_URL]' }]);
  });

  it('replaces before the cut, so a value across it is never cut in two first', async () => {
    const at = MAX_LINE_CHARS - 5;
    await redacted(['x'.repeat(at) + secret + 'y'.repeat(100) + '\n']);
    const line = String(outputs()[0]?.line);
    expect(line).toHaveLength(MAX_LINE_CHARS);
    expect(line).toBe(('x'.repeat(at) + '[secret:tok]').slice(0, MAX_LINE_CHARS));
    expect(outputs()[0]).toMatchObject({ truncated: true, chars: at + secret.length + 100 });
  });

  it('shows nothing past the cut, even where a replacement is shorter than its value', async () => {
    // A long value replaced early pulls the text after the cut forward: a value that
    // starts past the cut must not leak a fragment into the line.
    const long = 'L'.repeat(1500);
    const hideLong: [string, string][] = [[long, '[secret:long]'], ...hide];
    const stream = new PassThrough();
    const done = pipeLines(stream, 'stderr', log(), { redactions: hideLong });
    stream.end(long + 'z'.repeat(MAX_LINE_CHARS - 1500) + secret + 'q'.repeat(3000) + '\n');
    await done;
    const line = String(outputs()[0]?.line);
    expect(line).toBe('[secret:long]' + 'z'.repeat(MAX_LINE_CHARS - 1500));
    expect(line).not.toMatch(/tok|canary/);
    expect(outputs()[0]).toMatchObject({ truncated: true });
  });

  it('cuts a line that replacements made longer than the cut', async () => {
    const stream = new PassThrough();
    const done = pipeLines(stream, 'stderr', log(), {
      redactions: [['abcd', '[env:A_VERY_LONG_VARIABLE_NAME]']],
    });
    stream.end('abcd '.repeat(400) + '\n');
    await done;
    const line = String(outputs()[0]?.line);
    expect(line).toHaveLength(MAX_LINE_CHARS);
    expect(line).not.toContain('abcd');
    expect(outputs()[0]).toMatchObject({ truncated: true, chars: 2000 });
  });

  it('hands the start error the line as logged', async () => {
    const tail = new LastLines();
    const stream = new PassThrough();
    const done = pipeLines(stream, 'stderr', log(), { redactions: hide, tail });
    stream.end(`bad token ${secret}\n`);
    await done;
    expect(tail.text()).toBe('bad token [secret:tok]');
  });
});

describe('LastLines, the stderr tail of a start error (#358)', () => {
  it('keeps the last lines the log showed, joined on one line', async () => {
    const tail = new LastLines();
    const stream = new PassThrough();
    const done = pipeLines(stream, 'stderr', log(), { tail });
    stream.end("starting\n\nbwrap: Can't mount proc on /proc: Operation not permitted\n");
    await done;
    expect(tail.text()).toBe(
      "starting | bwrap: Can't mount proc on /proc: Operation not permitted",
    );
  });

  it('is empty when the program wrote nothing but blank lines', () => {
    const tail = new LastLines();
    expect(tail.text()).toBeUndefined();
    tail.push('   ');
    expect(tail.text()).toBeUndefined();
  });

  it(`keeps at most ${String(START_ERROR_TAIL_CHARS)} characters, the end of the last lines`, () => {
    const tail = new LastLines();
    for (let i = 0; i < 100; i++) {
      tail.push(`line ${String(i)} ${'x'.repeat(40)}`);
    }
    tail.push('y'.repeat(1000) + ' the end');
    const text = tail.text() ?? '';
    expect(text).toHaveLength(START_ERROR_TAIL_CHARS);
    expect(text.startsWith('…')).toBe(true);
    expect(text.endsWith('y the end')).toBe(true);
  });

  it('holds bounded memory however much is written', () => {
    const tail = new LastLines();
    for (let i = 0; i < 10_000; i++) {
      tail.push('z'.repeat(50));
    }
    expect(tail.heldChars()).toBeLessThan(2 * START_ERROR_TAIL_CHARS + MAX_LINE_CHARS);
  });

  it('cuts only lines already redacted, so no fragment of a value is left at the start', async () => {
    const secret = 's3cr3t-'.repeat(10);
    const tail = new LastLines();
    const stream = new PassThrough();
    const done = pipeLines(stream, 'stderr', log(), {
      redactions: [[secret, '[secret:tok]']],
      tail,
    });
    stream.end(`token ${secret}\n${'q'.repeat(START_ERROR_TAIL_CHARS - 20)}\n`);
    await done;
    const text = tail.text() ?? '';
    expect(text).not.toMatch(/s3cr3t/);
    expect(text).toMatch(/\[secret:tok\]/);
  });

  it('takes only the lines the rate limit let into the log', async () => {
    const tail = new LastLines();
    const stream = new PassThrough();
    const done = pipeLines(stream, 'stderr', log(), {
      limiter: new OutputLimiter({ lines: 2 }),
      tail,
    });
    stream.end('one\ntwo\nthree\n');
    await done;
    expect(tail.text()).toBe('one | two');
  });

  it('settles when the stream ends, or after the wait', async () => {
    const tail = new LastLines();
    const stream = new PassThrough();
    const done = pipeLines(stream, 'stderr', log(), { tail });
    const settled = tail.settled(5_000);
    stream.end('last words\n');
    await settled;
    expect(tail.text()).toBe('last words');
    await done;
    await new LastLines().settled(10);
  });
});
