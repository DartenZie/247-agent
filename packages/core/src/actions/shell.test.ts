import { fileURLToPath } from 'node:url';

import { execaSync } from 'execa';
import { afterEach, describe, expect, it } from 'vitest';

import type { JsonValue } from '../store/types.js';
import type { SandboxConfig } from './sandbox.js';
import { runShell, SandboxStartError, ShellAction, ShellError } from './shell.js';
import { testContext } from './testing.js';
import { type ActionContext, isRetryable } from './types.js';

function ctx(signal: AbortSignal = new AbortController().signal): ActionContext {
  return testContext({ signal });
}

const run = (action: Record<string, unknown>, c = ctx()): Promise<JsonValue> =>
  runShell({ kind: 'shell', ...action }, c);

describe('ShellAction schema', () => {
  it('requires a non-empty argv and defaults result to text_stdout', () => {
    expect(ShellAction.parse({ kind: 'shell', cmd: ['true'] }).result).toBe('text_stdout');
    expect(ShellAction.safeParse({ kind: 'shell', cmd: [] }).success).toBe(false);
    expect(ShellAction.safeParse({ kind: 'shell' }).success).toBe(false);
    expect(ShellAction.safeParse({ kind: 'shell', cmd: ['x'], user: 'root' }).success).toBe(false);
  });

  it('accepts sandbox as a name or an object', () => {
    const short = ShellAction.parse({ kind: 'shell', cmd: ['x'], sandbox: 'bwrap' });
    expect(short.sandbox).toMatchObject({ backend: 'bwrap', ro_binds: [] });
    const long = { kind: 'shell', cmd: ['x'], sandbox: { backend: 'bwrap', ro_binds: ['/opt'] } };
    expect(ShellAction.safeParse(long).success).toBe(true);
    expect(ShellAction.safeParse({ kind: 'shell', cmd: ['x'], sandbox: 'chroot' }).success).toBe(
      false,
    );
  });
});

const hasBwrap = execaSync('bwrap', ['--version'], { reject: false }).exitCode === 0;
// CI and scripts/linux-test.sh set this, so a broken bwrap fails instead of skipping silently.
if (!hasBwrap && process.env.OA_REQUIRE_BWRAP === '1') {
  throw new Error(
    'OA_REQUIRE_BWRAP=1 but bwrap does not run here; the sandbox tests would be skipped',
  );
}
const bwrapDefault: SandboxConfig = {
  backend: 'bwrap',
  extra_args: [],
  ro_binds: [],
  rw_binds: [],
};

