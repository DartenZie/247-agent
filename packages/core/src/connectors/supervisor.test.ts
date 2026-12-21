import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { AgentDefaults } from '../actions/agent-config.js';
import { NET_BRIDGE_SOURCE, SANDBOX_NET_SOCKET } from '../actions/sandbox-net.js';
import { isInsidePath } from '../actions/sandbox.js';
import { isRetryable } from '../actions/types.js';
import type { ConnectorConfig } from '../config/connector.js';
import { parseManifest } from '../config/connector.js';
import { createLogger } from '../log.js';
import { Metrics } from '../metrics.js';
import { staticSecrets } from '../secrets/secrets.js';
import {
  ConnectorDownError,
  ConnectorNoAnswerError,
  ConnectorOpError,
  ConnectorSupervisor,
  toolResultToJson,
  type SupervisorOptions,
} from './supervisor.js';

const FIXTURES = new URL('../../test/fixtures/', import.meta.url).pathname;

function manifest(over: Record<string, unknown> = {}): ConnectorConfig {
  const r = parseManifest(
    {
      name: 'fake',
      exec: ['node', `${FIXTURES}fake-mcp.ts`],
      restart: { base: '20ms', max: '100ms' },
      ...over,
    },
    '/x/connectors.d/fake.yaml',
  );
  if (!r.ok) {
    throw new Error(JSON.stringify(r.issues));
  }
  return r.config;
}

let sup: ConnectorSupervisor | undefined;
let lines: Record<string, unknown>[];
const tempDirs: string[] = [];

/** A new directory under tmpdir(), deleted after the test, also when the test fails. */
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** Each test's agent work_dir, so no test writes into the shared default under tmpdir(). */
let agentWork: string;

beforeEach(() => {
  agentWork = tempDir('oa-sup-work-');
});

/** A one-shot timer the test fires by hand: `advance(ms)` runs every timer due by then. */
function manualTimer(): {
  setTimer: (fn: () => void, ms: number) => () => void;
  pending: () => number[];
  advance: (ms: number) => void;
} {
  let now = 0;
  const timers = new Set<{ at: number; fn: () => void }>();
  return {
    setTimer: (fn, ms) => {
      const t = { at: now + ms, fn };
      timers.add(t);
      return () => timers.delete(t);
    },
    pending: () => [...timers].map((t) => t.at - now),
    advance: (ms) => {
      now += ms;
      for (const t of [...timers].sort((a, b) => a.at - b.at)) {
        if (t.at <= now && timers.delete(t)) {
          t.fn();
        }
      }
    },
  };
}

function make(
  manifests: ConnectorConfig[],
  secrets: Record<string, string> = {},
  setTimer?: (fn: () => void, ms: number) => () => void,
  metrics?: Metrics,
  over: Partial<SupervisorOptions> = {},
): ConnectorSupervisor {
  lines = [];
  sup = new ConnectorSupervisor({
    ...over,
    manifests,
    socketPath: '/tmp/oa-test.sock',
    secrets: staticSecrets(secrets),
    log: createLogger({
      level: 'debug',
      sink: (l) => lines.push(JSON.parse(l) as Record<string, unknown>),
    }),
    env: { PATH: process.env.PATH ?? '', FAKE_EXTRA: 'from-base' },
    agents: { defaults: AgentDefaults.parse({}), workDir: agentWork },
    ...(setTimer === undefined ? {} : { setTimer }),
    ...(metrics === undefined ? {} : { metrics }),
  });
  return sup;
}

