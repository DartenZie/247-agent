import { execa } from 'execa';
import { z } from 'zod';

import { errorMessage } from '../errors.js';
import { parseJsonText } from '../parse-text.js';
import { killGroup } from '../process-group.js';
import type { JsonValue } from '../store/types.js';
import { buildSandboxArgv, Sandbox, SANDBOX_STATUS_FD, sandboxExitCode } from './sandbox.js';
import { type ActionContext, NonRetryableError, type ProcessLost } from './types.js';

/**
 * docs/internal/actions.md. `cmd`, `cwd`, `env` and `stdin` take `${…}` templates; `cmd`, `cwd`
 * and `env` values render to strings, `stdin` to its raw value. `user:` is not supported.
 * `sandbox` (default from `defaults.sandbox` in agent.yaml) wraps the command in bwrap.
 */
export const ShellAction = z.strictObject({
  kind: z.literal('shell'),
  /** argv; no shell unless you spell it out (`["bash", "-c", "…"]`). */
  cmd: z.array(z.string().min(1)).min(1),
  cwd: z.string().min(1).optional(),
  /** Added to the child's environment (the daemon's minus the secrets backend's variables). */
  env: z.record(z.string(), z.string()).optional(),
  /** Written to stdin: strings verbatim, anything else as JSON. */
  stdin: z.unknown().optional(),
  result: z.enum(['json_stdout', 'text_stdout', 'exit_code']).default('text_stdout'),
  /** `none` | `bwrap` | `{backend, extra_args?, ro_binds?, rw_binds?}`; see `sandbox.ts`. */
  sandbox: Sandbox.optional(),
});

export type ShellActionConfig = z.infer<typeof ShellAction>;

/** Bytes of stdout/stderr kept per stream; the rest is discarded, not buffered. */
const MAX_BUFFER = 8 * 1024 * 1024;
/** Length of the stderr excerpt that goes into the run's error message. */
const ERROR_TAIL = 1024;
/** After SIGTERM on abort, SIGKILL if the process group is still around. */
const FORCE_KILL_AFTER_MS = 5000;

/**
 * The signals that stop the daemon (`main.ts`), so the only ones a stop may have sent the
 * child too. Another signal (SIGKILL from the OOM killer, SIGSEGV) is the child's own end.
 */
const STOP_SIGNALS: ReadonlySet<string> = new Set(['SIGTERM', 'SIGINT']);

export class ShellError extends Error implements ProcessLost {
  /**
   * Set when a stop signal the daemon did not send ended the child (`STOP_SIGNALS`;
   * `types.ts`, `ProcessLost`).
   */
  readonly processLost: string | undefined;
  constructor(
    message: string,
    readonly exitCode: number | undefined,
    readonly stderr: string,
    /** The signal that ended the child, when the daemon did not send it. */
    readonly signal?: NodeJS.Signals,
  ) {
    super(message);
    this.name = 'ShellError';
    this.processLost =
      signal !== undefined && STOP_SIGNALS.has(signal)
        ? `shell child killed by ${signal}`
        : undefined;
  }
}

/**
 * bubblewrap could not set the sandbox up or could not execute the command in it, so the
 * command never ran: told apart from the command's own exit by bwrap's status channel
 * (`--json-status-fd`, `sandboxExitCode`), never by what stderr says. Fails the run in every
 * `result` mode and is not retried: the host or the unit stops bwrap, and a retry meets
 * the same refusal (docs/internal/actions.md).
 */
export class SandboxStartError extends NonRetryableError {
  constructor(message: string) {
    super(message);
    this.name = 'SandboxStartError';
  }
}

function tail(text: string): string {
  const t = text.trimEnd();
  return t.length <= ERROR_TAIL ? t : '…' + t.slice(-ERROR_TAIL);
}

function withTail(message: string, stderr: string): string {
  const t = tail(stderr);
  return t === '' ? message : `${message}: ${t}`;
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('cancelled');
}

/**
 * Runs `cmd` as a subprocess and turns its outcome into the run result per `result`:
 * `text_stdout` (trailing newline removed), `json_stdout` (parsed; invalid JSON fails the
 * run) or `exit_code` (the number; a non-zero exit is then a result, not a failure).
 * In the other modes a non-zero exit, a signal or a spawn error fails the run with the
 * exit code and the tail of stderr. In bwrap, a sandbox that did not start the command
 * fails it in every mode (`SandboxStartError`). Aborting `ctx.signal` kills the process
 * and everything it started.
 */
