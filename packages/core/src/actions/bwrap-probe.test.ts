import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { execaSync } from 'execa';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { ConnectorConfig } from '../config/connector.js';
import type { TaskConfig } from '../config/schema.js';
import {
  buildSandboxArgv,
  type PathProbe,
  SANDBOX_STATUS_FD,
  type SandboxArgvOptions,
  type SandboxConfig,
  type SandboxHost,
} from './sandbox.js';
import {
  bwrapNeedsNet,
  bwrapProbeArgv,
  bwrapUsers,
  probeBwrap,
  type ProbeRun,
} from './bwrap-probe.js';

const ok: ProbeRun = () => Promise.resolve({ status: 0, stderr: '' });
const failing =
  (stderr: string): ProbeRun =>
  () =>
    Promise.resolve({ status: 1, stderr });
const noSysctl = () => undefined;

/** A merged-/usr Debian, with the daemon's config file and database on it. */
const paths: PathProbe = (path) => {
  if (path === '/bin' || path === '/lib') {
    return { kind: 'symlink', target: `usr${path}` };
  }
  if (path === '/lib64') {
    return undefined;
  }
  if (path.endsWith('.yaml') || path.endsWith('.db')) {
    return { kind: 'file' };
  }
  return { kind: 'dir' };
};
const host: SandboxHost = {
  protected: [
    { path: '/etc/247-agent/agent.yaml', what: 'config file' },
    { path: '/opt/247-agent/state.db', what: 'database' },
  ],
  masks: ['/etc/247-agent', '/run/247-agent'],
  ro_binds: ['/opt/247-agent'],
};
const hostEnv = { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' };

/** The options before `--`: what bwrap sets up, without the command. */
const flags = (argv: readonly string[]): Set<string> =>
  new Set(argv.slice(0, argv.indexOf('--')).filter((a) => a.startsWith('--')));

describe('probeBwrap', () => {
  it('runs `true` in the sandbox the daemon builds for a step, /proc and all (#344)', async () => {
    const seen: string[][] = [];
    const result = await probeBwrap({
      host,
      hostEnv,
      paths,
      run: (argv, env) => {
        seen.push([...argv]);
        return ok(argv, env);
      },
      readSysctl: noSysctl,
    });
    expect(result).toEqual({ ok: true });
    expect(seen).toEqual([
      buildSandboxArgv({
        sandbox: { backend: 'bwrap', extra_args: [], ro_binds: [], rw_binds: [] },
        cmd: ['true'],
        writable: undefined,
        env: {},
        host,
        hostEnv,
        probe: paths,
        statusFd: SANDBOX_STATUS_FD,
      }),
    ]);
    const argv = seen[0] ?? [];
    for (const mount of [
      ['--proc', '/proc'],
      ['--dev', '/dev'],
      ['--tmpfs', '/tmp'],
      ['--ro-bind', '/usr', '/usr'],
      ['--ro-bind', '/opt/247-agent', '/opt/247-agent'],
      ['--tmpfs', '/etc/247-agent'],
    ]) {
      expect(argv.join(' ')).toContain(mount.join(' '));
    }
    expect(argv).not.toContain('--unshare-net');
  });

  it('adds the network namespace when a sandbox gets one', () => {
    const argv = bwrapProbeArgv({ host, hostEnv, paths, net: true });
    expect(argv).toContain('--unshare-net');
    expect(argv.slice(argv.indexOf('--'))).toEqual(['--', 'true']);
  });

  it('exercises every option the sandbox builder can give bwrap', () => {
    // Every option set, so a flag behind a new one shows up here; `Required` makes a new
    // option a type error in this test until it is set. `extra_args` stays empty: they are
    // the config's own, not the builder's.
    const everything: Required<SandboxArgvOptions> = {
      sandbox: { backend: 'bwrap', extra_args: [], ro_binds: ['/srv/ro'], rw_binds: ['/srv/rw'] },
      cmd: ['agent'],
      writable: '/var/lib/247-agent/work',
      cwd: '/var/lib/247-agent/work',
      home: '/var/lib/247-agent/work/.home',
      env: { KEY: 'v' },
      host,
      hostEnv,
      net: { proxySocket: '/run/247-agent/core.sock.net/1.sock', execPath: '/usr/bin/node' },
      probe: paths,
      statusFd: 3,
    };
    const built = flags(buildSandboxArgv(everything));
    const probed = new Set([
      ...flags(bwrapProbeArgv({ host, hostEnv, paths })),
      ...flags(bwrapProbeArgv({ host, hostEnv, paths, net: true })),
    ]);
    /** What the probe leaves out on purpose, and why that cannot hide a failure. */
    const notProbed: Record<string, string> = {
      '--bind': 'the bind mount of --ro-bind without its read-only remount',
    };
    expect([...built].filter((f) => !probed.has(f) && !(f in notProbed))).toEqual([]);
    expect(built).toEqual(new Set([...probed, ...Object.keys(notProbed)]));
  });

  it('names a missing bwrap', async () => {
    const result = await probeBwrap({
      run: () =>
        Promise.resolve({
          error: Object.assign(new Error('spawn bwrap ENOENT'), { code: 'ENOENT' }),
        }),
      readSysctl: noSysctl,
    });
    expect(result).toMatchObject({ ok: false });
    expect(!result.ok && result.cause).toMatch(/bwrap is not installed.*apt install bubblewrap/);
  });

  it('names the Ubuntu AppArmor user-namespace restriction', async () => {
    const result = await probeBwrap({
      run: failing('bwrap: setting up uid map: Permission denied\n'),
      readSysctl: (name) =>
        name === 'kernel.apparmor_restrict_unprivileged_userns' ? '1' : undefined,
    });
    expect(!result.ok && result.cause).toMatch(/kernel\.apparmor_restrict_unprivileged_userns=1/);
    expect(!result.ok && result.cause).toMatch(/AppArmor profile/);
    expect(!result.ok && result.cause).toMatch(/setting up uid map: Permission denied/);
  });

  it('does not blame AppArmor for a failure that is not about user namespaces', async () => {
    const result = await probeBwrap({
      run: failing('bwrap: Unexpected capabilities but not setuid, old file caps config?'),
      readSysctl: (name) =>
        name === 'kernel.apparmor_restrict_unprivileged_userns' ? '1' : undefined,
    });
    expect(!result.ok && result.cause).not.toMatch(/AppArmor/);
    expect(!result.ok && result.cause).toMatch(/check by hand/);
  });

  it('names the Debian unprivileged_userns_clone switch', async () => {
    const result = await probeBwrap({
      run: failing('bwrap: No permissions to creating new namespace'),
      readSysctl: (name) => (name === 'kernel.unprivileged_userns_clone' ? '0' : undefined),
    });
    expect(!result.ok && result.cause).toMatch(/kernel\.unprivileged_userns_clone=0/);
  });

  it('names user.max_user_namespaces=0', async () => {
    const result = await probeBwrap({
      run: failing('bwrap: No permissions to creating new namespace'),
      readSysctl: (name) => (name === 'user.max_user_namespaces' ? '0' : undefined),
    });
    expect(!result.ok && result.cause).toMatch(/user\.max_user_namespaces=0/);
  });

  it("falls back to bwrap's own message and the command to run by hand", async () => {
    const result = await probeBwrap({
      host,
      hostEnv: { PATH: '/usr/bin:/bin', LANG: "it's" },
      paths,
      run: failing('bwrap: something odd'),
      readSysctl: noSysctl,
    });
    expect(!result.ok && result.cause).toMatch(/bwrap: something odd/);
    // The exact sandbox, quoted for a shell, to run as the service user.
    expect(!result.ok && result.cause).toContain(
      'check by hand as the service user, under the same unit options: bwrap --unshare-pid --unshare-ipc',
    );
    expect(!result.ok && result.cause).toContain(
      '--proc /proc --dev /dev --tmpfs /tmp --ro-bind /opt/247-agent /opt/247-agent --tmpfs /etc/247-agent',
    );
    expect(!result.ok && result.cause).toContain("--setenv LANG 'it'\\''s' -- true");
  });

  it('names the unit options that keep bwrap from mounting /proc, not AppArmor (#343)', async () => {
    const result = await probeBwrap({
      run: failing("bwrap: Can't mount proc on /proc: Operation not permitted\n"),
      readSysctl: (name) =>
        name === 'kernel.apparmor_restrict_unprivileged_userns' ? '1' : undefined,
    });
    expect(!result.ok && result.cause).toMatch(
      /^bwrap cannot start a sandbox \(bwrap: Can't mount proc on \/proc: Operation not permitted\)/,
    );
    expect(!result.ok && result.cause).toMatch(/ProtectKernelTunables=yes/);
    expect(!result.ok && result.cause).toMatch(/ProtectKernelLogs=yes/);
    expect(!result.ok && result.cause).not.toMatch(/AppArmor/);
  });

  it("names RestrictSUIDSGID=yes for a call the unit's seccomp filter refuses (#343)", async () => {
    const result = await probeBwrap({
      run: failing("bwrap: Can't open source /usr: Function not implemented"),
      readSysctl: noSysctl,
    });
    expect(!result.ok && result.cause).toMatch(/Can't open source \/usr: Function not implemented/);
    expect(!result.ok && result.cause).toMatch(/RestrictSUIDSGID=yes/);
  });

  it('names ProcSubset=pid', async () => {
    const result = await probeBwrap({
      run: failing("bwrap: Can't read /proc/sys/kernel/overflowuid: No such file or directory"),
      readSysctl: noSysctl,
    });
    expect(!result.ok && result.cause).toMatch(/overflowuid/);
    expect(!result.ok && result.cause).toMatch(/ProcSubset=pid/);
  });

  it('names a seccomp filter that kills bwrap', async () => {
    const result = await probeBwrap({
      run: () => Promise.resolve({ status: null, signal: 'SIGSYS', stderr: '' }),
      readSysctl: noSysctl,
    });
    expect(!result.ok && result.cause).toMatch(/killed by SIGSYS/);
    expect(!result.ok && result.cause).toMatch(/SystemCallFilter=.*@mount/);
  });
});

const shellTask = (name: string, sandbox?: unknown): TaskConfig =>
  ({
    name,
    trigger: { manual: true },
    action: { kind: 'shell', cmd: ['true'], ...(sandbox === undefined ? {} : { sandbox }) },
  }) as unknown as TaskConfig;

const bwrap: SandboxConfig = { backend: 'bwrap', extra_args: [], ro_binds: [], rw_binds: [] };
const none: SandboxConfig = { ...bwrap, backend: 'none' };

describe('bwrapNeedsNet', () => {
  it('is true when an acp connector in bwrap has a network allowlist', () => {
    const manifests = [
      { name: 'claude', transport: 'acp', sandbox: bwrap },
      { name: 'mail', transport: 'stdio' },
    ] as unknown as ConnectorConfig[];
    expect(bwrapNeedsNet(manifests)).toBe(false);
    const offline = [
      ...manifests,
      { name: 'codex', transport: 'acp', sandbox: { ...bwrap, network: { allow: [] } } },
    ] as unknown as ConnectorConfig[];
    expect(bwrapNeedsNet(offline)).toBe(true);
    const unboxed = [
      { name: 'codex', transport: 'acp', sandbox: { ...none, network: { allow: [] } } },
    ] as unknown as ConnectorConfig[];
    expect(bwrapNeedsNet(unboxed)).toBe(false);
  });
});

describe('bwrapUsers', () => {
  it('lists shell tasks, sequence steps and acp connectors in bwrap', () => {
    const tasks = [
      shellTask('plain'),
      shellTask('boxed', bwrap),
      shellTask('unboxed', none),
      {
        name: 'seq',
        trigger: { manual: true },
        action: { kind: 'sequence', steps: [{ kind: 'shell', cmd: ['true'], sandbox: bwrap }] },
      } as unknown as TaskConfig,
    ];
    const manifests = [
      { name: 'claude', transport: 'acp', sandbox: bwrap },
      { name: 'codex', transport: 'acp', sandbox: none },
      { name: 'mail', transport: 'stdio' },
    ] as unknown as ConnectorConfig[];
    expect(bwrapUsers(tasks, undefined, manifests)).toEqual([
      'task boxed',
      'task seq',
      'connector claude',
    ]);
  });

  it('counts a shell action without its own sandbox under defaults.sandbox', () => {
    expect(bwrapUsers([shellTask('plain'), shellTask('unboxed', none)], bwrap, [])).toEqual([
      'task plain',
    ]);
    expect(bwrapUsers([shellTask('plain')], none, [])).toEqual([]);
  });
});

const hasBwrap = execaSync('bwrap', ['--version'], { reject: false }).exitCode === 0;

describe('probeBwrap on a real bwrap', () => {
  it.skipIf(!hasBwrap)('starts the sandbox, with and without its own network', async () => {
    await expect(probeBwrap()).resolves.toEqual({ ok: true });
    await expect(probeBwrap({ net: true })).resolves.toEqual({ ok: true });
  });
});

describe('probeBwrap spawning bwrap itself', () => {
  const BIN = new URL('../../test/fixtures/bin', import.meta.url).pathname;
  const saved = { PATH: process.env.PATH, FAKE_BWRAP_FAIL: process.env.FAKE_BWRAP_FAIL };
  afterEach(() => {
    process.env.PATH = saved.PATH;
    if (saved.FAKE_BWRAP_FAIL === undefined) {
      delete process.env.FAKE_BWRAP_FAIL;
    } else {
      process.env.FAKE_BWRAP_FAIL = saved.FAKE_BWRAP_FAIL;
    }
  });

  it('opens the status channel the argv names and passes on a sandbox that starts', async () => {
    process.env.PATH = `${BIN}:${saved.PATH ?? ''}`;
    await expect(probeBwrap({ readSysctl: noSysctl })).resolves.toEqual({ ok: true });
  });

  it("reports bwrap's message when the sandbox does not start", async () => {
    process.env.PATH = `${BIN}:${saved.PATH ?? ''}`;
    process.env.FAKE_BWRAP_FAIL = "Can't mount proc on /proc: Operation not permitted";
    const result = await probeBwrap({ readSysctl: noSysctl });
    expect(!result.ok && result.cause).toMatch(
      /bwrap: Can't mount proc on \/proc: Operation not permitted.*ProtectKernelTunables/,
    );
  });

  it('names a missing bwrap', async () => {
    process.env.PATH = '/nonexistent';
    const result = await probeBwrap({ readSysctl: noSysctl });
    expect(!result.ok && result.cause).toMatch(/bwrap is not installed/);
  });

  it('finds bwrap through the PATH of the environment it is given', async () => {
    process.env.PATH = `${BIN}:${saved.PATH ?? ''}`;
    const result = await probeBwrap({ readSysctl: noSysctl, env: { PATH: '/nonexistent' } });
    expect(!result.ok && result.cause).toMatch(/bwrap is not installed/);
  });
});

describe("the probe's environment (#374)", () => {
  const savedPath = process.env.PATH;
  let dir: string;
  beforeEach(() => {
    // A bwrap that writes the environment it was started with and passes.
    dir = mkdtempSync(join(tmpdir(), 'oa-probe-env-'));
    writeFileSync(join(dir, 'bwrap'), '#!/bin/sh\nenv > "$PROBE_ENV_OUT"\n', { mode: 0o755 });
    process.env.PATH = `${dir}:${savedPath ?? ''}`;
    process.env.PROBE_ENV_OUT = join(dir, 'env.txt');
    process.env.OA_SECRET_PROBE_CANARY = 'probe-canary-374-value';
    process.env.DAEMON_ONLY_374 = 'daemon-only-374-value';
  });
  afterEach(() => {
    process.env.PATH = savedPath;
    delete process.env.PROBE_ENV_OUT;
    delete process.env.OA_SECRET_PROBE_CANARY;
    delete process.env.DAEMON_ONLY_374;
    rmSync(dir, { recursive: true, force: true });
  });
  /** Whether bwrap ran with `text` in its environment; a boolean, so a failure prints none of it. */
  const saw = (text: string): boolean => readFileSync(join(dir, 'env.txt'), 'utf8').includes(text);

  it("spawns bwrap with the environment it is given, none of the daemon's", async () => {
    const env = { PATH: process.env.PATH ?? '', PROBE_ENV_OUT: join(dir, 'env.txt') };
    await expect(probeBwrap({ readSysctl: noSysctl, env })).resolves.toEqual({ ok: true });
    expect(saw('probe-canary-374')).toBe(false);
    expect(saw('daemon-only-374')).toBe(false);
  });

  it("scrubs the daemon's environment when given none, as a step's child gets it", async () => {
    await expect(probeBwrap({ readSysctl: noSysctl })).resolves.toEqual({ ok: true });
    expect(saw('probe-canary-374')).toBe(false);
    expect(saw('DAEMON_ONLY_374=daemon-only-374-value')).toBe(true);
  });
});