afterEach(async () => {
  try {
    await sup?.stop();
  } finally {
    sup = undefined;
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

const signal = (): AbortSignal => new AbortController().signal;

/** A program that records its pid in `file` and never answers the protocol's `initialize`. */
const HANGS_IN_INIT = [
  'node',
  '-e',
  "require('fs').appendFileSync(process.env.PID_FILE, process.pid + '\\n'); process.stdin.resume();",
];

function pidsIn(file: string): number[] {
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(Number) : [];
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (process.platform !== 'linux') {
    return true;
  }
  // A zombie has exited. An orphan stays one where nothing reaps it, as in a container
  // whose PID 1 is `sleep`.
  try {
    return !/^\d+ \(.*\) Z /.test(readFileSync(`/proc/${String(pid)}/stat`, 'utf8'));
  } catch {
    return false; // gone since the signal
  }
}

const until = async (pred: () => boolean, ms = 5000): Promise<void> => {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) {
      throw new Error('timed out waiting');
    }
    await new Promise((r) => setTimeout(r, 10));
  }
};

/**
 * A file that the fixtures wait for before they answer `initialize` (`FAKE_START_GATE`), so
 * a connector stays `starting` until the test calls `open()`.
 */
function startGate(): { dir: string; file: string; open: () => void } {
  const dir = tempDir('oa-sup-gate-');
  const file = join(dir, 'open');
  return {
    dir,
    file,
    open: () => {
      writeFileSync(file, '');
    },
  };
}

/** `promise`, and whether it has settled yet. */
function settles<T>(promise: Promise<T>): { promise: Promise<T>; settled: () => boolean } {
  let done = false;
  const tracked = promise.finally(() => {
    done = true;
  });
  tracked.catch(() => undefined);
  return { promise: tracked, settled: () => done };
}

/**
 * `program` run by an `sh` wrapper that does not replace itself, so the program is a
 * grandchild of the core. A preload records its pid in `$PID_FILE` and keeps it from
 * exiting when its stdin closes. Returns the exec and the pid file.
 */
function wrapped(dir: string, program: string): { exec: string[]; pidFile: string } {
  const preload = join(dir, 'preload.cjs');
  writeFileSync(
    preload,
    "require('fs').appendFileSync(process.env.PID_FILE, process.pid + '\\n'); setInterval(() => undefined, 60000);",
  );
  return { exec: ['sh', '-c', `node -r ${preload} ${program}; true`], pidFile: join(dir, 'pids') };
}

/**
 * `program` run by an `sh` that first starts a helper inheriting its stdout and stderr,
 * then replaces itself with the program. The helper's pid is appended to the pid file.
 */
function withHelper(dir: string, program: string): { exec: string[]; pidFile: string } {
  const pidFile = join(dir, 'pids');
  return { exec: ['sh', '-c', `sleep 300 & echo $! >> ${pidFile}; exec ${program}`], pidFile };
}

/**
 * Like `withHelper`, but the helper leads a session of its own, out of reach of a signal to
 * the connector's process group, as `setsid sleep 300 &` would start it (#200).
 */
function withSessionHelper(dir: string, program: string): { exec: string[]; pidFile: string } {
  const pidFile = join(dir, 'pids');
  const helper = join(dir, 'helper.cjs');
  writeFileSync(
    helper,
    "const c = require('child_process').spawn('sleep', ['300'], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] }); require('fs').appendFileSync(process.env.PID_FILE, c.pid + '\\n'); c.unref();",
  );
  return { exec: ['sh', '-c', `PID_FILE=${pidFile} node ${helper}; exec ${program}`], pidFile };
}

/** Kills what is left of the helpers in `pidFile` and removes `dir`. */
function cleanUpHelpers(dir: string, pidFile: string): void {
  for (const pid of pidsIn(pidFile).filter(alive)) {
    process.kill(pid, 'SIGKILL');
  }
  rmSync(dir, { recursive: true, force: true });
}

/** Restarts then stops connector `name`: one copy runs after the restart, none after the stop. */
async function expectNoLeftovers(
  s: ConnectorSupervisor,
  name: string,
  pidFile: string,
): Promise<void> {
  await s.start();
  await until(() => pidsIn(pidFile).length === 1);
  await s.restart(name);
  await until(() => pidsIn(pidFile).length === 2);
  const pids = pidsIn(pidFile);
  try {
    // An orphan is gone only once its new parent reaps it, a moment after the kill.
    await until(() => pids.filter(alive).length === 1);
    expect(pids.filter(alive)).toEqual(pids.slice(1));
    await s.stop();
    await until(() => pids.filter(alive).length === 0);
  } finally {
    for (const pid of pids.filter(alive)) {
      process.kill(pid, 'SIGKILL');
    }
  }
}

describe('ConnectorSupervisor', () => {
  it("renders ${env.X} in a manifest from the daemon's environment, not the child's", async () => {
    lines = [];
    sup = new ConnectorSupervisor({
      manifests: [manifest({ env: { FAKE_EXTRA: '${env.MY_CA}' } })],
      socketPath: '/tmp/oa-test.sock',
      secrets: staticSecrets({}),
      log: createLogger({ sink: () => undefined }),
      templateEnv: { PATH: process.env.PATH ?? '', MY_CA: '/etc/ssl/private-ca.pem' },
    });
    await sup.start();
    await expect(sup.call('fake', 'env', {}, { signal: signal() })).resolves.toMatchObject({
      extra: '/etc/ssl/private-ca.pem',
    });
  });

  it('spawns an MCP connector with the documented env, calls ops and maps results', async () => {
    const s = make(
      [
        manifest({
          config: { token: '${secrets.tok}', n: 2 },
          env: { FAKE_EXTRA: '${secrets.tok}-x' },
        }),
      ],
      { tok: 'sekrit' },
    );
    await s.start();
    expect(s.status()).toMatchObject([{ name: 'fake', state: 'up', restarts: 0 }]);
    expect(s.names()).toEqual(['fake']);

    await expect(s.call('fake', 'env', {}, { signal: signal() })).resolves.toEqual({
      name: 'fake',
      socket: '/tmp/oa-test.sock',
      config: { token: 'sekrit', n: 2 },
      extra: 'sekrit-x',
    });
    await expect(
      s.call('fake', 'echo', { value: { a: [1, 'b'] } }, { signal: signal() }),
    ).resolves.toEqual({ echoed: { a: [1, 'b'] } });
    await expect(s.call('fake', 'text', {}, { signal: signal() })).resolves.toBe(
      'plain text, not JSON',
    );
    await expect(s.call('fake', 'fail', { message: 'nope' }, { signal: signal() })).rejects.toThrow(
      ConnectorOpError,
    );
    await expect(s.call('fake', 'fail', { message: 'nope' }, { signal: signal() })).rejects.toThrow(
      'fake.fail: nope',
    );
    await expect(s.call('nope', 'echo', {}, { signal: signal() })).rejects.toThrow(
      'unknown connector',
    );
    expect(lines).toContainEqual(
      expect.objectContaining({
        msg: 'connector.output',
        connector: 'fake',
        line: 'fake-mcp fake starting',
      }),
    );
    // The secret value stays out of the log.
    expect(JSON.stringify(lines)).not.toContain('sekrit');
  });

  it('enforces the manifest op allowlist and times out slow ops', async () => {
    const s = make([manifest({ ops: ['echo', 'slow'] })]);
    await s.start();
    await expect(s.call('fake', 'env', {}, { signal: signal() })).rejects.toThrow(
      /not in the manifest/,
    );
    await expect(
      s.call('fake', 'slow', { ms: 2000 }, { signal: signal(), timeoutMs: 100 }),
    ).rejects.toThrow(/timed out|timeout/i);
    await expect(
      s.call('fake', 'slow', { ms: 2000 }, { signal: signal(), timeoutMs: 100 }),
    ).rejects.toThrow(ConnectorNoAnswerError);
    const controller = new AbortController();
    const p = s.call('fake', 'slow', { ms: 2000 }, { signal: controller.signal });
    controller.abort(new Error('cancelled'));
    await expect(p).rejects.toThrow(ConnectorNoAnswerError);
    // Aborted before the call: never sent, so the plain abort reason, which stays retryable.
    await expect(
      s.call('fake', 'echo', { value: 1 }, { signal: controller.signal }),
    ).rejects.toThrow(/^cancelled$/);
  });

  it('restarts a crashed connector with backoff and reports it down meanwhile', async () => {
    const s = make([manifest()]);
    await s.start();
    await expect(s.call('fake', 'crash', {}, { signal: signal() })).resolves.toEqual({
      crashing: true,
    });
    await until(() => s.status()[0]?.state === 'down');
    await expect(s.call('fake', 'echo', { value: 1 }, { signal: signal() })).rejects.toThrow(
      ConnectorDownError,
    );
    await until(() => s.status()[0]?.state === 'up');
    expect(s.status()[0]).toMatchObject({ state: 'up', restarts: 1 });
    await expect(s.call('fake', 'echo', { value: 1 }, { signal: signal() })).resolves.toEqual({
      echoed: 1,
    });
    expect(lines.map((l) => l.msg)).toEqual(
      expect.arrayContaining(['connector.exited', 'connector.restart_scheduled', 'connector.up']),
    );
  });

  it('keeps retrying a connector that cannot start, without a secret it needs', async () => {
    const s = make([manifest({ config: { t: '${secrets.missing}' } })]);
    await s.start();
    expect(s.status()[0]).toMatchObject({
      state: 'down',
      error: expect.stringMatching(/missing/) as string,
    });
    await until(() => (s.status()[0]?.restarts ?? 0) >= 2);
    // `make` replaces the supervisor afterEach stops: this one would retry, and log into
    // later tests' lines, for the rest of the file.
    await s.stop();
    const bad = make([manifest({ name: 'nope', exec: ['/nonexistent/binary'] })]);
    await bad.start();
    expect(bad.status()[0]).toMatchObject({ name: 'nope', state: 'down' });
    await bad.stop();
  });

  it('shows what a program printed before it died in start, without secret or env values (#358)', async () => {
    // A stdio server that echoes its config secret and an env value, then exits before
    // `initialize`: the error carries its last lines with both replaced.
    const script =
      "const c = JSON.parse(process.env.OA_CONFIG_JSON); console.error('auth with ' + c.token + ' at ' + process.env.API_URL + ' failed'); process.exit(4)";
    const s = make(
      [
        manifest({
          exec: ['node', '-e', script],
          config: { token: '${secrets.tok}' },
          env: { API_URL: 'https://internal.example.test/v1' },
        }),
      ],
      { tok: 'tok-not-real-5678' },
    );
    await s.start();
    const error = s.status()[0]?.error ?? '';
    expect(error).toMatch(
      /^cannot start: .*; stderr: auth with \[secret:tok\] at \[env:API_URL\] failed$/,
    );
    expect(error).not.toContain('tok-not-real-5678');
    expect(error).not.toContain('internal.example.test');
    expect(lines).toContainEqual(expect.objectContaining({ msg: 'connector.failed', error }));
    await s.stop();
  });

  describe('connector.output without secret or env values (#372)', () => {
    const tok = 'tok-canary-372';
    const pem = 'pem-canary-line-one\npem-canary-line-two';
    const url = 'https://internal.canary.test/v1';
    /** Every value a connector below prints; none may reach the log. */
    const CANARY = /tok-canary|pem-canary|internal\.canary/;
    const env = {
      FAKE_ECHO_ENV: 'API_TOKEN,KEY_PEM,API_URL',
      API_TOKEN: '${secrets.tok}',
      KEY_PEM: '${secrets.pem}',
      API_URL: url,
    };
    const outputs = (connector: string): string[] =>
      lines
        .filter((l) => l.msg === 'connector.output' && l.connector === connector)
        .map((l) => String(l.line));
    const echoed = [
      'echo API_TOKEN=[secret:tok]',
      'echo KEY_PEM=[secret:pem]',
      '[secret:pem]',
      'echo API_URL=[env:API_URL]',
    ];

    it('replaces them on every stream of stdio, acp and none connectors', async () => {
      // A `none` program prints its config's secret on stdout, a line of the multi-line
      // secret and an env value on stderr, then idles.
      const script = [
        'const c = JSON.parse(process.env.OA_CONFIG_JSON);',
        "console.log('token ' + c.token);",
        "console.error('pem ' + process.env.KEY_PEM.split('\\n')[1] + ' at ' + process.env.API_URL);",
        'setInterval(() => 0, 60000);',
      ].join(' ');
      const s = make(
        [
          manifest({ name: 'mcp', env }),
          manifest({
            name: 'agent',
            transport: 'acp',
            exec: ['node', `${FIXTURES}fake-acp.ts`],
            env,
          }),
          manifest({
            name: 'plain',
            transport: 'none',
            exec: ['node', '-e', script],
            config: { token: '${secrets.tok}' },
            env: { KEY_PEM: '${secrets.pem}', API_URL: url },
          }),
        ],
        { tok, pem },
      );
      await s.start();
      await until(
        () =>
          outputs('mcp').includes(echoed[3] ?? '') &&
          outputs('agent').includes(echoed[3] ?? '') &&
          outputs('plain').length >= 2,
      );
      expect(outputs('mcp')).toEqual(expect.arrayContaining(echoed));
      expect(outputs('agent')).toEqual(expect.arrayContaining(echoed));
      expect(outputs('plain').sort()).toEqual([
        'pem [secret:pem] at [env:API_URL]',
        'token [secret:tok]',
      ]);
      expect(JSON.stringify(lines)).not.toMatch(CANARY);
    });

    it('rebuilds the list when a restart resolves a rotated secret', async () => {
      const secrets = { tok, pem };
      const s = make([manifest({ name: 'mcp', env })], secrets);
      await s.start();
      await until(() => outputs('mcp').includes(echoed[0] ?? ''));
      secrets.tok = 'tok-canary-rotated';
      lines.length = 0;
      await s.restart('mcp');
      await until(() => outputs('mcp').includes(echoed[3] ?? ''));
      expect(outputs('mcp')).toContain('echo API_TOKEN=[secret:tok]');
      expect(JSON.stringify(lines)).not.toMatch(CANARY);
    });

    it('spawns nothing, so logs nothing, when a secret cannot be resolved', async () => {
      const s = make([manifest({ name: 'mcp', env })], { pem });
      await s.start();
      expect(s.status()[0]).toMatchObject({ state: 'down' });
      expect(s.status()[0]?.error).toMatch(/^cannot prepare environment: /);
      expect(outputs('mcp')).toEqual([]);
      expect(JSON.stringify(lines)).not.toMatch(CANARY);
    });
  });

  describe("an op error without the connector's secret or env values (#375)", () => {
    const tok = 'tok-canary-375';
    const url = 'https://internal.canary375.test/v1';
    const CANARY = /tok-canary|internal\.canary/;
    const env = { API_TOKEN: '${secrets.tok}', API_URL: url };
    /** An MCP server that answers every request but `initialize` with a JSON-RPC error quoting its env. */
    const rawServer = [
      "const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');",
      "require('readline').createInterface({ input: process.stdin }).on('line', (l) => {",
      'const m = JSON.parse(l);',
      'if (m.id === undefined) return;',
      "if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'raw', version: '0' } } });",
      "else send({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'bad token ' + process.env.API_TOKEN + ' at ' + process.env.API_URL, data: { token: process.env.API_TOKEN, url: process.env.API_URL } } });",
      '});',
    ].join(' ');

    it('replaces them in the error a stdio connector returns', async () => {
      const s = make([manifest({ name: 'mcp', env })], { tok });
      await s.start();
      const err = await s
        .call('mcp', 'fail_env', { names: ['API_TOKEN', 'API_URL'] }, { signal: signal() })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConnectorOpError);
      expect(String(err)).toBe(
        'ConnectorOpError: mcp.fail_env: refused: API_TOKEN=[secret:tok] API_URL=[env:API_URL]',
      );
      expect(isRetryable(err)).toBe(false);
    });

    it('replaces them in the JSON-RPC error a stdio connector answers, for an op and a tool call', async () => {
      const s = make([manifest({ name: 'raw', exec: ['node', '-e', rawServer], env })], { tok });
      await s.start();
      expect(s.status()[0]?.state).toBe('up');
      const err = await s.call('raw', 'any', {}, { signal: signal() }).catch((e: unknown) => e);
      expect(String(err)).toMatch(/bad token \[secret:tok\] at \[env:API_URL\]$/);
      expect(String(err)).not.toMatch(CANARY);
      // Still the error the client raised: the retry policy sees what it saw before.
      expect(isRetryable(err)).toBe(true);
      expect(err).toMatchObject({ code: -32000 });
      const viaTool = await s
        .callTool('raw', 'any', {}, { signal: signal() })
        .catch((e: unknown) => e);
      expect(String(viaTool)).toMatch(/bad token \[secret:tok\] at \[env:API_URL\]$/);
      const listed = await s.listTools('raw', { signal: signal() }).catch((e: unknown) => e);
      expect(String(listed)).toMatch(/bad token \[secret:tok\] at \[env:API_URL\]$/);
      // The error's `data`, which nothing shows, is dropped rather than kept unmasked.
      for (const e of [err, viaTool, listed]) {
        expect(e).toBeInstanceOf(Error);
        expect('data' in (e as Error)).toBe(false);
      }
    });

    it('replaces them in the error a health ping is answered with', async () => {
      const health = { interval: '20ms', timeout: '500ms', failures: 100 };
      const s = make([manifest({ name: 'raw', exec: ['node', '-e', rawServer], env, health })], {
        tok,
      });
      await s.start();
      await until(() => lines.some((l) => l.msg === 'connector.unhealthy'));
      expect(lines.find((l) => l.msg === 'connector.unhealthy')?.error).toMatch(
        /bad token \[secret:tok\] at \[env:API_URL\]$/,
      );
      expect(JSON.stringify(lines)).not.toMatch(CANARY);
    });

    it("replaces them in the error an agent's prompt fails with", async () => {
      const s = make(
        [
          manifest({
            name: 'claude',
            transport: 'acp',
            exec: ['node', `${FIXTURES}fake-acp.ts`],
            env,
          }),
        ],
        { tok },
      );
      await s.start();
      const session = await s.open('claude', {
        cwd: tempDir('oa-sup-375-'),
        signal: signal(),
        log: createLogger({ sink: () => undefined }),
        onPermission: () => 'cancelled',
      });
      const gen = session.prompt('[[fail-env: API_TOKEN,API_URL]]');
      const err = await (async () => {
        for (;;) {
          if ((await gen.next()).done) {
            return undefined;
          }
        }
      })().catch((e: unknown) => e);
      session.close();
      expect(String(err)).toMatch(/refused: API_TOKEN=\[secret:tok\] API_URL=\[env:API_URL\]$/);
      expect(err).toMatchObject({ code: -32000 });
      expect('data' in (err as Error)).toBe(false);
    });
  });

  it('restart() respawns one connector with freshly resolved secrets and resets backoff', async () => {
    const secrets = { tok: 'v1' };
    const s = make([manifest({ config: { token: '${secrets.tok}' } })], secrets);
    await s.start();
    await expect(s.call('fake', 'env', {}, { signal: signal() })).resolves.toMatchObject({
      config: { token: 'v1' },
    });
    const before = s.status()[0]?.pid;
    await expect(s.call('fake', 'crash', {}, { signal: signal() })).resolves.toEqual({
      crashing: true,
    });
    await until(() => s.status()[0]?.state === 'up' && (s.status()[0]?.restarts ?? 0) > 0);

    secrets.tok = 'v2'; // rotated at the backend
    const status = await s.restart('fake');
    expect(status).toMatchObject({ name: 'fake', state: 'up', restarts: 0, error: null });
    expect(status.pid).not.toBe(before);
    await expect(s.call('fake', 'env', {}, { signal: signal() })).resolves.toMatchObject({
      config: { token: 'v2' },
    });
    await expect(s.restart('nope')).rejects.toThrow('unknown connector');
    expect(JSON.stringify(lines)).not.toMatch(/v1|v2/);
    expect(lines.map((l) => l.msg)).toContain('connector.restart_requested');
  });

  it('restart() during initialize stops the starting process before spawning another', async () => {
    const dir = tempDir('oa-sup-');
    const pidFile = join(dir, 'pids');
    const s = make([manifest({ exec: HANGS_IN_INIT, env: { PID_FILE: pidFile } })]);
    void s.start();
    await until(() => pidsIn(pidFile).length === 1);
    expect(s.status()[0]?.state).toBe('starting');
    void s.restart('fake').catch(() => undefined);
    await until(() => pidsIn(pidFile).length === 2);
    const [first] = pidsIn(pidFile);
    expect(alive(first ?? 0)).toBe(false);
    await s.stop();
    expect(pidsIn(pidFile).filter(alive)).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
  });

  it('stop() during initialize returns once the transport closes, though a grandchild holds stdout', async () => {
    const dir = tempDir('oa-sup-');
    const pidFile = join(dir, 'pids');
    const inner = `${HANGS_IN_INIT[2] ?? ''} setInterval(() => undefined, 60000);`;
    const s = make([
      manifest({
        exec: ['sh', '-c', `node -e "${inner}"; true`],
        env: { PID_FILE: pidFile },
      }),
    ]);
    void s.start();
    await until(() => pidsIn(pidFile).length === 1);
    const startedAt = Date.now();
    await s.stop();
    expect(Date.now() - startedAt).toBeLessThan(10_000);
    await until(() => pidsIn(pidFile).filter(alive).length === 0);
    rmSync(dir, { recursive: true, force: true });
  });

  // The program outlives its closed stdin, so the restart and the stop each wait out the
  // transport's 2 s grace before the group SIGTERM: 4 s before any spawn, too close to 5 s (#208).
  it('stops every process a wrapper started, on restart and on stop (#196)', async () => {
    const dir = tempDir('oa-sup-');
    const { exec, pidFile } = wrapped(dir, `${FIXTURES}fake-mcp.ts`);
    const s = make([manifest({ exec, env: { PID_FILE: pidFile } })]);
    await expectNoLeftovers(s, 'fake', pidFile);
    rmSync(dir, { recursive: true, force: true });
  }, 20_000);

  it('stops every process a wrapper started for a transport: none connector (#196)', async () => {
    const dir = tempDir('oa-sup-');
    const { exec, pidFile } = wrapped(dir, '-e 0');
    const s = make([
      manifest({ name: 'plain', transport: 'none', exec, env: { PID_FILE: pidFile } }),
    ]);
    await expectNoLeftovers(s, 'plain', pidFile);
    rmSync(dir, { recursive: true, force: true });
  });

  it('stops a helper that holds none of the pipes once the program exits on stop', async () => {
    const dir = tempDir('oa-sup-');
    const pidFile = join(dir, 'pids');
    const s = make([
      manifest({
        exec: [
          'sh',
          '-c',
          `sleep 300 </dev/null >/dev/null 2>&1 & echo $! > ${pidFile}; exec node ${FIXTURES}fake-mcp.ts`,
        ],
      }),
    ]);
    await s.start();
    await until(() => pidsIn(pidFile).length === 1);
    const [helper = 0] = pidsIn(pidFile);
    try {
      await s.stop();
      await until(() => !alive(helper));
    } finally {
      if (alive(helper)) {
        process.kill(helper, 'SIGKILL');
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('waits for the injected timer before it respawns a crashed connector', async () => {
    const timer = manualTimer();
    const s = make([manifest()], {}, timer.setTimer);
    await s.start();
    await s.call('fake', 'crash', {}, { signal: signal() });
    await until(() => timer.pending().length === 1);
    expect(timer.pending()).toEqual([20]); // restart.base
    expect(s.status()[0]).toMatchObject({ state: 'down', restarts: 1 });
    timer.advance(19);
    expect(s.status()[0]?.state).toBe('down');
    timer.advance(1);
    await until(() => s.status()[0]?.state === 'up');
    expect(lines.filter((l) => l.msg === 'connector.up')).toHaveLength(2);
  });

  describe('once a stop has begun (#348)', () => {
    // The daemon's stop signal can reach the connectors too (a unit with
    // KillMode=control-group); the supervisor must not respawn what the stop killed.
    it('does not restart a connector that exits, and says so once', async () => {
      const timer = manualTimer();
      const metrics = new Metrics();
      const s = make([manifest()], {}, timer.setTimer, metrics);
      await s.start();
      const pid = s.status()[0]?.pid ?? 0;

      s.beginStop();
      process.kill(pid, 'SIGTERM');
      await until(() => s.status()[0]?.state !== 'up');
      await until(() => !alive(pid));

      expect(s.status()[0]).toMatchObject({ state: 'stopped', restarts: 0 });
      expect(timer.pending()).toEqual([]);
      const own = lines.filter((l) => /^connector\.(?!output)/.test(String(l.msg)));
      expect(own).toMatchObject([
        { msg: 'connector.up' },
        { msg: 'connector.exited', level: 'warn', reason: 'process exited', stopping: true },
      ]);
      expect(metrics.render()).not.toContain('oa_connector_restarts_total{connector="fake"}');
    });

    it('cancels a restart scheduled before it', async () => {
      const timer = manualTimer();
      const s = make([manifest()], {}, timer.setTimer);
      await s.start();
      await s.call('fake', 'crash', {}, { signal: signal() });
      await until(() => timer.pending().length === 1);

      s.beginStop();
      expect(timer.pending()).toEqual([]);
      timer.advance(1000);
      expect(s.status()[0]?.state).not.toBe('starting');
      expect(lines.filter((l) => l.msg === 'connector.up')).toHaveLength(1);
    });

    it('is over once start() runs again', async () => {
      const s = make([manifest()]);
      await s.start();
      s.beginStop();
      await s.stop();
      await s.start();
      await s.call('fake', 'crash', {}, { signal: signal() });
      await until(() => s.status()[0]?.state === 'up' && s.status()[0]?.restarts === 1);
    });

    it('fails an op on a connector still starting at once, without waiting', async () => {
      const gate = startGate();
      const s = make([manifest({ env: { FAKE_START_GATE: gate.file } })]);
      void s.start();
      s.beginStop();
      await expect(s.call('fake', 'echo', { value: 1 }, { signal: signal() })).rejects.toThrow(
        ConnectorDownError,
      );
      expect(lines.filter((l) => l.msg === 'connector.waiting')).toEqual([]);
    });

    it('says in its ConnectorDownError that it is stopping, so a poller ends at once', async () => {
      const agent = manifest({
        name: 'claude',
        transport: 'acp',
        exec: ['node', `${FIXTURES}fake-acp.ts`],
      });
      const s = make([manifest(), agent]);
      const down = (): Promise<unknown> =>
        s.call('fake', 'echo', { value: 1 }, { signal: signal() }).catch((e: unknown) => e);
      // Never started: down, and it may come up yet.
      const before = await down();
      expect(before).toBeInstanceOf(ConnectorDownError);
      expect(before).toMatchObject({ stopping: false });
      s.beginStop();
      const after = await down();
      expect(after).toBeInstanceOf(ConnectorDownError);
      // Still a lost process, so the executor gives the run back.
      expect(after).toMatchObject({
        stopping: true,
        processLost: 'connector "fake" is not running',
      });
      const opening = s
        .open('claude', {
          cwd: '/tmp',
          signal: signal(),
          log: createLogger({ sink: () => undefined }),
          onPermission: () => 'cancelled' as const,
        })
        .catch((e: unknown) => e);
      expect(await opening).toMatchObject({ name: 'ConnectorDownError', stopping: true });
    });
  });

  // At a daemon start the executor resumes runs while the connectors are still starting
  // (#348): an op waits for the start instead of failing the run.
  describe('an op on a connector that is still starting', () => {
    it('waits for the start and is sent once the connector is up, counted once', async () => {
      const metrics = new Metrics();
      const gate = startGate();
      const s = make([manifest({ env: { FAKE_START_GATE: gate.file } })], {}, undefined, metrics);
      void s.start();
      expect(s.status()[0]?.state).toBe('starting');
      const call = s.call('fake', 'echo', { value: 1 }, { signal: signal() });
      gate.open();
      await expect(call).resolves.toEqual({ echoed: 1 });
      expect(lines.filter((l) => l.msg === 'connector.waiting')).toMatchObject([
        { level: 'info', connector: 'fake', op: 'echo' },
      ]);
      expect(
        metrics.registry.value('oa_connector_ops_total', {
          connector: 'fake',
          op: 'echo',
          result: 'ok',
        }),
      ).toBe(1);
    });

    it('waits for the start before it lists the tools, as the tool bridge does before a call', async () => {
      const gate = startGate();
      const s = make([manifest({ env: { FAKE_START_GATE: gate.file }, ops: ['echo'] })]);
      void s.start();
      const listing = s.listTools('fake', { signal: signal() });
      gate.open();
      expect((await listing).map((t) => t.name)).toEqual(['echo']);
      expect(lines.filter((l) => l.msg === 'connector.waiting')).toMatchObject([
        { connector: 'fake', op: null },
      ]);
    });

    it("gives up with ConnectorDownError once the op's timeout has passed, never sending it", async () => {
      const gate = startGate();
      const s = make([manifest({ env: { FAKE_START_GATE: gate.file } })]);
      void s.start();
      const startedAt = Date.now();
      const err: unknown = await s
        .call('fake', 'echo', { value: 1 }, { signal: signal(), timeoutMs: 300 })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConnectorDownError);
      expect(isRetryable(err)).toBe(true);
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(290);
      expect(s.status()[0]?.state).toBe('starting');
    });

    it('gives up after the start wait (CONNECTOR_UP_MS) when the op timeout is longer', async () => {
      // A worker is not tied up for the whole op timeout (60 s by default); the start wait
      // is shortened here so the test does not take its 30 s.
      const gate = startGate();
      const s = make(
        [manifest({ env: { FAKE_START_GATE: gate.file } })],
        {},
        undefined,
        undefined,
        {
          startWaitMs: 300,
        },
      );
      void s.start();
      const startedAt = Date.now();
      const err: unknown = await s
        .call('fake', 'echo', { value: 1 }, { signal: signal(), timeoutMs: 3000 })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConnectorDownError);
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(290);
      expect(Date.now() - startedAt).toBeLessThan(2000);
      expect(s.status()[0]?.state).toBe('starting');
      // The same bound for a tool list, which waits under the default op timeout.
      const listedAt = Date.now();
      await expect(s.listTools('fake', { signal: signal() })).rejects.toThrow(ConnectorDownError);
      expect(Date.now() - listedAt).toBeLessThan(2000);
    });

    it("counts the time waited against the op's timeout", async () => {
      // Real time is what is measured: the op alone fits its 2 s timeout, the wait and the
      // op together do not. The fixture has loaded while it waited for the gate, so it is up
      // a few milliseconds after the gate opens and the op is sent with what is left.
      const gate = startGate();
      const s = make([manifest({ env: { FAKE_START_GATE: gate.file } })]);
      void s.start();
      const startedAt = Date.now();
      const call = s
        .call('fake', 'slow', { ms: 1500 }, { signal: signal(), timeoutMs: 2000 })
        .catch((e: unknown) => e);
      await until(() => Date.now() - startedAt >= 1200);
      gate.open();
      const err = await call;
      expect(err).toBeInstanceOf(ConnectorNoAnswerError);
      expect(String(err)).toMatch(/fake\.slow: timed out after 2000 ms/);
      expect(Date.now() - startedAt).toBeLessThan(2500);
    });

    it('ends the wait with the abort reason when the signal aborts, never sending the op', async () => {
      const gate = startGate();
      const s = make([manifest({ env: { FAKE_START_GATE: gate.file } })]);
      void s.start();
      const controller = new AbortController();
      const call = s.call('fake', 'echo', { value: 1 }, { signal: controller.signal });
      controller.abort(new Error('cancelled'));
      await expect(call).rejects.toThrow(/^cancelled$/);
      expect(s.status()[0]?.state).toBe('starting');
    });

    it('fails with ConnectorDownError once the start fails', async () => {
      const timer = manualTimer();
      const gate = startGate();
      const pidFile = join(gate.dir, 'pids');
      // Records its pid, then exits without answering `initialize` once the gate opens.
      const failsToStart = [
        'node',
        '-e',
        "const fs = require('fs'); fs.appendFileSync(process.env.PID_FILE, process.pid + '\\n'); setInterval(() => { if (fs.existsSync(process.env.FAKE_START_GATE)) process.exit(1); }, 10);",
      ];
      const s = make(
        [manifest({ exec: failsToStart, env: { FAKE_START_GATE: gate.file, PID_FILE: pidFile } })],
        {},
        timer.setTimer,
      );
      void s.start();
      const call = settles(s.call('fake', 'echo', { value: 1 }, { signal: signal() }));
      await until(() => pidsIn(pidFile).length === 1);
      expect(call.settled()).toBe(false);
      gate.open();
      await expect(call.promise).rejects.toThrow(ConnectorDownError);
      expect(s.status()[0]?.state).toBe('down');
    });

    it('ends the wait when the supervisor stops meanwhile', async () => {
      const gate = startGate();
      const s = make([manifest({ env: { FAKE_START_GATE: gate.file } })]);
      void s.start();
      const call = settles(s.call('fake', 'echo', { value: 1 }, { signal: signal() }));
      await until(() => lines.some((l) => l.msg === 'connector.output'));
      expect(call.settled()).toBe(false);
      await s.stop();
      await expect(call.promise).rejects.toThrow(ConnectorDownError);
    });

    it('ends the wait when a reload removes the connector meanwhile', async () => {
      const gate = startGate();
      const s = make([manifest({ env: { FAKE_START_GATE: gate.file } })]);
      void s.start();
      const call = settles(s.call('fake', 'echo', { value: 1 }, { signal: signal() }));
      await until(() => lines.some((l) => l.msg === 'connector.output'));
      expect(call.settled()).toBe(false);
      await s.apply([]);
      await expect(call.promise).rejects.toThrow('unknown connector "fake"');
    });
  });

  it('restart() of a plain process does not double-spawn it', async () => {
    // fake-plain.ts exits once its emit to the test socket fails; an idle process is needed here.
    const timer = manualTimer();
    const s = make(
      [
        manifest({
          name: 'plain',
          transport: 'none',
          exec: ['node', '-e', 'setInterval(() => undefined, 60000)'],
        }),
      ],
      {},
      timer.setTimer,
    );
    await s.start();
    const first = s.status()[0]?.pid;
    const status = await s.restart('plain');
    expect(status).toMatchObject({ name: 'plain', state: 'up', restarts: 0 });
    expect(status.pid).not.toBe(first);
    // The old process exit is handled before kill() returns, so a stray restart would be
    // scheduled by now. Past restart.max, any such timer has fired.
    expect(timer.pending()).toEqual([]);
    timer.advance(100);
    expect(s.status()[0]).toMatchObject({ state: 'up', pid: status.pid });
    expect(lines.filter((l) => l.msg === 'connector.exited')).toEqual([]);
    expect(lines.filter((l) => l.msg === 'connector.up')).toHaveLength(2);
  });

  it('keeps a transport: none connector running past 100 MB of output', async () => {
    // execa's default maxBuffer is 100 MB per stream; the output is logged, not kept.
    // 50 lines, so that the last one fits in the output rate limit (#91).
    const script = [
      "const mb = 'x'.repeat(2.2 * 1024 * 1024) + '\\n';",
      'let n = 0;',
      'const write = () => {',
      '  while (n < 50) { n++; if (!process.stderr.write(mb)) { process.stderr.once("drain", write); return; } }',
      '  process.stderr.write("all written\\n");',
      '};',
      'write();',
      'setInterval(() => undefined, 60000);',
    ].join('\n');
    const s = make([manifest({ name: 'loud', transport: 'none', exec: ['node', '-e', script] })]);
    await s.start();
    await until(
      () =>
        lines.some(
          (l) =>
            l.msg === 'connector.exited' ||
            (l.msg === 'connector.output' && l.line === 'all written'),
        ),
      30_000,
    );
    // A process the output limit killed exits on its own time; no timer seam covers that.
    await new Promise((r) => setTimeout(r, 200));
    expect(lines.filter((l) => l.msg === 'connector.exited')).toEqual([]);
    expect(s.status()[0]).toMatchObject({ name: 'loud', state: 'up', restarts: 0 });
  }, 60_000);

  it('restarts a crashed connector whose helper still holds its output (#198)', async () => {
    const dir = tempDir('oa-sup-');
    const { exec, pidFile } = withHelper(dir, `node ${FIXTURES}fake-mcp.ts`);
    try {
      const s = make([manifest({ exec })]);
      await s.start();
      const [helper = 0] = pidsIn(pidFile);
      await s.call('fake', 'crash', {}, { signal: signal() });
      await until(
        () => (s.status()[0]?.restarts ?? 0) === 1 && s.status()[0]?.state === 'up',
        20_000,
      );
      await expect(s.call('fake', 'echo', { value: 1 }, { signal: signal() })).resolves.toEqual({
        echoed: 1,
      });
      expect(lines).toContainEqual(
        expect.objectContaining({ msg: 'connector.exited', reason: 'process exited' }),
      );
      await until(() => !alive(helper));
    } finally {
      cleanUpHelpers(dir, pidFile);
    }
  }, 30_000);

  it('restarts a crashed connector whose helper in another session holds its output (#200)', async () => {
    const dir = tempDir('oa-sup-');
    const { exec, pidFile } = withSessionHelper(dir, `node ${FIXTURES}fake-mcp.ts`);
    try {
      const s = make([manifest({ exec })]);
      await s.start();
      await s.call('fake', 'crash', {}, { signal: signal() });
      await until(
        () => (s.status()[0]?.restarts ?? 0) === 1 && s.status()[0]?.state === 'up',
        20_000,
      );
      await expect(s.call('fake', 'echo', { value: 1 }, { signal: signal() })).resolves.toEqual({
        echoed: 1,
      });
      expect(lines).toContainEqual(
        expect.objectContaining({ msg: 'connector.exited', reason: 'process exited' }),
      );
      await s.stop();
    } finally {
      cleanUpHelpers(dir, pidFile);
    }
  }, 30_000);

  it('notices a transport: none program exit while a helper in another session holds the output (#200)', async () => {
    const dir = tempDir('oa-sup-');
    const { exec, pidFile } = withSessionHelper(
      dir,
      'node -e "setTimeout(() => process.exit(3), 200)"',
    );
    try {
      const s = make([manifest({ name: 'plain', transport: 'none', exec })]);
      await s.start();
      await until(() => (s.status()[0]?.restarts ?? 0) >= 1, 20_000);
      expect(lines).toContainEqual(
        expect.objectContaining({ msg: 'connector.exited', reason: 'exit code 3' }),
      );
      await s.stop();
    } finally {
      cleanUpHelpers(dir, pidFile);
    }
  }, 30_000);

  it('notices a transport: none program exit while its helper holds the output (#198)', async () => {
    const dir = tempDir('oa-sup-');
    const { exec, pidFile } = withHelper(dir, 'node -e "setTimeout(() => process.exit(3), 200)"');
    try {
      const s = make([manifest({ name: 'plain', transport: 'none', exec })]);
      await s.start();
      await until(() => (s.status()[0]?.restarts ?? 0) >= 1, 20_000);
      expect(lines).toContainEqual(
        expect.objectContaining({ msg: 'connector.exited', reason: 'exit code 3' }),
      );
      const [helper = 0] = pidsIn(pidFile);
      await until(() => !alive(helper));
    } finally {
      cleanUpHelpers(dir, pidFile);
    }
  }, 30_000);

  it('retries a transport: none connector whose spawn fails at once', async () => {
    const dir = tempDir('oa-sup-');
    const file = join(dir, 'not-a-dir');
    writeFileSync(file, '');
    try {
      // A cwd that is a file fails inside spawn(), which execa answers with a child that
      // never emits `exit`.
      const s = make([
        manifest({ name: 'plain', transport: 'none', exec: ['node', '-e', '0'], cwd: file }),
      ]);
      await s.start();
      await until(() => (s.status()[0]?.restarts ?? 0) >= 1);
      expect(lines.map((l) => l.msg)).toContain('connector.exited');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runs a transport: none connector as a plain process and refuses ops on it', async () => {
    const s = make([
      manifest({ name: 'plain', transport: 'none', exec: ['node', `${FIXTURES}fake-plain.ts`] }),
    ]);
    await s.start();
    expect(s.status()[0]).toMatchObject({ name: 'plain', state: 'up' });
    expect(s.status()[0]?.pid).toEqual(expect.any(Number));
    await expect(s.call('plain', 'x', {}, { signal: signal() })).rejects.toThrow(/serves no ops/);
    await until(() =>
      lines.some((l) => l.msg === 'connector.output' && l.line === 'fake-plain plain up'),
    );
    await s.stop();
    expect(s.status()[0]?.state).toBe('stopped');
  });

  it('limits the output a connector process logs, across its streams, and counts the drop (#91)', async () => {
    const metrics = new Metrics();
    lines = [];
    sup = new ConnectorSupervisor({
      manifests: [
        manifest({
          name: 'flood',
          transport: 'none',
          exec: [
            'node',
            '-e',
            'for (let i = 0; i < 150; i++) { process.stdout.write("o" + i + "\\n"); process.stderr.write("e" + i + "\\n"); } process.stderr.write("z".repeat(100000), () => process.exit(0));',
          ],
          restart: { base: '1h', max: '1h' },
        }),
      ],
      socketPath: '/tmp/oa-test.sock',
      secrets: staticSecrets({}),
      log: createLogger({
        level: 'debug',
        sink: (l) => lines.push(JSON.parse(l) as Record<string, unknown>),
      }),
      env: { PATH: process.env.PATH ?? '' },
      metrics,
    });
    await sup.start();
    // Each stream reports its own drops when it ends, in no fixed order: wait for both.
    const droppedSoFar = () =>
      lines
        .filter((l) => l.msg === 'connector.output_dropped')
        .reduce((n, l) => n + Number(l.lines), 0);
    await until(() => droppedSoFar() >= 201);
    const out = lines.filter((l) => l.msg === 'connector.output');
    expect(out).toHaveLength(100);
    expect(out.every((l) => l.connector === 'flood')).toBe(true);
    expect(out.every((l) => String(l.line).length <= 2000)).toBe(true);
    expect(droppedSoFar()).toBe(201);
    expect(lines.find((l) => l.msg === 'connector.output_dropped')).toMatchObject({
      level: 'warn',
      connector: 'flood',
    });
    expect(
      metrics.registry.value('oa_connector_output_dropped_total', { connector: 'flood' }),
    ).toBe(201);
  });
});

describe('ConnectorSupervisor with an acp connector', () => {
  const acp = (over: Record<string, unknown> = {}): ConnectorConfig =>
    manifest({
      name: 'claude',
      transport: 'acp',
      exec: ['node', `${FIXTURES}fake-acp.ts`],
      ...over,
    });

  it('spawns the agent, serves sessions, refuses ops and lists it as an agent', async () => {
    const s = make([acp(), manifest()]);
    await s.start();
    expect(s.status()).toMatchObject([
      { name: 'claude', transport: 'acp', state: 'up', restarts: 0 },
      { name: 'fake', transport: 'stdio', state: 'up' },
    ]);
    expect(s.agentNames()).toEqual(['claude']);
    expect(s.info('claude')).toEqual({ name: 'fake-acp', version: '0.1.0' });
    expect(s.info('fake')).toBeUndefined();
    await expect(s.call('claude', 'echo', {}, { signal: signal() })).rejects.toThrow(
      /serves no ops/,
    );
    await expect(
      s.open('fake', {
        cwd: '/tmp',
        signal: signal(),
        log: createLogger({ sink: () => undefined }),
        onPermission: () => 'cancelled',
      }),
    ).rejects.toThrow(/not an acp agent/);
    await expect(
      s.open('nope', {
        cwd: '/tmp',
        signal: signal(),
        log: createLogger({ sink: () => undefined }),
        onPermission: () => 'cancelled',
      }),
    ).rejects.toThrow(/unknown connector/);

    const session = await s.open('claude', {
      cwd: '/tmp',
      signal: signal(),
      log: createLogger({ sink: () => undefined }),
      onPermission: () => 'cancelled',
    });
    const gen = session.prompt('[[no-cost]]');
    let stop;
    for (;;) {
      const next = await gen.next();
      if (next.done) {
        stop = next.value;
        break;
      }
    }
    expect(stop).toMatchObject({ stopReason: 'end_turn' });
    session.close();
    expect(lines).toContainEqual(
      expect.objectContaining({
        msg: 'connector.acp_initialized',
        connector: 'claude',
        agent: 'fake-acp',
      }),
    );
  });

  describe('a session on an agent that is still starting (#348)', () => {
    const opts = (over: {
      signal?: AbortSignal;
      tools?: { connector: string; ops: string[] }[];
    }) => ({
      cwd: '/tmp',
      signal: over.signal ?? signal(),
      log: createLogger({ sink: () => undefined }),
      onPermission: () => 'cancelled' as const,
      ...(over.tools === undefined ? {} : { tools: over.tools }),
    });

    it('waits for the start and opens the session once the agent is up', async () => {
      const gate = startGate();
      const s = make([acp({ env: { FAKE_START_GATE: gate.file } })]);
      void s.start();
      expect(s.status()[0]?.state).toBe('starting');
      const opening = s.open('claude', opts({}));
      gate.open();
      const session = await opening;
      session.close();
      expect(lines.filter((l) => l.msg === 'connector.waiting')).toMatchObject([
        { connector: 'claude', op: null },
      ]);
    });

    it('waits for a granted tool connector that is still starting', async () => {
      const gate = startGate();
      const s = make([acp(), manifest({ env: { FAKE_START_GATE: gate.file } })]);
      void s.start();
      await until(() => s.status()[0]?.state === 'up');
      expect(s.status()[1]?.state).toBe('starting');
      const opening = s.open('claude', opts({ tools: [{ connector: 'fake', ops: [] }] }));
      gate.open();
      const session = await opening;
      session.close();
    });

    it('ends the wait with the abort reason when the run is aborted', async () => {
      const gate = startGate();
      const s = make([acp({ env: { FAKE_START_GATE: gate.file } })]);
      void s.start();
      const controller = new AbortController();
      const opening = s.open('claude', opts({ signal: controller.signal }));
      controller.abort(new Error('stopped'));
      await expect(opening).rejects.toThrow(/^stopped$/);
    });
  });

  it('coalesces concurrent restarts into one new agent process', async () => {
    const s = make([acp()]);
    await s.start();
    const [a, b] = await Promise.all([s.restart('claude', 'one'), s.restart('claude', 'two')]);
    expect(a.pid).toBe(b.pid);
    expect(s.status()[0]?.pid).toBe(a.pid);
    expect(lines.filter((l) => l.msg === 'connector.up')).toHaveLength(2);
    await s.stop();
  });

  it('restart() during initialize stops the starting agent before spawning another', async () => {
    const dir = tempDir('oa-sup-');
    const pidFile = join(dir, 'pids');
    const s = make([acp({ exec: HANGS_IN_INIT, env: { PID_FILE: pidFile } })]);
    void s.start();
    await until(() => pidsIn(pidFile).length === 1);
    void s.restart('claude').catch(() => undefined);
    await until(() => pidsIn(pidFile).length === 2);
    const [first] = pidsIn(pidFile);
    expect(alive(first ?? 0)).toBe(false);
    await s.stop();
    expect(pidsIn(pidFile).filter(alive)).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
  });

  it('stops every process a wrapper started for an unsandboxed agent (#196)', async () => {
    const dir = tempDir('oa-sup-');
    const { exec, pidFile } = wrapped(dir, `${FIXTURES}fake-acp.ts`);
    const s = make([acp({ exec, env: { PID_FILE: pidFile } })]);
    await expectNoLeftovers(s, 'claude', pidFile);
    rmSync(dir, { recursive: true, force: true });
  });

  it('restarts a crashed agent with backoff and reports it down meanwhile', async () => {
    const s = make([acp()]);
    await s.start();
    const session = await s.open('claude', {
      cwd: '/tmp',
      signal: signal(),
      log: createLogger({ sink: () => undefined }),
      onPermission: () => 'cancelled',
    });
    await expect(session.prompt('[[crash]]').next()).rejects.toThrow();
    await until(() => s.status()[0]?.state === 'down');
    await expect(
      s.open('claude', {
        cwd: '/tmp',
        signal: signal(),
        log: createLogger({ sink: () => undefined }),
        onPermission: () => 'cancelled',
      }),
    ).rejects.toThrow(ConnectorDownError);
    await until(() => s.status()[0]?.state === 'up');
    expect(s.status()[0]).toMatchObject({ state: 'up', restarts: 1 });
    expect(lines.map((l) => l.msg)).toEqual(
      expect.arrayContaining(['connector.exited', 'connector.restart_scheduled', 'connector.up']),
    );
  });

  it('restarts a crashed agent whose helper still holds its output (#198)', async () => {
    const dir = tempDir('oa-sup-');
    const { exec, pidFile } = withHelper(dir, `node ${FIXTURES}fake-acp.ts`);
    try {
      const s = make([acp({ exec })]);
      await s.start();
      const [helper = 0] = pidsIn(pidFile);
      const session = await s.open('claude', {
        cwd: '/tmp',
        signal: signal(),
        log: createLogger({ sink: () => undefined }),
        onPermission: () => 'cancelled',
      });
      await expect(session.prompt('[[crash]]').next()).rejects.toThrow();
      await until(
        () => (s.status()[0]?.restarts ?? 0) === 1 && s.status()[0]?.state === 'up',
        20_000,
      );
      expect(lines).toContainEqual(
        expect.objectContaining({ msg: 'connector.exited', reason: 'process exited' }),
      );
      await until(() => !alive(helper));
    } finally {
      cleanUpHelpers(dir, pidFile);
    }
  }, 30_000);

  it('restarts a crashed agent whose helper in another session holds its output (#200)', async () => {
    const dir = tempDir('oa-sup-');
    const { exec, pidFile } = withSessionHelper(dir, `node ${FIXTURES}fake-acp.ts`);
    try {
      const s = make([acp({ exec })]);
      await s.start();
      const session = await s.open('claude', {
        cwd: '/tmp',
        signal: signal(),
        log: createLogger({ sink: () => undefined }),
        onPermission: () => 'cancelled',
      });
      await expect(session.prompt('[[crash]]').next()).rejects.toThrow();
      await until(
        () => (s.status()[0]?.restarts ?? 0) === 1 && s.status()[0]?.state === 'up',
        20_000,
      );
      expect(lines).toContainEqual(
        expect.objectContaining({ msg: 'connector.exited', reason: 'process exited' }),
      );
      await s.stop();
    } finally {
      cleanUpHelpers(dir, pidFile);
    }
  }, 30_000);

  it('keeps retrying a program that is not an ACP agent', async () => {
    const s = make([acp({ exec: ['node', '-e', 'process.exit(5)'] })]);
    await s.start();
    expect(s.status()[0]).toMatchObject({
      state: 'down',
      error: expect.stringMatching(/exited with code 5 before completing initialize/) as string,
    });
    await until(() => (s.status()[0]?.restarts ?? 0) >= 2);
  });
});

describe('ConnectorSupervisor serving connector ops to an agent session', () => {
  let cwd: string;
  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'oa-mcp-'));
  });
  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  const agentManifest = manifest({
    name: 'claude',
    transport: 'acp',
    exec: ['node', `${FIXTURES}fake-acp.ts`],
  });

  async function turn(
    s: ConnectorSupervisor,
    prompt: string,
    tools: { connector: string; ops: string[] }[],
  ): Promise<Record<string, unknown>> {
    const session = await s.open('claude', {
      cwd,
      tools,
      signal: signal(),
      log: createLogger({ sink: (l) => lines.push(JSON.parse(l) as Record<string, unknown>) }),
      onPermission: () => 'yes',
    });
    try {
      const gen = session.prompt(prompt);
      while (!(await gen.next()).done) {
        // drain
      }
    } finally {
      session.close();
    }
    return JSON.parse(readFileSync(join(cwd, 'MCP_RESULT.json'), 'utf8')) as Record<
      string,
      unknown
    >;
  }

  it('lists and calls only the granted ops, through the proxy, without the connector env', async () => {
    const s = make(
      [agentManifest, manifest({ ops: ['echo', 'env', 'fail'], config: { key: '${secrets.k}' } })],
      { k: 'hunter2' },
    );
    await s.start();
    const echoed = await turn(s, '[[no-cost]] [[mcp: fake echo {"value": 42}]]', [
      { connector: 'fake', ops: ['echo', 'fail'] },
    ]);
    expect(echoed.tools).toEqual(['echo', 'fail']);
    expect(echoed.result).toMatchObject({ content: [{ type: 'text', text: '{"echoed":42}' }] });
    expect(lines).toContainEqual(
      expect.objectContaining({ msg: 'agent.mcp_call', connector: 'fake', op: 'echo', ok: true }),
    );

    const refused = await turn(s, '[[no-cost]] [[mcp: fake env {}]]', [
      { connector: 'fake', ops: ['echo'] },
    ]);
    expect(refused.result).toMatchObject({ isError: true });
    expect(JSON.stringify(refused)).not.toContain('hunter2');

    const failed = await turn(s, '[[no-cost]] [[mcp: fake fail {"message": "boom"}]]', [
      { connector: 'fake', ops: [] },
    ]);
    expect(failed.tools).toEqual(['echo', 'fail', 'env']);
    expect(failed.result).toMatchObject({
      isError: true,
      content: [{ type: 'text', text: 'boom' }],
    });

    const unknown = await turn(s, '[[no-cost]] [[mcp: fake crash {}]]', [
      { connector: 'fake', ops: [] },
    ]);
    expect(unknown.result).toMatchObject({ isError: true });
    expect(s.status().find((x) => x.name === 'fake')?.state).toBe('up');

    // The bridge is gone with the session.
    const dir = join(s.workDir, '.mcp');
    await until(() => !existsSync(dir) || readdirSync(dir).length === 0);
  });

  it('refuses a tool connector that serves no ops or is unknown', async () => {
    const s = make([agentManifest, manifest({ name: 'plain', transport: 'none' })]);
    await s.start();
    const open = (connector: string): Promise<unknown> =>
      s.open('claude', {
        cwd,
        tools: [{ connector, ops: [] }],
        signal: signal(),
        log: createLogger({ sink: () => undefined }),
        onPermission: () => 'yes',
      });
    await expect(open('claude')).rejects.toThrow(/serves no ops/);
    await expect(open('plain')).rejects.toThrow(/serves no ops/);
    await expect(open('nope')).rejects.toThrow(/unknown connector/);
  });
});

