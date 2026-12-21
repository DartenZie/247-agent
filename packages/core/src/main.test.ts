import { spawn, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { ApiClient } from './api/client.js';
import { openStore } from './store/store.js';

const MAIN = new URL('../dist/main.js', import.meta.url).pathname;
const FIXTURES = new URL('../test/fixtures/', import.meta.url).pathname;

const until = async (pred: () => boolean, what: string, ms = 10_000): Promise<void> => {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise((r) => setTimeout(r, 20));
  }
};

let dir: string | undefined;

afterEach(() => {
  if (dir !== undefined) {
    rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  }
});

describe('247-agent-core', () => {
  it('survives a SIGHUP during startup and reloads once it is up (#103)', async () => {
    dir = mkdtempSync(join(tmpdir(), 'oa-'));
    const d = dir;
    // A sandboxed task makes startup probe bwrap; this bwrap holds the probe open until
    // the test lets it go, so the SIGHUP lands while startDaemon is still pending.
    const probing = join(d, 'probing');
    const release = join(d, 'release');
    // OA_HOME/bin comes first on the daemon's PATH (home.ts), ahead of a real bwrap.
    mkdirSync(join(d, 'bin'));
    const fake = join(d, 'bin', 'bwrap');
    writeFileSync(
      fake,
      `#!/bin/sh\ntouch '${probing}'\nwhile [ ! -e '${release}' ]; do sleep 0.05; done\nexit 0\n`,
    );
    chmodSync(fake, 0o755);
    writeFileSync(join(d, 'agent.yaml'), 'db: s.db\nsocket: s\ntasks: tasks.yaml\n');
    writeFileSync(
      join(d, 'tasks.yaml'),
      [
        'tasks:',
        '  - name: boxed',
        '    trigger: { kind: manual }',
        '    action: { kind: shell, cmd: ["true"], sandbox: { backend: bwrap } }',
        '',
      ].join('\n'),
    );
    const out: string[] = [];
    const child = spawn(process.execPath, [MAIN, '--config', join(d, 'agent.yaml')], {
      env: { ...process.env, OA_HOME: d, NOTIFY_SOCKET: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (b: Buffer) => out.push(b.toString()));
    child.stderr.on('data', (b: Buffer) => out.push(b.toString()));
    let exited: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    child.on('exit', (code, signal) => {
      exited = { code, signal };
    });
    try {
      await until(() => existsSync(probing) || exited !== undefined, 'the bwrap probe');
      expect(exited, out.join('')).toBeUndefined();
      child.kill('SIGHUP');
      await new Promise((r) => setTimeout(r, 200));
      writeFileSync(release, '');
      await until(
        () => out.join('').includes('daemon.reloaded') || exited !== undefined,
        'the deferred reload',
      );
      expect(exited, out.join('')).toBeUndefined();
      expect(existsSync(join(d, 's'))).toBe(true);
    } finally {
      if (exited === undefined) {
        child.kill('SIGTERM');
        await until(() => exited !== undefined, 'the daemon to stop').catch(() => {
          child.kill('SIGKILL');
        });
      }
    }
  }, 30_000);

  it('logs signals at the level a reload set (#107)', async () => {
    dir = mkdtempSync(join(tmpdir(), 'oa-'));
    const d = dir;
    const agentYaml = join(d, 'agent.yaml');
    // A systemd-notify that always fails: STOPPING=1 at the SIGTERM logs systemd.notify_failed.
    mkdirSync(join(d, 'bin'));
    writeFileSync(join(d, 'bin', 'systemd-notify'), '#!/bin/sh\nexit 1\n');
    chmodSync(join(d, 'bin', 'systemd-notify'), 0o755);
    writeFileSync(agentYaml, 'db: s.db\nsocket: s\ntasks: tasks.yaml\nlog: { level: info }\n');
    writeFileSync(
      join(d, 'tasks.yaml'),
      'tasks:\n  - { name: hello, trigger: { kind: manual }, action: { kind: shell, cmd: ["true"] } }\n',
    );
    const out: string[] = [];
    const child = spawn(process.execPath, [MAIN, '--config', agentYaml], {
      env: { ...process.env, OA_HOME: d, NOTIFY_SOCKET: join(d, 'notify') },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (b: Buffer) => out.push(b.toString()));
    child.stderr.on('data', (b: Buffer) => out.push(b.toString()));
    let exited: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    child.on('exit', (code, signal) => {
      exited = { code, signal };
    });
    try {
      await until(
        () => out.join('').includes('READY=1') || exited !== undefined,
        'the daemon to start',
      );
      expect(exited, out.join('')).toBeUndefined();
      writeFileSync(agentYaml, 'db: s.db\nsocket: s\ntasks: tasks.yaml\nlog: { level: error }\n');
      // `oa reload`: returns once the new level is applied.
      const report = await new Promise<string>((resolve, reject) => {
        const req = request(
          { socketPath: join(d, 's'), method: 'POST', path: '/v1/reload' },
          (res) => {
            let body = '';
            res.on('data', (c: Buffer) => (body += c.toString()));
            res.on('end', () => {
              resolve(body);
            });
          },
        );
        req.on('error', reject);
        req.end();
      });
      expect(JSON.parse(report)).toMatchObject({ ok: true });
      child.kill('SIGHUP');
      child.kill('SIGTERM');
      await until(() => exited !== undefined, 'the daemon to stop');
      const log = out.join('');
      expect(exited, log).toEqual({ code: 0, signal: null });
      expect(log).not.toContain('daemon.signal');
      expect(log).not.toContain('STOPPING=1');
    } finally {
      if (exited === undefined) {
        child.kill('SIGKILL');
      }
    }
  }, 30_000);
});

describe('247-agent-core on SIGTERM (#348)', () => {
  const pidsToKill: number[] = [];

  afterEach(() => {
    for (const pid of pidsToKill.splice(0)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
  });

  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  const CONNECTOR = `connectors:\n  - { name: fake, exec: [node, "${FIXTURES}fake-mcp.ts"] }\n`;

  /**
   * Starts the real binary on `agent.yaml` (plus a connector when `connector`) with a task
   * `work` that runs `cmd`, and returns the process with its output.
   */
  function start(d: string, cmd: string, connector: boolean) {
    writeFileSync(
      join(d, 'agent.yaml'),
      `db: s.db\nsocket: s\ntasks: tasks.yaml\n${connector ? CONNECTOR : ''}`,
    );
    writeFileSync(
      join(d, 'tasks.yaml'),
      `tasks:\n  - { name: work, trigger: { kind: manual }, action: { kind: shell, cmd: [sh, -c, ${JSON.stringify(cmd)}] } }\n`,
    );
    const out: string[] = [];
    const child = spawn(process.execPath, [MAIN, '--config', join(d, 'agent.yaml')], {
      env: { ...process.env, OA_HOME: d, NOTIFY_SOCKET: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (b: Buffer) => out.push(b.toString()));
    child.stderr.on('data', (b: Buffer) => out.push(b.toString()));
    const state: { exited?: { code: number | null; signal: NodeJS.Signals | null } } = {};
    child.on('exit', (code, signal) => {
      state.exited = { code, signal };
    });
    if (child.pid !== undefined) {
      pidsToKill.push(child.pid);
    }
    return { child, out, state, log: () => out.join('') };
  }

  async function pidIn(file: string): Promise<number> {
    await until(() => existsSync(file) && readFileSync(file, 'utf8').trim() !== '', file);
    const pid = Number(readFileSync(file, 'utf8').trim());
    pidsToKill.push(pid);
    return pid;
  }

  it('drains on one SIGTERM, also when the first connector came with a reload', async () => {
    dir = mkdtempSync(join(tmpdir(), 'oa-'));
    const d = dir;
    const pidFile = join(d, 'work.pid');
    const daemon = start(d, `echo $$ > ${pidFile}; sleep 1`, false);
    await until(
      () => daemon.log().includes('daemon.home') || daemon.state.exited !== undefined,
      'the daemon to start',
    );
    expect(daemon.state.exited, daemon.log()).toBeUndefined();
    // The first connector spawned after main.ts listened for SIGTERM: its process-group
    // hook (signal-exit) now listens after main.ts.
    appendFileSync(join(d, 'agent.yaml'), CONNECTOR);
    const api = new ApiClient({ socketPath: join(d, 's') });
    expect(await api.reload()).toMatchObject({ ok: true });
    await until(() => daemon.log().includes('"connector.up"'), 'the connector');
    const { run } = await api.run('work');
    await pidIn(pidFile);

    daemon.child.kill('SIGTERM');
    await until(() => daemon.state.exited !== undefined, 'the daemon to stop');

    expect(daemon.state.exited, daemon.log()).toEqual({ code: 0, signal: null });
    expect(daemon.log()).toContain('"executor.draining"');
    expect(daemon.log()).toContain('"daemon.stopped"');
    const store = openStore(join(d, 's.db'));
    try {
      expect(store.runs.getById(run.id)).toMatchObject({ status: 'succeeded', attempt: 1 });
    } finally {
      store.close();
    }
  }, 30_000);

  it('exits at once on a second SIGTERM, killing the connectors it still runs', async () => {
    dir = mkdtempSync(join(tmpdir(), 'oa-'));
    const d = dir;
    const pidFile = join(d, 'work.pid');
    const daemon = start(d, `echo $$ > ${pidFile}; exec sleep 30`, true);
    await until(() => daemon.log().includes('"connector.up"'), 'the connector');
    const api = new ApiClient({ socketPath: join(d, 's') });
    const connector = (await api.listConnectors())[0]?.pid ?? 0;
    pidsToKill.push(connector);
    await api.run('work');
    await pidIn(pidFile);

    daemon.child.kill('SIGTERM');
    await until(() => daemon.log().includes('"executor.draining"'), 'the drain');
    daemon.child.kill('SIGTERM');
    await until(() => daemon.state.exited !== undefined, 'the daemon to exit', 5000);

    expect(daemon.state.exited, daemon.log()).toEqual({ code: 143, signal: null });
    expect(daemon.log()).toContain('"daemon.stop_forced"');
    expect(daemon.log()).not.toContain('"daemon.stopped"');
    await until(() => !alive(connector), 'the connector to be killed', 5000);
  }, 30_000);
});

describe("247-agent-core and a dependency's console (#375)", () => {
  it("logs what the ACP SDK prints of an agent's malformed messages as dependency.console, never its words", async () => {
    dir = mkdtempSync(join(tmpdir(), 'oa-'));
    const d = dir;
    const canary = 'key-canary-375-console';
    writeFileSync(
      join(d, 'agent.yaml'),
      [
        'db: s.db',
        'socket: s',
        'tasks: tasks.yaml',
        'secrets: { backend: env }',
        'defaults:',
        '  retry: { attempts: 1 }',
        '  agent: { connector: coder, max_tool_calls: 10, budget: { max_usd: 1 }, work_dir: work }',
        'budgets: { daily_usd: 5 }',
        'connectors:',
        `  - { name: coder, transport: acp, exec: [node, "${FIXTURES}fake-acp.ts"], env: { AGENT_KEY: "\${secrets.agent_key}" } }`,
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(d, 'tasks.yaml'),
      [
        'tasks:',
        '  - name: talk',
        '    trigger: { kind: manual }',
        '    timeout: 20s',
        '    action:',
        '      kind: agent',
        '      model: claude-sonnet-5',
        '      workspace: { kind: temp }',
        '      tools: [read]',
        '      prompt: \'[[stray: AGENT_KEY]] [[result: {"status":"done","summary":"ok"}]]\'',
        '',
      ].join('\n'),
    );
    const stdout: string[] = [];
    const stderr: string[] = [];
    const child = spawn(process.execPath, [MAIN, '--config', join(d, 'agent.yaml')], {
      env: { ...process.env, OA_HOME: d, NOTIFY_SOCKET: '', OA_SECRET_AGENT_KEY: canary },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (b: Buffer) => stdout.push(b.toString()));
    child.stderr.on('data', (b: Buffer) => stderr.push(b.toString()));
    let exited: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    child.on('exit', (code, signal) => {
      exited = { code, signal };
    });
    const log = () => stdout.join('');
    try {
      await until(() => log().includes('"connector.up"') || exited !== undefined, 'the agent');
      const api = new ApiClient({ socketPath: join(d, 's') });
      const { run } = await api.run('talk');
      await until(() => log().includes('"run.succeeded"') || exited !== undefined, 'the run');
      expect((await api.getRun(run.id)).status, log()).toBe('succeeded');
      child.kill('SIGTERM');
      await until(() => exited !== undefined, 'the daemon to stop');
    } finally {
      if (exited === undefined) {
        child.kill('SIGKILL');
      }
    }
    expect(stderr.join('')).not.toContain(canary);
    expect(log()).not.toContain(canary);
    const entries = log()
      .split('\n')
      .filter((l) => l.includes('"dependency.console"'))
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(entries).toEqual([
      expect.objectContaining({ level: 'warn', method: 'error', text: 'Invalid message', more: 1 }),
      expect.objectContaining({
        method: 'error',
        text: 'Got response to unknown request',
        more: 1,
      }),
      expect.objectContaining({ method: 'error', text: 'Error handling notification', more: 2 }),
    ]);
    const files = readdirSync(d).filter((f) => f.startsWith('s.db'));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      expect(readFileSync(join(d, f)).includes(canary)).toBe(false);
    }
  }, 30_000);
});

describe('247-agent-core on a config file that is not valid YAML (#341)', () => {
  it("refuses to start, naming the file, line and column of the issue's file, never its content", () => {
    dir = mkdtempSync(join(tmpdir(), 'oa-'));
    const canary = 'canary-value-123';
    writeFileSync(join(dir, 'keys.yaml'), `api_key: ${canary}: [oops\n`, { mode: 0o600 });
    writeFileSync(
      join(dir, 'agent.yaml'),
      'db: x.db\nsocket: c.sock\ntasks: keys.yaml\nsecrets: { backend: file, path: keys.yaml }\n',
    );
    const run = (config: string) =>
      spawnSync(process.execPath, [MAIN, '--config', join(dir ?? '', config)], {
        env: { ...process.env, OA_HOME: dir, NOTIFY_SOCKET: '' },
        encoding: 'utf8',
        timeout: 20_000,
      });
    const tasks = run('agent.yaml');
    expect(tasks.status).not.toBe(0);
    expect(tasks.stdout + tasks.stderr).toMatch(
      /keys\.yaml: YAML syntax error at line 1, column 10/,
    );
    expect(tasks.stdout + tasks.stderr).not.toContain(canary);
    // The secrets file named as agent.yaml itself.
    const agent = run('keys.yaml');
    expect(agent.status).not.toBe(0);
    expect(agent.stdout + agent.stderr).toMatch(/YAML syntax error at line 1, column 10/);
    expect(agent.stdout + agent.stderr).not.toContain(canary);
  });
});
