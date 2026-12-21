import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';

import type { ConnectorConfig } from '../config/connector.js';
import type { TaskConfig } from '../config/schema.js';
import { taskActions } from '../config/walk.js';
import { sandboxOf } from '../connectors/child-env.js';
import { scrubEnv } from '../secrets/secrets.js';
import {
  buildSandboxArgv,
  type PathProbe,
  SANDBOX_STATUS_FD,
  type SandboxConfig,
  type SandboxHost,
} from './sandbox.js';

/** Which sandbox to try: the host's layout, and whether it gets a network namespace. */
export interface BwrapProbeTarget {
  /** What every sandbox hides and shows here (`sandboxHost`); nothing when absent. */
  host?: SandboxHost | undefined;
  /** Adds `--unshare-net`, as an agent program with `sandbox.network` gets (`bwrapNeedsNet`). */
  net?: boolean | undefined;
  /**
   * What bwrap itself runs with, as a sandboxed `shell` step's bwrap does: the daemon's
   * scrubbed environment (`ctx.childEnv`), never its own (#374). bwrap is found through
   * its `PATH`. Defaults to `scrubEnv(process.env)`, the scrub of the default backend.
   */
  env?: Readonly<Record<string, string>> | undefined;
}

/** Runs the probe with `env` as bwrap's environment; tests pass a stub. */
export type ProbeRun = (
  argv: readonly string[],
  env: Readonly<Record<string, string>>,
) => Promise<{
  status?: number | null;
  /** The signal that ended bwrap, such as `SIGSYS` from a seccomp filter. */
  signal?: string | null;
  stderr?: string;
  error?: NodeJS.ErrnoException;
}>;

export type BwrapProbeResult = { ok: true } | { ok: false; cause: string };

export interface BwrapProbeOptions extends BwrapProbeTarget {
  run?: ProbeRun | undefined;
  /** A sysctl by its dotted name (`kernel.unprivileged_userns_clone`); undefined when absent. */
  readSysctl?: ((name: string) => string | undefined) | undefined;
  /** Where `PATH` and `LANG` come from; defaults to the daemon's environment. */
  hostEnv?: NodeJS.ProcessEnv | undefined;
  /** Filesystem probe for the argv builder; tests pass a stub. */
  paths?: PathProbe | undefined;
}

/**
 * The probe's argv: `true` in the sandbox `buildSandboxArgv` builds for a `shell` step
 * without `cwd` on this host, so it has the namespaces and mounts every real one has
 * (`--proc`, `--dev`, `--tmpfs`, the OS and install binds, the host's masks, the status
 * channel) and fails where they fail. A test in `bwrap-probe.test.ts` fails when the
 * builder gains an option this argv does not exercise.
 */
export function bwrapProbeArgv(
  opts: BwrapProbeTarget & Pick<BwrapProbeOptions, 'hostEnv' | 'paths'> = {},
): string[] {
  return buildSandboxArgv({
    sandbox: { backend: 'bwrap', extra_args: [], ro_binds: [], rw_binds: [] },
    cmd: ['true'],
    writable: undefined,
    env: {},
    host: opts.host,
    hostEnv: opts.hostEnv,
    net: opts.net === true ? {} : undefined,
    probe: opts.paths,
    statusFd: SANDBOX_STATUS_FD,
  });
}

const PROBE_TIMEOUT_MS = 10_000;

/**
 * Spawns the probe with the status channel open and only `env`, as a `shell` step does
 * (`shell.ts`).
 */
const defaultRun: ProbeRun = (argv, env) =>
  new Promise((resolve) => {
    const child = spawn(argv[0] ?? 'bwrap', argv.slice(1), {
      env,
      stdio: ['ignore', 'ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk;
    });
    // Read and dropped: the probe's verdict is bwrap's exit status (`true` exits 0).
    child.stdio[SANDBOX_STATUS_FD]?.on('data', () => undefined);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, PROBE_TIMEOUT_MS);
    child.once('error', (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      resolve({ error });
    });
    child.once('close', (status, signal) => {
      clearTimeout(timer);
      if (timedOut) {
        resolve({
          status: null,
          signal: null,
          stderr: `timed out after ${String(PROBE_TIMEOUT_MS / 1000)} s`,
        });
        return;
      }
      resolve({ status, signal, stderr });
    });
  });

const defaultReadSysctl = (name: string): string | undefined => {
  try {
    return readFileSync(`/proc/sys/${name.replaceAll('.', '/')}`, 'utf8').trim();
  } catch {
    return undefined;
  }
};