describe('toolResultToJson', () => {
  it('prefers structuredContent, parses JSON text, keeps plain text, joins several', () => {
    expect(toolResultToJson('c', 'o', { structuredContent: { a: 1 }, content: [] })).toEqual({
      a: 1,
    });
    expect(toolResultToJson('c', 'o', { content: [{ type: 'text', text: '{"a":1}' }] })).toEqual({
      a: 1,
    });
    expect(toolResultToJson('c', 'o', { content: [{ type: 'text', text: 'hi' }] })).toBe('hi');
    expect(
      toolResultToJson('c', 'o', {
        content: [
          { type: 'text', text: 'a' },
          { type: 'text', text: 'b' },
        ],
      }),
    ).toEqual(['a', 'b']);
    expect(toolResultToJson('c', 'o', { content: [] })).toBeNull();
    expect(() =>
      toolResultToJson('c', 'o', { isError: true, content: [{ type: 'text', text: 'bad' }] }),
    ).toThrow('c.o: bad');
  });

  it('makes an isError result retryable only when its _meta marks it transient', () => {
    const errorOf = (meta?: Record<string, unknown>): unknown => {
      try {
        toolResultToJson('c', 'o', {
          isError: true,
          content: [{ type: 'text', text: 'bad' }],
          ...(meta === undefined ? {} : { _meta: meta }),
        });
      } catch (err) {
        return err;
      }
      throw new Error('did not throw');
    };
    expect(isRetryable(errorOf())).toBe(false);
    expect(isRetryable(errorOf({ 'oa/transient': 'yes' }))).toBe(false);
    const transient = errorOf({ 'oa/transient': true });
    expect(transient).toBeInstanceOf(ConnectorOpError);
    expect(isRetryable(transient)).toBe(true);
  });
});