describe('runShell with sandbox: bwrap', () => {
  it.skipIf(!hasBwrap)('hides the daemon env and pids and keeps cwd writable', async () => {
    const dir = process.cwd();
    const out = await run({
      cmd: ['sh', '-c', 'echo "$OA_SECRET_X|$PWD|$FOO|$$|$(cat /proc/1/comm)"'],
      cwd: dir,
      env: { FOO: 'bar' },
      sandbox: 'bwrap',
    });
    // No inherited secret, cwd bound at the same path, action env present, and a pid
    // namespace of its own: bwrap's init is pid 1, the command pid 2.
    expect(out).toBe(`|${dir}|bar|2|bwrap`);
  });

  it.skipIf(!hasBwrap)('applies the context default when the action has none', async () => {
    const c = testContext({ signal: new AbortController().signal, sandbox: bwrapDefault });
    await expect(run({ cmd: ['sh', '-c', 'echo $HOME'] }, c)).resolves.toBe('/tmp');
  });

  it('runs unsandboxed with sandbox: none even when the context has a default', async () => {
    const c = testContext({ signal: new AbortController().signal, sandbox: bwrapDefault });
    await expect(run({ cmd: ['sh', '-c', 'echo ok'], sandbox: 'none' }, c)).resolves.toBe('ok');
  });

  // Against the real bubblewrap: its status channel tells a command that ran from a
  // sandbox that never started (#359).
  it.skipIf(!hasBwrap)('returns the command exit code through the status channel', async () => {
    await expect(
      run({
        cmd: ['sh', '-c', 'echo "bwrap: not me" >&2; exit 3'],
        result: 'exit_code',
        sandbox: 'bwrap',
      }),
    ).resolves.toBe(3);
    await expect(run({ cmd: ['true'], result: 'exit_code', sandbox: 'bwrap' })).resolves.toBe(0);
  });

  it.skipIf(!hasBwrap)('fails, not returns 1, when bwrap cannot set the sandbox up', async () => {
    const err = await run({
      cmd: ['true'],
      result: 'exit_code',
      sandbox: { backend: 'bwrap', ro_binds: ['/nonexistent/oa-test-359'] },
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SandboxStartError);
    expect(isRetryable(err)).toBe(false);
    expect(String(err)).toMatch(/bwrap: .*\/nonexistent\/oa-test-359/);
  });

  it.skipIf(!hasBwrap)('fails when the command cannot be executed in the sandbox', async () => {
    const err = await run({
      cmd: ['/nonexistent/oa-test-359'],
      result: 'exit_code',
      sandbox: 'bwrap',
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SandboxStartError);
    expect(String(err)).toMatch(/bwrap: execvp \/nonexistent\/oa-test-359/);
  });
});

describe('runShell in a sandbox that does not start (#359)', () => {
  const BIN = new URL('../../test/fixtures/bin', import.meta.url).pathname;
  /** The fake bwrap first on PATH; with `fail`, it fails as bwrap under the unit option does. */
  const fake = (fail?: string): ActionContext =>
    testContext({
      signal: new AbortController().signal,
      sandbox: bwrapDefault,
      childEnv: {
        PATH: `${BIN}:${process.env.PATH ?? ''}`,
        ...(fail === undefined ? {} : { FAKE_BWRAP_FAIL: fail }),
      },
    });
  const PROC = "Can't mount proc on /proc: Operation not permitted";

  for (const result of ['exit_code', 'text_stdout', 'json_stdout'] as const) {
    it(`fails the run with bwrap's message, not retried, for result: ${result}`, async () => {
      const err = await run({ cmd: ['true'], result }, fake(PROC)).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(SandboxStartError);
      expect(err).not.toBeInstanceOf(ShellError);
      expect(isRetryable(err)).toBe(false);
      expect((err as Error).message).toBe(
        `the sandbox did not start the command (bwrap exited with code 1): bwrap: ${PROC}`,
      );
    });
  }

  it('fails without a retry when bwrap itself cannot be spawned', async () => {
    const c = testContext({
      signal: new AbortController().signal,
      sandbox: bwrapDefault,
      childEnv: { PATH: '/nonexistent/oa-test-359' },
    });
    const err = await run({ cmd: ['true'], result: 'exit_code' }, c).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SandboxStartError);
    expect(isRetryable(err)).toBe(false);
    expect((err as Error).message).toMatch(/^bwrap could not be started: .*ENOENT/);
  });

  it('returns exit code 1 of a command that ran, as without a sandbox', async () => {
    await expect(run({ cmd: ['sh', '-c', 'exit 1'], result: 'exit_code' }, fake())).resolves.toBe(
      1,
    );
  });

  it('is not fooled by a command that prints what bwrap would', async () => {
    const cmd = ['sh', '-c', `echo "bwrap: ${PROC}" >&2; exit 1`];
    await expect(run({ cmd, result: 'exit_code' }, fake())).resolves.toBe(1);
    const err = await run({ cmd }, fake()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ShellError);
    expect(isRetryable(err)).toBe(true);
  });

  it('hands what bwrap printed to ctx.output', async () => {
    const written: string[] = [];
    const c = {
      ...fake(PROC),
      output: { write: (stream: string, text: string) => written.push(`${stream}:${text}`) },
    };
    await expect(run({ cmd: ['true'] }, c)).rejects.toThrow(SandboxStartError);
    expect(written).toEqual([`stderr:bwrap: ${PROC}\n`]);
  });
});

describe('runShell', () => {
  it('returns stdout without its final newline by default', async () => {
    await expect(run({ cmd: ['printf', 'hi\\n'] })).resolves.toBe('hi');
    await expect(run({ cmd: ['printf', 'a\\nb'] })).resolves.toBe('a\nb');
  });

  it('hands the shell a literal ${ written as $${', async () => {
    const script = 'echo "$${1:-0}|$${2:-none}|$${#3}"';
    const c = testContext({ scope: { run: { id: 'run_1' } } });
    const cmd = ['sh', '-c', script, 'sh', '${run.id}', '${run.none}', 'abc'];
    await expect(run({ cmd }, c)).resolves.toBe('run_1|none|3');
  });

  it('parses stdout as JSON for json_stdout', async () => {
    await expect(run({ cmd: ['echo', '{"a":[1,2]}'], result: 'json_stdout' })).resolves.toEqual({
      a: [1, 2],
    });
    await expect(run({ cmd: ['echo', 'nope'], result: 'json_stdout' })).rejects.toThrow(
      /stdout is not JSON/,
    );
  });

  it('says where stdout is not JSON without quoting it', async () => {
    const canary = 'sk-canary-on-stdout';
    const err = await run({
      cmd: ['printf', `{"ok": true,\\n "token": ${canary}}`],
      result: 'json_stdout',
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ShellError);
    expect((err as ShellError).message).toBe(
      'stdout is not JSON: JSON syntax error at line 2, column 11: unexpected token',
    );
    expect((err as ShellError).cause).toBeUndefined();
  });

  it('returns the exit code, even non-zero, for exit_code', async () => {
    await expect(run({ cmd: ['sh', '-c', 'exit 3'], result: 'exit_code' })).resolves.toBe(3);
    await expect(run({ cmd: ['true'], result: 'exit_code' })).resolves.toBe(0);
  });

  it('fails on a non-zero exit with the tail of stderr', async () => {
    const err = await run({ cmd: ['sh', '-c', 'echo boom >&2; exit 2'] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ShellError);
    expect((err as ShellError).message).toBe('exit code 2: boom');
    expect((err as ShellError).exitCode).toBe(2);
  });

  describe('marks a death by a signal that stops the daemon as a lost process', () => {
    const killedBy = (signal: string): Promise<ShellError> =>
      run({ cmd: ['sh', '-c', `kill -${signal} $$`] }).then(
        () => expect.fail('the command should have died'),
        (e: unknown) => e as ShellError,
      );

    for (const signal of ['TERM', 'INT']) {
      it(`SIG${signal}`, async () => {
        const err = await killedBy(signal);
        expect(err).toBeInstanceOf(ShellError);
        expect(err.message).toBe(`killed by SIG${signal}`);
        expect(err.processLost).toBe(`shell child killed by SIG${signal}`);
      });
    }

    // SIGKILL is the OOM killer's, SIGSEGV a crash: neither is the stop's signal.
    for (const signal of ['KILL', 'SEGV']) {
      it(`but not SIG${signal}`, async () => {
        const err = await killedBy(signal);
        expect(err).toBeInstanceOf(ShellError);
        expect(err.message).toBe(`killed by SIG${signal}`);
        expect(err.processLost).toBeUndefined();
      });
    }

    it('nor an exit code', async () => {
      const err = await run({ cmd: ['sh', '-c', 'exit 143'] }).catch((e: unknown) => e);
      expect((err as ShellError).processLost).toBeUndefined();
    });
  });

  describe('hands what the command printed to ctx.output', () => {
    function recording(signal?: AbortSignal): {
      c: ActionContext;
      seen: [string, string][];
    } {
      const seen: [string, string][] = [];
      const output = {
        write: (stream: 'stdout' | 'stderr', text: string) => {
          seen.push([stream, text]);
        },
      };
      return { c: testContext({ output, ...(signal ? { signal } : {}) }), seen };
    }

    it('on success, stdout and stderr both', async () => {
      const { c, seen } = recording();
      await run({ cmd: ['sh', '-c', 'echo out; echo err >&2'] }, c);
      expect(seen).toEqual([
        ['stdout', 'out\n'],
        ['stderr', 'err\n'],
      ]);
    });

    it('on a failed exit', async () => {
      const { c, seen } = recording();
      await expect(
        run({ cmd: ['sh', '-c', 'echo half; echo boom >&2; exit 2'] }, c),
      ).rejects.toThrow('exit code 2: boom');
      expect(seen).toEqual([
        ['stdout', 'half\n'],
        ['stderr', 'boom\n'],
      ]);
    });

    it('up to the moment an abort killed it', async () => {
      const controller = new AbortController();
      const { c, seen } = recording(controller.signal);
      const p = run({ cmd: ['sh', '-c', 'echo started; exec sleep 30'] }, c);
      setTimeout(() => {
        controller.abort(new Error('timed out'));
      }, 200);
      await expect(p).rejects.toThrow('timed out');
      expect(seen).toEqual([['stdout', 'started\n']]);
    });
  });

  it('writes stdin verbatim for strings and as JSON otherwise', async () => {
    await expect(run({ cmd: ['cat'], stdin: 'raw text' })).resolves.toBe('raw text');
    await expect(run({ cmd: ['cat'], stdin: { a: 1 } })).resolves.toBe('{"a":1}');
  });

  it('applies env and cwd', async () => {
    await expect(
      run({ cmd: ['sh', '-c', 'echo "$FOO $(pwd)"'], env: { FOO: 'bar' }, cwd: '/' }),
    ).resolves.toBe('bar /');
  });

  it('fails on a spawn error without touching anything else', async () => {
    await expect(run({ cmd: ['/nonexistent/binary'] })).rejects.toThrow(/ENOENT/);
    await expect(run({ cmd: ['true'], cwd: '/nonexistent/dir' })).rejects.toThrow(/ENOENT|cwd/);
  });

  it('survives an abort that arrives while the spawn is failing', async () => {
    // Regression: kill() on a child that never spawned signals pid 0 = our process group.
    const controller = new AbortController();
    const p = run({ cmd: ['true'], cwd: '/nonexistent/dir' }, ctx(controller.signal));
    controller.abort(new Error('stop'));
    await expect(p).rejects.toThrow('stop');
  });

  it('kills the process when the signal aborts and rethrows the reason', async () => {
    const controller = new AbortController();
    const started = Date.now();
    const p = run({ cmd: ['sleep', '30'] }, ctx(controller.signal));
    setTimeout(() => {
      controller.abort(new Error('timed out'));
    }, 50);
    await expect(p).rejects.toThrow('timed out');
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('kills the whole process tree on abort, not only the direct child', async () => {
    // Regression for #16: a grandchild kept stdout open, so the step waited for it.
    const controller = new AbortController();
    const started = Date.now();
    const p = run(
      { cmd: ['sh', '-c', "sh -c 'sleep 30; echo inner'; echo done"] },
      ctx(controller.signal),
    );
    setTimeout(() => {
      controller.abort(new Error('timed out'));
    }, 200);
    await expect(p).rejects.toThrow('timed out');
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('kills a background child on abort', async () => {
    const controller = new AbortController();
    const started = Date.now();
    const p = run({ cmd: ['sh', '-c', 'sleep 30 & sleep 30; echo done'] }, ctx(controller.signal));
    setTimeout(() => {
      controller.abort(new Error('stopping'));
    }, 200);
    await expect(p).rejects.toThrow('stopping');
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('does not spawn at all when already aborted', async () => {
    const controller = new AbortController();
    controller.abort(new Error('already'));
    await expect(run({ cmd: ['true'] }, ctx(controller.signal))).rejects.toThrow('already');
  });
});

describe('runShell without a sandbox', () => {
  const saved = { ...process.env };
  afterEach(() => {
    delete process.env.OA_SECRET_X;
    delete process.env.NOT_FOR_CHILDREN;
    delete process.env.CREDENTIALS_DIRECTORY;
    delete process.env.PLAIN;
    Object.assign(process.env, saved);
  });

  it('starts the command from the context child environment plus env, not the daemon environment', async () => {
    process.env.OA_SECRET_X = 'leaked';
    process.env.NOT_FOR_CHILDREN = 'daemon';
    const c = testContext({
      signal: new AbortController().signal,
      childEnv: { PATH: process.env.PATH ?? '/usr/bin:/bin', FROM_DAEMON: 'yes' },
    });
    await expect(
      run(
        {
          cmd: ['sh', '-c', 'echo "$OA_SECRET_X|$NOT_FOR_CHILDREN|$FROM_DAEMON|$FOO"'],
          env: { FOO: 'bar' },
        },
        c,
      ),
    ).resolves.toBe('||yes|bar');
  });
});

// The script agents start from (skills/247-agent-tasks): `skills/` is outside eslint and tsc.
describe('the Node script template of the 247-agent-tasks skill', () => {
  const script = fileURLToPath(
    new URL('../../../../skills/247-agent-tasks/references/script.mjs', import.meta.url),
  );
  const cmd = [process.execPath, script];

  it('reads stdin larger than a socket buffer', async () => {
    const stdin = { text: 'ž'.repeat(1_000_000), n: 1 };
    await expect(run({ cmd, stdin, result: 'json_stdout' })).resolves.toEqual({
      received: ['text', 'n'],
    });
  });

  it('fails the run on stdin that is not JSON', async () => {
    await expect(run({ cmd, stdin: 'not json', result: 'json_stdout' })).rejects.toThrow(
      /exit code 1: .*JSON/,
    );
  });
});