/** One argument as a POSIX shell reads it back. */
function shellQuote(arg: string): string {
  return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`;
}

/**
 * What a unit option or a host setting makes bwrap print, and what to change. Each was
 * seen on Debian 13 (systemd 257, bubblewrap 0.12.0) with the option alone in the
 * daemon's unit. Checked before the user-namespace causes: "Operation not permitted" is
 * in both.
 */
const UNIT_CAUSES: readonly { said: RegExp; why: string }[] = [
  {
    // A fresh /proc is refused in a user namespace while part of the outer one is covered.
    said: /Can't mount proc on \/proc/,
    why: 'the service unit hides part of /proc, so bwrap cannot mount its own: remove ProtectKernelTunables=yes, ProtectKernelLogs=yes and any ReadOnlyPaths= or InaccessiblePaths= under /proc from the unit',
  },
  {
    // systemd refuses openat2 with ENOSYS under RestrictSUIDSGID=yes.
    said: /Function not implemented/,
    why: 'a seccomp filter of the service unit refuses a call bwrap makes: remove RestrictSUIDSGID=yes from the unit',
  },
  {
    said: /\/proc\/sys\/kernel\/overflow[ug]id/,
    why: 'the service unit hides /proc/sys: remove ProcSubset=pid from the unit',
  },
];

/**
 * Whether bubblewrap can start a sandbox on this host, as the daemon's own user, under the
 * daemon's own unit (docs/internal/security.md): runs `bwrapProbeArgv` and, when it fails,
 * returns bwrap's message and the most likely cause. The daemon runs it at start and on
 * reload when anything is configured with `sandbox: bwrap` and logs
 * `core.sandbox_unavailable`, so an operator learns about a missing package, a host policy
 * on user namespaces or a unit option that stops bwrap before the first sandboxed run fails.
 */
export async function probeBwrap(opts: BwrapProbeOptions = {}): Promise<BwrapProbeResult> {
  const run = opts.run ?? defaultRun;
  const sysctl = opts.readSysctl ?? defaultReadSysctl;
  const argv = bwrapProbeArgv(opts);
  const manual = `check by hand as the service user, under the same unit options: ${argv.map(shellQuote).join(' ')}`;
  const r = await run(argv, opts.env ?? scrubEnv(process.env));
  if (r.error !== undefined) {
    if (r.error.code === 'ENOENT') {
      return {
        ok: false,
        cause: 'bwrap is not installed or not on PATH: apt install bubblewrap',
      };
    }
    return { ok: false, cause: `bwrap could not be started: ${r.error.message}; ${manual}` };
  }
  if (r.status === 0) {
    return { ok: true };
  }
  const stderr = (r.stderr ?? '').trim();
  const signal = r.signal ?? undefined;
  const said =
    signal === undefined
      ? stderr || `exit status ${String(r.status)}`
      : [`killed by ${signal}`, stderr].filter((s) => s !== '').join(': ');
  let why: string;
  const unit = UNIT_CAUSES.find((c) => c.said.test(said));
  // Only a failure to create the user namespace points at the host's userns policy.
  const userns = /uid map|No permissions to creat|Operation not permitted|Permission denied/.test(
    said,
  );
  if (unit !== undefined) {
    why = unit.why;
  } else if (signal === 'SIGSYS') {
    why =
      'a seccomp filter of the service unit kills bwrap: a SystemCallFilter= in the unit must also allow @mount';
  } else if (!userns) {
    why = manual;
  } else if (sysctl('kernel.apparmor_restrict_unprivileged_userns') === '1') {
    why =
      'AppArmor restricts unprivileged user namespaces (kernel.apparmor_restrict_unprivileged_userns=1, the Ubuntu 23.10+ default): add an AppArmor profile for bwrap that allows userns';
  } else if (sysctl('kernel.unprivileged_userns_clone') === '0') {
    why = 'unprivileged user namespaces are off (kernel.unprivileged_userns_clone=0): set it to 1';
  } else if (sysctl('user.max_user_namespaces') === '0') {
    why = 'user namespaces are off (user.max_user_namespaces=0): raise it';
  } else {
    why = manual;
  }
  return { ok: false, cause: `bwrap cannot start a sandbox (${said}); ${why}` };
}

/**
 * Whether a sandbox under this config gets a network namespace of its own from the builder:
 * an `acp` connector in bwrap with `sandbox.network`.
 */
export function bwrapNeedsNet(manifests: readonly ConnectorConfig[]): boolean {
  return manifests.some((m) => sandboxOf(m)?.network !== undefined);
}

/**
 * What runs in bwrap under this config, as `task <name>` and `connector <name>`: tasks with
 * a `shell` action (their own or a sequence step's) whose sandbox, or else
 * `defaults.sandbox`, is bwrap, and `acp` connectors with a bwrap sandbox.
 */
export function bwrapUsers(
  tasks: readonly TaskConfig[],
  defaultSandbox: SandboxConfig | undefined,
  manifests: readonly ConnectorConfig[],
): string[] {
  const users: string[] = [];
  for (const task of tasks) {
    const boxed = taskActions(task, 'action').some(
      ({ action }) =>
        action.kind === 'shell' && (action.sandbox ?? defaultSandbox)?.backend === 'bwrap',
    );
    if (boxed) {
      users.push(`task ${task.name}`);
    }
  }
  for (const m of manifests) {
    if (m.transport === 'acp' && m.sandbox?.backend === 'bwrap') {
      users.push(`connector ${m.name}`);
    }
  }
  return users;
}