describe('ConnectorSupervisor health checks', () => {
  it('pings a stdio connector on its interval and respawns it after `failures` misses', async () => {
    const s = make([manifest({ health: { interval: '40ms', timeout: '60ms', failures: 2 } })]);
    await s.start();
    expect(s.status()[0]?.health).toEqual({ ok: null, checked_at: null, failures: 0 });
    await until(() => s.status()[0]?.health?.ok === true);
    expect(s.status()[0]?.health).toMatchObject({ ok: true, failures: 0 });
    const pid = s.status()[0]?.pid;

    // Block the connector's event loop: two pings in a row go unanswered.
    await expect(s.call('fake', 'freeze', { ms: 1500 }, { signal: signal() })).resolves.toEqual({
      freezing: 1500,
    });
    await until(() => s.status()[0]?.state === 'down', 3000);
    expect(s.status()[0]?.error).toMatch(/health checks failed 2 times/);
    await until(() => s.status()[0]?.state === 'up' && s.status()[0]?.pid !== pid, 5000);
    expect(s.status()[0]).toMatchObject({ restarts: 1, health: { ok: null, failures: 0 } });
    await expect(s.call('fake', 'echo', { value: 1 }, { signal: signal() })).resolves.toEqual({
      echoed: 1,
    });
    const msgs = lines.map((l) => l.msg);
    expect(msgs).toContain('connector.unhealthy');
    expect(msgs).toContain('connector.health_failed');
    expect(msgs.filter((m) => m === 'connector.health_ok').length).toBeGreaterThan(0);
  });

  it('reports no health for a manifest without it', async () => {
    const s = make([manifest()]);
    await s.start();
    expect(s.status()[0]?.health).toBeNull();
  });
});