export async function runShell(action: unknown, ctx: ActionContext): Promise<JsonValue> {
  const cfg = ShellAction.parse(action);
  const [file, ...args] = cfg.cmd.map((s) => ctx.renderText(s));
  if (file === undefined) {
    throw new ShellError('cmd is empty', undefined, ''); // unreachable: schema requires one
  }
  if (ctx.signal.aborted) {
    throw abortReason(ctx.signal);
  }
  const cwd = cfg.cwd === undefined ? undefined : ctx.renderText(cfg.cwd);
  const env =
    cfg.env === undefined
      ? undefined
      : Object.fromEntries(Object.entries(cfg.env).map(([k, v]) => [k, ctx.renderText(v)]));
  const stdin = ctx.render(cfg.stdin);
  const input =
    stdin === undefined ? undefined : typeof stdin === 'string' ? stdin : JSON.stringify(stdin);
  const sandbox = cfg.sandbox ?? ctx.sandbox;
  const sandboxed = sandbox !== undefined && sandbox.backend !== 'none';
  // Never the daemon's own environment: with the `env` secrets backend that is every
  // secret, whether or not this task names one (GHSA-7pxm-h374-rwf3). The child starts
  // from the scrubbed set the `env` template scope is built from, plus the action's `env`.
  const baseEnv = ctx.childEnv;

  const startedAt = Date.now();
  const spawn = sandboxed
    ? // bwrap itself is found through the scrubbed base and clears the environment for the
      // command; cwd, env and the command travel as bwrap arguments.
      {
        argv: buildSandboxArgv({
          sandbox,
          cmd: [file, ...args],
          writable: cwd,
          env: env ?? {},
          host: ctx.sandboxHost,
          statusFd: SANDBOX_STATUS_FD,
        }),
        env: baseEnv,
      }
    : {
        argv: [file, ...args],
        ...(cwd === undefined ? {} : { cwd }),
        env: { ...baseEnv, ...env },
      };
  const [spawnFile, ...spawnArgs] = spawn.argv as [string, ...string[]];
  const subprocess = execa(spawnFile, spawnArgs, {
    ...('cwd' in spawn ? { cwd: spawn.cwd } : {}),
    env: spawn.env,
    extendEnv: false,
    // Its own process group, so an abort reaches the children it starts too: a grandchild
    // that holds stdout open would otherwise keep the step, and its slots, running (#16).
    detached: true,
    ...(input === undefined ? {} : { input }),
    // bwrap's status channel (`SANDBOX_STATUS_FD`), read like stdout.
    ...(sandboxed ? { stdio: ['pipe', 'pipe', 'pipe', 'pipe'] as const } : {}),
    maxBuffer: MAX_BUFFER,
    reject: false,
    stripFinalNewline: false,
  });

  // Not execa's `cancelSignal`: it signals only the direct child, and when the spawn
  // itself failed the child has no pid and `kill()` then signals pid 0, i.e. our whole
  // process group. Guard on `pid`. SIGKILL follows even when the direct child is gone,
  // for children that ignore SIGTERM.
  let abortedBy: Error | undefined;
  const onAbort = (): void => {
    abortedBy = abortReason(ctx.signal);
    const pid = subprocess.pid;
    if (pid === undefined) {
      return;
    }
    killGroup(pid, 'SIGTERM');
    setTimeout(() => {
      killGroup(pid, 'SIGKILL');
    }, FORCE_KILL_AFTER_MS).unref();
  };
  ctx.signal.addEventListener('abort', onAbort, { once: true });
  let proc;
  try {
    proc = await subprocess;
  } finally {
    ctx.signal.removeEventListener('abort', onAbort);
  }

  ctx.log.info('shell.exited', {
    sandbox: sandboxed ? sandbox.backend : 'none',
    exit_code: proc.exitCode ?? null,
    signal: proc.signal ?? null,
    duration_ms: Date.now() - startedAt,
    stdout_bytes: Buffer.byteLength(proc.stdout),
    stderr_bytes: Buffer.byteLength(proc.stderr),
  });

  // Before any outcome, so a failed or aborted attempt keeps what it printed (#89).
  if (proc.stdout !== '') {
    ctx.output?.write('stdout', proc.stdout);
  }
  if (proc.stderr !== '') {
    ctx.output?.write('stderr', proc.stderr);
  }

  if (abortedBy !== undefined) {
    // The executor aborted us (timeout or shutdown); its reason names why.
    throw abortedBy;
  }
  if (proc.exitCode === undefined) {
    // Spawn failure (ENOENT, EACCES, bad cwd) or killed by a signal from elsewhere.
    const why =
      proc.signal === undefined
        ? (proc.originalMessage ?? proc.shortMessage ?? 'process failed to start')
        : `killed by ${proc.signal}`;
    if (sandboxed && proc.signal === undefined) {
      // In a sandbox the spawn is bwrap's own (cwd travels as --chdir): not installed, not
      // executable. No sandbox started, and a retry finds the same host.
      throw new SandboxStartError(`bwrap could not be started: ${why}`);
    }
    throw new ShellError(withTail(why, proc.stderr), undefined, proc.stderr, proc.signal);
  }
  if (sandboxed && sandboxExitCode(proc.stdio[SANDBOX_STATUS_FD] ?? '') === undefined) {
    // bwrap exited without the command having run: its stderr is bwrap's alone.
    throw new SandboxStartError(
      withTail(
        `the sandbox did not start the command (bwrap exited with code ${String(proc.exitCode)})`,
        proc.stderr,
      ),
    );
  }
  if (cfg.result === 'exit_code') {
    return proc.exitCode;
  }
  if (proc.exitCode !== 0) {
    throw new ShellError(
      withTail(`exit code ${String(proc.exitCode)}`, proc.stderr),
      proc.exitCode,
      proc.stderr,
    );
  }
  if (cfg.result === 'json_stdout') {
    // The error is stored with the run and stdout may hold a secret: it never quotes it.
    try {
      return parseJsonText(proc.stdout) as JsonValue;
    } catch (err) {
      const msg = errorMessage(err);
      throw new ShellError(`stdout is not JSON: ${msg}`, proc.exitCode, proc.stderr);
    }
  }
  return proc.stdout.replace(/\r?\n$/, '');
}
