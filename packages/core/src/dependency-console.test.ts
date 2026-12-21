import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { AcpAgent } from './connectors/acp.js';
import {
  CONSOLE_TEXT_CHARS,
  captureDependencyConsole,
  consoleText,
  type ConsoleMethod,
} from './dependency-console.js';
import { createLogger, type Logger } from './log.js';

const FIXTURES = new URL('../test/fixtures/', import.meta.url).pathname;
const DIST = new URL('../dist/', import.meta.url).pathname;

type Fake = Record<ConsoleMethod, (...args: unknown[]) => void>;

function fakeConsole(): { target: Fake; printed: unknown[][] } {
  const printed: unknown[][] = [];
  const say = (...args: unknown[]): void => {
    printed.push(args);
  };
  return {
    target: { error: say, warn: say, log: say, info: say, debug: say, dir: say },
    printed,
  };
}

function recorder(): { log: Logger; lines: Record<string, unknown>[] } {
  const lines: Record<string, unknown>[] = [];
  return {
    log: createLogger({
      level: 'debug',
      sink: (l) => lines.push(JSON.parse(l) as Record<string, unknown>),
    }),
    lines,
  };
}

describe('consoleText', () => {
  it('keeps the first line, takes quoted spans out and cuts at a quote left open', () => {
    expect(consoleText('Invalid message')).toBe('Invalid message');
    expect(consoleText('(node:1) Warning: w\n(Use `node --trace-warnings ...`)')).toBe(
      '(node:1) Warning: w',
    );
    expect(consoleText('unknown format "x-canary" ignored in schema at path "#/a-canary"')).toBe(
      'unknown format … ignored in schema at path …',
    );
    expect(consoleText("The model 'm-canary' is deprecated")).toBe('The model … is deprecated');
    expect(consoleText('Tool name validation warning for "a\nb-canary":')).toBe(
      'Tool name validation warning for …',
    );
    expect(consoleText('x'.repeat(CONSOLE_TEXT_CHARS + 50))).toBe(
      'x'.repeat(CONSOLE_TEXT_CHARS) + '…',
    );
  });
});

describe('captureDependencyConsole (#375)', () => {
  it('logs each call as dependency.console with the method, the first words and a count, never the rest', () => {
    const { target, printed } = fakeConsole();
    const { log, lines } = recorder();
    const restore = captureDependencyConsole({ log, target });
    target.error('Invalid message', { message: { result: 'canary-375' } });
    target.warn({ canary: '375' });
    target.log('%s: %s', 'canary-375', 'more');
    target.info();
    target.debug('d');
    target.dir({ canary: 375 }, { depth: null });
    restore();
    expect(printed).toEqual([]);
    expect(lines).toMatchObject([
      {
        level: 'warn',
        msg: 'dependency.console',
        method: 'error',
        text: 'Invalid message',
        more: 1,
      },
      { level: 'warn', method: 'warn', text: null, more: 0 },
      { level: 'info', method: 'log', text: '%s: %s', more: 2 },
      { level: 'info', method: 'info', text: null, more: 0 },
      { level: 'debug', method: 'debug', text: 'd', more: 0 },
      { level: 'debug', method: 'dir', text: null, more: 1 },
    ]);
    expect(JSON.stringify(lines)).not.toContain('canary');
  });

  it('puts the original methods back', () => {
    const { target, printed } = fakeConsole();
    const before = { ...target };
    const restore = captureDependencyConsole({ log: recorder().log, target });
    expect(target.error).not.toBe(before.error);
    restore();
    expect(target).toEqual(before);
    target.error('after');
    expect(printed).toEqual([['after']]);
  });

  it('logs at most `lines` per window and counts the rest once', () => {
    const { target } = fakeConsole();
    const { log, lines } = recorder();
    let now = 0;
    const restore = captureDependencyConsole({
      log,
      target,
      lines: 2,
      windowMs: 1000,
      clock: () => now,
    });
    for (let i = 0; i < 5; i++) {
      target.error('flood');
    }
    now = 1000;
    target.error('next window');
    restore();
    expect(lines.map((l) => l.msg)).toEqual([
      'dependency.console',
      'dependency.console',
      'dependency.console_dropped',
      'dependency.console',
    ]);
    expect(lines[2]).toMatchObject({ level: 'warn', lines: 3, limit: 2, window_ms: 1000 });
  });

  it('never throws into the caller when the logger fails, nor loops when it prints', () => {
    const { target } = fakeConsole();
    const failing: Logger = {
      ...createLogger(),
      warn: () => {
        throw new Error('sink gone');
      },
    };
    let restore = captureDependencyConsole({ log: failing, target });
    expect(() => {
      target.error('x');
    }).not.toThrow();
    restore();
    const calls: string[] = [];
    const printing: Logger = {
      ...createLogger(),
      warn: (msg) => {
        calls.push(msg);
        target.error('from the logger');
      },
    };
    restore = captureDependencyConsole({ log: printing, target });
    target.error('x');
    restore();
    expect(calls).toEqual(['dependency.console']);
  });

  it("keeps an agent's malformed messages out of the console, stderr and the log", async () => {
    const canary = 'key-canary-375-capture';
    const { log, lines } = recorder();
    const stderr: string[] = [];
    const write = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderr.push(String(chunk));
      return true;
    });
    const restore = captureDependencyConsole({ log });
    const dir = mkdtempSync(join(tmpdir(), 'oa-dc-'));
    let agent: AcpAgent | undefined;
    try {
      agent = await AcpAgent.spawn({
        exec: ['node', `${FIXTURES}fake-acp.ts`],
        env: { PATH: process.env.PATH ?? '', FAKE_KEY: canary },
        log: createLogger({ sink: () => undefined }),
      });
      const session = await agent.openSession({
        cwd: dir,
        signal: new AbortController().signal,
        log: createLogger({ sink: () => undefined }),
        onPermission: () => 'yes',
      });
      const gen = session.prompt('[[stray: FAKE_KEY]]');
      while (!(await gen.next()).done) {
        // drain
      }
      session.close();
    } finally {
      restore();
      write.mockRestore();
      agent?.kill('SIGTERM');
      await agent?.exited;
      rmSync(dir, { recursive: true, force: true });
    }
    expect(lines.map((l) => l.text)).toEqual([
      'Invalid message',
      'Got response to unknown request',
      'Error handling notification',
    ]);
    expect(JSON.stringify(lines)).not.toContain(canary);
    expect(stderr.join('')).not.toContain(canary);
  });

  it('leaves an uncaught exception and an unhandled rejection to Node, which prints them on stderr', () => {
    const run = (end: string) =>
      spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          [
            `import { captureDependencyConsole } from ${JSON.stringify(`${DIST}dependency-console.js`)};`,
            `import { createLogger } from ${JSON.stringify(`${DIST}log.js`)};`,
            'captureDependencyConsole({ log: createLogger() });',
            end,
          ].join('\n'),
        ],
        { encoding: 'utf8', timeout: 10_000 },
      );
    const thrown = run("setTimeout(() => { throw new Error('crash-375-thrown'); });");
    expect(thrown.status).toBe(1);
    expect(thrown.stderr).toContain('Error: crash-375-thrown');
    const rejected = run("void Promise.reject(new Error('crash-375-rejected'));");
    expect(rejected.status).toBe(1);
    expect(rejected.stderr).toContain('Error: crash-375-rejected');
  });
});