describe('ConnectorSupervisor.apply', () => {
  it('adds, removes and respawns connectors to match a new manifest set', async () => {
    const secrets = { tok: 'v1' };
    const a = manifest({ name: 'a', config: { token: '${secrets.tok}' } });
    const b = manifest({ name: 'b' });
    const s = make([a, b], secrets);
    await s.start();
    const pidA = s.status().find((c) => c.name === 'a')?.pid;
    const pidB = s.status().find((c) => c.name === 'b')?.pid;

    // Same content, different file: unchanged. `b` goes, `c` arrives, `a` changes.
    const aMoved = { ...a, file: '/elsewhere/a.yaml' };
    expect(await s.apply([aMoved, manifest({ name: 'c' })])).toEqual({
      added: ['c'],
      removed: ['b'],
      changed: [],
    });
    expect(s.names().sort()).toEqual(['a', 'c']);
    expect(s.status().find((c) => c.name === 'a')?.pid).toBe(pidA);
    expect(s.status().find((c) => c.name === 'c')).toMatchObject({ state: 'up' });
    await expect(s.call('b', 'echo', {}, { signal: signal() })).rejects.toThrow(
      'unknown connector',
    );

    secrets.tok = 'v2';
    const aChanged = manifest({ name: 'a', config: { token: '${secrets.tok}', n: 2 } });
    expect(await s.apply([aChanged, manifest({ name: 'c' })])).toEqual({
      added: [],
      removed: [],
      changed: ['a'],
    });
    expect(s.status().find((c) => c.name === 'a')?.pid).not.toBe(pidA);
    await expect(s.call('a', 'env', {}, { signal: signal() })).resolves.toMatchObject({
      config: { token: 'v2', n: 2 },
    });
    expect(
      s
        .manifests()
        .map((m) => m.name)
        .sort(),
    ).toEqual(['a', 'c']);
    expect(pidB).toEqual(expect.any(Number));
    expect(lines.find((l) => l.msg === 'connector.set_applied')).toMatchObject({
      added: 'c',
      removed: 'b',
    });
    expect(JSON.stringify(lines)).not.toMatch(/v1|v2/);
  });
});

describe('ConnectorSupervisor with a sandboxed acp connector', () => {
  const BIN = `${FIXTURES}bin`;
  let dir: string;
  let logFile: string;
  let work: string;
  let metrics: Metrics;
  let origin: Server | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'oa-sbx-'));
    logFile = join(dir, 'bwrap.log');
    work = join(dir, 'work');
    mkdirSync(join(dir, 'cfg'));
    metrics = new Metrics();
  });
  afterEach(async () => {
    const open = origin;
    origin = undefined;
    if (open !== undefined) {
      await new Promise((r) => open.close(r));
    }
    rmSync(dir, { recursive: true, force: true });
  });

  /** The fake bwrap on PATH records the argv the supervisor built, then runs the agent. */
  const makeSandboxed = (
    sandbox: unknown = { backend: 'bwrap', ro_binds: ['/srv/repos/site'] },
    bwrapEnv: Record<string, string> = {},
    agentEnv: Record<string, string> = {},
  ): ConnectorSupervisor => {
    lines = [];
    sup = new ConnectorSupervisor({
      manifests: [
        manifest({
          name: 'claude',
          transport: 'acp',
          exec: ['node', `${FIXTURES}fake-acp.ts`],
          env: { FAKE_MODEL_KEY: '${secrets.model_key}', ...agentEnv },
          sandbox,
        }),
      ],
      socketPath: join(dir, 'core.sock'),
      secrets: staticSecrets({ model_key: 'sk-not-real' }),
      log: createLogger({
        level: 'debug',
        sink: (l) => lines.push(JSON.parse(l) as Record<string, unknown>),
      }),
      env: {
        PATH: `${BIN}:${process.env.PATH ?? ''}`,
        FAKE_BWRAP_LOG: logFile,
        OA_HOME: '/opt/oa-test',
        FAKE_EXTRA: 'from-base',
        HOME: '/home/daemon',
        ...bwrapEnv,
      },
      agents: { defaults: AgentDefaults.parse({}), workDir: work },
      sandboxHost: { protected: [], masks: [join(dir, 'cfg'), '/nonexistent'], ro_binds: [] },
      metrics,
    });
    return sup;
  };
  /** One turn of the fake agent in `dir`. */
  const turn = async (s: ConnectorSupervisor, text: string): Promise<void> => {
    const session = await s.open('claude', {
      cwd: dir,
      signal: signal(),
      log: createLogger({ sink: () => undefined }),
      onPermission: () => 'cancelled',
    });
    const gen = session.prompt(`${text} [[no-cost]]`);
    while (!(await gen.next()).done) {
      // drain the updates
    }
    session.close();
  };
  const recorded = (): string[][] =>
    readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as string[]);
  const pairs = (argv: string[], flag: string): string[][] =>
    argv.flatMap((a, i) => (a === flag ? [argv.slice(i + 1, i + 3)] : []));

  it("stays down with bubblewrap's message in its error when the sandbox does not start (#358)", async () => {
    const said = "Can't mount proc on /proc: Operation not permitted";
    const s = makeSandboxed(undefined, { FAKE_BWRAP_FAIL: '1' });
    await s.start();
    expect(s.status()[0]).toMatchObject({
      name: 'claude',
      state: 'down',
      error: `cannot start: the process exited with code 1 before completing initialize; stderr: bwrap: ${said}`,
    });
  });

  it("logs the agent's and bwrap's output without secret or env values (#372)", async () => {
    const outputs = (): string[] =>
      lines.filter((l) => l.msg === 'connector.output').map((l) => String(l.line));
    const s = makeSandboxed(
      undefined,
      {},
      { FAKE_ECHO_ENV: 'FAKE_MODEL_KEY,REGION', REGION: 'eu-canary-7' },
    );
    await s.start();
    await until(() => outputs().some((l) => l.startsWith('echo REGION=')));
    expect(outputs()).toEqual(
      expect.arrayContaining([
        'echo FAKE_MODEL_KEY=[secret:model_key]',
        'echo REGION=[env:REGION]',
      ]),
    );
    await s.stop();

    // bwrap itself runs with the daemon's environment: a value of it it prints is replaced too.
    const b = makeSandboxed(undefined, { FAKE_BWRAP_FAIL: 'bwrap-env-canary-value' });
    await b.start();
    expect(outputs()).toContain('bwrap: [env:FAKE_BWRAP_FAIL]');
    expect(b.status()[0]?.error).toMatch(/; stderr: bwrap: \[env:FAKE_BWRAP_FAIL\]$/);
    expect(JSON.stringify(lines)).not.toMatch(/sk-not-real|eu-canary|bwrap-env-canary/);
  });

  it('runs the agent program in bwrap with work_dir writable, its home inside and only its own env', async () => {
    const s = makeSandboxed();
    await s.start();
    expect(s.status()[0]).toMatchObject({ name: 'claude', state: 'up', sandbox: 'bwrap' });
    expect(lines).toContainEqual(
      expect.objectContaining({ msg: 'connector.up', connector: 'claude', sandbox: 'bwrap' }),
    );
    const home = join(work, 'home', 'claude');
    expect(existsSync(home)).toBe(true);

    const [argv] = recorded();
    expect(argv).toBeDefined();
    const a = argv ?? [];
    expect(a.slice(0, 4)).toEqual([
      '--unshare-pid',
      '--unshare-ipc',
      '--die-with-parent',
      '--new-session',
    ]);
    expect(a).toContain('--proc');
    expect(pairs(a, '--bind')).toEqual([[work, work]]);
    expect(pairs(a, '--ro-bind')).toContainEqual(['/srv/repos/site', '/srv/repos/site']);
    expect(a).toContain('--tmpfs');
    expect(a[a.indexOf('--tmpfs', a.indexOf('--tmpfs') + 1) + 1]).toBe(join(dir, 'cfg'));
    expect(a).not.toContain('/nonexistent');
    expect(a.slice(a.indexOf('--chdir'), a.indexOf('--chdir') + 3)).toEqual([
      '--chdir',
      home,
      '--clearenv',
    ]);
    const env: Record<string, string> = Object.fromEntries(
      pairs(a, '--setenv').map(([k, v]) => [k ?? '', v ?? '']),
    );
    expect(env).toEqual({
      PATH: `${BIN}:${process.env.PATH ?? ''}`,
      HOME: home,
      OA_HOME: '/opt/oa-test',
      FAKE_MODEL_KEY: 'sk-not-real',
      OA_CONNECTOR_NAME: 'claude',
    });
    expect(a.slice(a.indexOf('--') + 1)).toEqual(['node', `${FIXTURES}fake-acp.ts`]);

    // The agent behind the wrapper serves sessions as usual.
    const session = await s.open('claude', {
      cwd: dir,
      signal: signal(),
      log: createLogger({ sink: () => undefined }),
      onPermission: () => 'cancelled',
    });
    const gen = session.prompt('[[no-cost]]');
    let stop;
    for (;;) {
      const next = await gen.next();
      if (next.done) {
        stop = next.value;
        break;
      }
    }
    expect(stop).toMatchObject({ stopReason: 'end_turn' });
    session.close();
  });

  it('respawns the sandboxed agent when work_dir moves on reload, and only then', async () => {
    const s = makeSandboxed();
    await s.start();
    expect(recorded()).toHaveLength(1);
    await s.configure({ defaults: AgentDefaults.parse({}), workDir: work });
    expect(recorded()).toHaveLength(1);

    const moved = join(dir, 'work2');
    await s.configure({ defaults: AgentDefaults.parse({}), workDir: moved });
    await until(() => s.status()[0]?.state === 'up');
    const argvs = recorded();
    expect(argvs).toHaveLength(2);
    expect(pairs(argvs[1] ?? [], '--bind')).toEqual([[moved, moved]]);
    expect(existsSync(join(moved, 'home', 'claude'))).toBe(true);
    expect(lines).toContainEqual(
      expect.objectContaining({
        msg: 'connector.restart_requested',
        connector: 'claude',
        reason: 'work_dir changed',
      }),
    );
    expect(s.workDir).toBe(moved);
  });

  it('reports an unsandboxed agent as such and keeps it out of bwrap', async () => {
    const s = makeSandboxed('none');
    await s.start();
    expect(s.status()[0]).toMatchObject({ state: 'up', sandbox: 'none', network: 'host' });
    expect(existsSync(logFile)).toBe(false);
  });

  it('leaves a sandbox with a network allowlist one way out, the proxy, which filters', async () => {
    origin = createHttpServer((req, res) => res.end(`origin saw ${req.url ?? ''}`));
    await new Promise<void>((r) => origin?.listen(0, '127.0.0.1', r));
    const port = String((origin.address() as AddressInfo).port);
    const s = makeSandboxed({ backend: 'bwrap', network: { allow: [`127.0.0.1:${port}`] } });
    await s.start();
    expect(s.status()[0]).toMatchObject({ state: 'up', sandbox: 'bwrap', network: 'allowlist' });
    expect(lines).toContainEqual(
      expect.objectContaining({ msg: 'connector.up', connector: 'claude', network: 'allowlist' }),
    );

    // No network of its own; the proxy's socket bound in from the daemon's own directory
    // beside the core socket, which no sandbox sees.
    const a = recorded()[0] ?? [];
    expect(a).toContain('--unshare-net');
    const socket = pairs(a, '--ro-bind').find(([, dest]) => dest === SANDBOX_NET_SOCKET)?.[0] ?? '';
    expect(socket).toBe(join(dir, 'core.sock.net', `${String(process.pid)}-1.sock`));
    expect(existsSync(socket)).toBe(true);
    expect(statSync(dirname(socket)).mode & 0o777).toBe(0o700);
    expect(isInsidePath(work, socket)).toBe(false);
    expect(a.slice(a.indexOf('--') + 1)).toEqual([
      ...[process.execPath, '-e', NET_BRIDGE_SOURCE, '--', SANDBOX_NET_SOCKET],
      ...['node', `${FIXTURES}fake-acp.ts`],
    ]);
    expect(lines).toContainEqual(
      expect.objectContaining({
        msg: 'sandbox.net_proxy',
        connector: 'claude',
        socket,
        allow: `127.0.0.1:${port}`,
      }),
    );

    // The agent behind the bridge reaches the allowed host through its loopback proxy…
    const result = (): Record<string, unknown> =>
      JSON.parse(readFileSync(join(dir, 'FETCH_RESULT.json'), 'utf8')) as Record<string, unknown>;
    await turn(s, `[[fetch: http://127.0.0.1:${port}/hello]]`);
    expect(result()).toEqual({
      proxy: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+$/) as string,
      status: 200,
      body: 'origin saw /hello',
    });
    // …and nothing else, which the daemon logs and counts.
    await turn(s, `[[fetch: http://localhost:${port}/hello]]`);
    expect(result()).toMatchObject({
      status: 403,
      body: `247-agent: localhost:${port} is not in this sandbox's network allowlist\n`,
    });
    expect(lines).toContainEqual(
      expect.objectContaining({
        level: 'warn',
        msg: 'sandbox.net_denied',
        connector: 'claude',
        host: 'localhost',
        port: Number(port),
      }),
    );
    const requests = (result: string): number | undefined =>
      metrics.registry.value('oa_sandbox_net_requests_total', { connector: 'claude', result });
    expect([requests('allowed'), requests('denied')]).toEqual([1, 1]);

    // A respawn gets a proxy of its own; the old socket goes with the old process.
    await s.restart('claude');
    const next = pairs(recorded()[1] ?? [], '--ro-bind').find(
      ([, dest]) => dest === SANDBOX_NET_SOCKET,
    )?.[0];
    expect(next).not.toBe(socket);
    await until(() => !existsSync(socket));
    expect(existsSync(next ?? '')).toBe(true);
    await s.stop();
    expect(existsSync(dirname(socket))).toBe(false);
  });

  /** An origin on this machine's loopback, and what the fake agent's last fetch got. */
  const loopbackOrigin = async (): Promise<string> => {
    origin = createHttpServer((req, res) => res.end(`origin saw ${req.url ?? ''}`));
    await new Promise<void>((r) => origin?.listen(0, '127.0.0.1', r));
    return String((origin.address() as AddressInfo).port);
  };
  const fetched = (): Record<string, unknown> =>
    JSON.parse(readFileSync(join(dir, 'FETCH_RESULT.json'), 'utf8')) as Record<string, unknown>;

  it('refuses a name under allow that resolves to loopback, and says where it goes', async () => {
    const port = await loopbackOrigin();
    const s = makeSandboxed({ backend: 'bwrap', network: { allow: [`localhost:${port}`] } });
    await s.start();
    await turn(s, `[[fetch: http://localhost:${port}/hello]]`);
    expect(fetched()).toMatchObject({
      status: 403,
      body: expect.stringMatching(
        /^247-agent: localhost resolves to (127\.0\.0\.1|::1), a loopback or private address, .*list the name under network\.allow_private\n$/,
      ) as string,
    });
    expect(
      metrics.registry.value('oa_sandbox_net_requests_total', {
        connector: 'claude',
        result: 'denied',
      }),
    ).toBe(1);
  });

  it('reaches a name on this machine through allow_private, which opens the proxy by itself', async () => {
    const port = await loopbackOrigin();
    const s = makeSandboxed({
      backend: 'bwrap',
      network: { allow_private: [`localhost:${port}`] },
    });
    await s.start();
    expect(s.status()[0]).toMatchObject({ state: 'up', sandbox: 'bwrap', network: 'allowlist' });
    expect(lines).toContainEqual(
      expect.objectContaining({
        msg: 'sandbox.net_proxy',
        connector: 'claude',
        allow: '',
        allow_private: `localhost:${port}`,
      }),
    );
    await turn(s, `[[fetch: http://localhost:${port}/hello]]`);
    expect(fetched()).toMatchObject({ status: 200, body: 'origin saw /hello' });
  });

  it('cuts the network off entirely for an empty allowlist: no proxy, no bridge', async () => {
    const s = makeSandboxed({ backend: 'bwrap', network: { allow: [] } });
    await s.start();
    expect(s.status()[0]).toMatchObject({ state: 'up', sandbox: 'bwrap', network: 'none' });
    const a = recorded()[0] ?? [];
    expect(a).toContain('--unshare-net');
    expect(a).not.toContain(SANDBOX_NET_SOCKET);
    expect(a.slice(a.indexOf('--') + 1)).toEqual(['node', `${FIXTURES}fake-acp.ts`]);
    expect(lines.some((l) => l.msg === 'sandbox.net_proxy')).toBe(false);
  });

  it('shares the host network when the sandbox says nothing about it', async () => {
    const s = makeSandboxed();
    await s.start();
    expect(s.status()[0]).toMatchObject({ sandbox: 'bwrap', network: 'host' });
    expect(recorded()[0]).not.toContain('--unshare-net');
  });
});
