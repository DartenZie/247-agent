import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { request } from 'node:http';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiClient, ApiConnectionError, ApiError } from './api/client.js';
import { MAX_SOCKET_PATH } from './api/socket-path.js';
import { AgentConfigError, startDaemon, type Daemon } from './daemon.js';
import { createLogger } from './log.js';
import { openStore } from './store/store.js';

const TASKS = `tasks:
  - name: ok
    trigger: { kind: manual }
    action: { kind: shell, cmd: ["true"] }
  - name: bad
    trigger: { kind: manual }
    action: { kind: shell, cmd: ["false"] }
  - name: on_ping
    trigger: { kind: event, type: ping, filter: "payload.n > \`1\`" }
    action: { kind: shell, cmd: ["true"] }
`;

const FIXTURES = new URL('../test/fixtures/', import.meta.url).pathname;

let dir: string;
let daemon: Daemon;
let api: ApiClient;
let lines: Record<string, unknown>[];

const log = () =>
  createLogger({
    level: 'debug',
    sink: (l) => lines.push(JSON.parse(l) as Record<string, unknown>),
  });

function raw(
  method: string,
  path: string,
  body?: string,
): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: daemon.config.socket, method, path }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => (text += c));
      res.on('end', () => {
        resolve({ status: res.statusCode ?? 0, body: text === '' ? null : JSON.parse(text) });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'oa-daemon-'));
  writeFileSync(join(dir, 'tasks.yaml'), TASKS);
  writeFileSync(
    join(dir, 'agent.yaml'),
    'db: state.db\nsocket: core.sock\nlog: { level: debug }\n',
  );
  lines = [];
  daemon = await startDaemon({ configFile: join(dir, 'agent.yaml'), log: log() });
  api = new ApiClient({ socketPath: daemon.config.socket });
});

afterEach(async () => {
  try {
    await daemon.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function settled(id: string) {
  await daemon.core.executor.idle();
  return api.getRun(id);
}

describe('startDaemon', () => {
  it('resolves paths from agent.yaml, opens the store and listens on the socket', async () => {
    expect(daemon.config.db).toBe(join(dir, 'state.db'));
    expect(existsSync(daemon.config.socket)).toBe(true);
    const health = await api.health();
    expect(health).toMatchObject({
      ok: true,
      status: 'ok',
      pid: process.pid,
      config_file: join(dir, 'agent.yaml'),
      tasks: 3,
      runs: { pending: 0, in_flight: 0 },
      checks: {
        dispatcher: { status: 'ok' },
        database: { status: 'ok' },
        connectors: { status: 'ok', up: 0, total: 0 },
      },
    });
    expect(daemon.core.store.cursors.get('health')).toBeGreaterThan(0);
    expect(lines.map((l) => l.msg)).toEqual(
      expect.arrayContaining(['core.started', 'api.listening', 'daemon.started']),
    );
  });

  it('answers 503 with the report when the database refuses a commit', async () => {
    const spy = vi.spyOn(daemon.core.store, 'probeWrite').mockImplementation(() => {
      throw new Error('attempt to write a readonly database');
    });
    await expect(raw('GET', '/v1/health')).resolves.toMatchObject({
      status: 503,
      body: { ok: false, status: 'failing' },
    });
    await expect(api.health()).resolves.toMatchObject({
      status: 'failing',
      checks: {
        database: { status: 'failing', error: 'attempt to write a readonly database' },
      },
    });
    spy.mockRestore();
    await expect(api.health()).resolves.toMatchObject({ ok: true, status: 'ok' });
  });

  it('refuses a bad agent file and a bad tasks file without leaving anything open', async () => {
    writeFileSync(join(dir, 'broken.yaml'), 'workers: many\n');
    await expect(
      startDaemon({ configFile: join(dir, 'broken.yaml'), log: log() }),
    ).rejects.toBeInstanceOf(AgentConfigError);

    writeFileSync(join(dir, 'tasks2.yaml'), 'tasks: []\n');
    writeFileSync(join(dir, 'agent2.yaml'), 'db: two.db\nsocket: two.sock\ntasks: tasks2.yaml\n');
    await expect(startDaemon({ configFile: join(dir, 'agent2.yaml'), log: log() })).rejects.toThrow(
      /invalid config/,
    );
    expect(existsSync(join(dir, 'two.sock'))).toBe(false);
  });

  it('binds a socket at the platform limit by its full name and refuses a longer one (#62)', async (t) => {
    const room = MAX_SOCKET_PATH - Buffer.byteLength(dir) - 1;
    if (room < 1) {
      t.skip('TMPDIR leaves no room for a socket name under the limit');
    }
    const at = join(dir, 'x'.repeat(room));
    expect(Buffer.byteLength(at)).toBe(MAX_SOCKET_PATH);
    writeFileSync(join(dir, 'at.yaml'), `db: at.db\nsocket: ${at}\n`);
    const second = await startDaemon({ configFile: join(dir, 'at.yaml'), log: log() });
    try {
      chmodSync(at, 0o660);
      await expect(new ApiClient({ socketPath: at }).health()).resolves.toMatchObject({ ok: true });
      expect(lines.some((l) => l.msg === 'api.socket_mode_failed')).toBe(false);
    } finally {
      await second.stop();
    }

    writeFileSync(join(dir, 'over.yaml'), `db: over.db\nsocket: ${at}y\n`);
    const err = await startDaemon({ configFile: join(dir, 'over.yaml'), log: log() }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(AgentConfigError);
    expect((err as AgentConfigError).result.issues).toEqual([
      { path: 'socket', message: expect.stringMatching(/1 over the \d+-byte limit/) as string },
    ]);
    expect(existsSync(at)).toBe(false);
    expect(existsSync(`${at}y`)).toBe(false);
  });

  it('refuses to start while another daemon holds the socket, but replaces a stale one', async () => {
    writeFileSync(join(dir, 'agent2.yaml'), 'db: two.db\nsocket: core.sock\n');
    await expect(startDaemon({ configFile: join(dir, 'agent2.yaml'), log: log() })).rejects.toThrow(
      /another daemon is listening/,
    );

    const stale = join(dir, 'stale.sock');
    const holder: Server = createServer();
    await new Promise<void>((resolve) => holder.listen(stale, resolve));
    holder.unref();
    await new Promise<void>((resolve) => {
      // Node unlinks the file on close; recreate it so it is a dead socket.
      holder.close(() => {
        resolve();
      });
    });
    writeFileSync(stale, '');
    writeFileSync(join(dir, 'agent3.yaml'), 'db: three.db\nsocket: stale.sock\n');
    const second = await startDaemon({ configFile: join(dir, 'agent3.yaml'), log: log() });
    try {
      expect(lines.some((l) => l.msg === 'api.stale_socket_removed')).toBe(true);
      await expect(new ApiClient({ socketPath: stale }).health()).resolves.toMatchObject({
        ok: true,
      });
    } finally {
      await second.stop();
    }
  });

  it('removes the socket on stop and the client reports the daemon as unreachable', async () => {
    const socket = daemon.config.socket;
    await daemon.stop();
    expect(existsSync(socket)).toBe(false);
    await expect(api.health()).rejects.toBeInstanceOf(ApiConnectionError);
  });

  it('reloads agent.yaml and manifests atomically, reports fixed keys and serves POST /v1/reload', async () => {
    // Add a connector, change workers, the log level and a limit, all in one reload.
    writeFileSync(
      join(dir, 'agent.yaml'),
      [
        'db: state.db',
        'socket: core.sock',
        'log: { level: warn }',
        'workers: 9',
        'limits: { max_runs_per_chain: 1 }',
        'connectors:',
        `  - { name: fake, exec: [node, "${FIXTURES}fake-mcp.ts"] }`,
        '',
      ].join('\n'),
    );
    const report = await api.reload();
    expect(report).toMatchObject({
      ok: true,
      restart_required: [],
      connectors: { added: ['fake'], removed: [], changed: [] },
      tasks: 3,
    });
    expect(report.files.map((f) => [f.file, f.ok])).toEqual([
      [join(dir, 'agent.yaml'), true],
      [join(dir, 'tasks.yaml'), true],
    ]);
    expect(daemon.config.workers).toBe(9);
    expect(daemon.config.log.level).toBe('warn');
    const sup = daemon.core.supervisor;
    if (sup === undefined) {
      throw new Error('no supervisor');
    }
    expect(sup.names()).toEqual(['fake']);
    while (sup.status()[0]?.state !== 'up') {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect((await api.listConnectors()).map((c) => c.name)).toEqual(['fake']);
    // The level change took: debug lines stop, warn lines still come.
    const before = lines.length;
    daemon.core.bus.publish({ type: 'ping', source: 'test', payload: { n: 2 } });
    await daemon.core.executor.idle();
    expect(lines.slice(before).filter((l) => l.level === 'debug' || l.level === 'info')).toEqual(
      [],
    );
    // The chain cap took: the chain's second event starts no run.
    const root = daemon.core.bus.publish({ type: 'ping', source: 'test', payload: { n: 3 } });
    if (root.status !== 'inserted') {
      throw new Error('duplicate');
    }
    daemon.core.bus.publish({
      type: 'ping',
      source: 'test',
      parent_id: root.event.id,
      payload: { n: 3 },
    });
    daemon.core.bus.dispatcher.drain();
    expect(lines.filter((l) => l.msg === 'event.chain_runs_exceeded')).toEqual([
      expect.objectContaining({ level: 'warn', root_event_id: root.event.id, limit: 1 }),
    ]);

    // An invalid manifest refuses the whole reload: the connector set and workers stay.
    mkdirSync(join(dir, 'connectors.d'));
    writeFileSync(join(dir, 'connectors.d', 'bad.yaml'), 'name: Bad Name\nexec: [x]\n');
    writeFileSync(
      join(dir, 'agent.yaml'),
      ['db: other.db', 'socket: core.sock', 'workers: 2', 'connectors: [connectors.d]', ''].join(
        '\n',
      ),
    );
    const refused = await daemon.reload();
    expect(refused).toMatchObject({ ok: false, restart_required: ['db'], tasks: 3 });
    expect(refused.files).toEqual([
      { file: join(dir, 'agent.yaml'), ok: true },
      {
        file: join(dir, 'connectors.d', 'bad.yaml'),
        ok: false,
        issues: [expect.objectContaining({ path: 'name' })],
      },
    ]);
    // The log alone says why: one error line per issue (#44).
    expect(lines.filter((l) => l.msg === 'daemon.reload_invalid')).toEqual([
      expect.objectContaining({
        level: 'error',
        file: join(dir, 'connectors.d', 'bad.yaml'),
        path: 'name',
        issue: expect.any(String) as string,
      }),
    ]);
    rmSync(join(dir, 'connectors.d'), { recursive: true });
    expect(daemon.config.workers).toBe(9);
    expect(sup.names()).toEqual(['fake']);

    // Removing the connector stops it; a bad agent.yaml is reported as such.
    writeFileSync(join(dir, 'agent.yaml'), 'db: state.db\nsocket: core.sock\n');
    expect(await daemon.reload()).toMatchObject({
      ok: true,
      connectors: { added: [], removed: ['fake'], changed: [] },
    });
    expect(sup.names()).toEqual([]);
    writeFileSync(join(dir, 'agent.yaml'), 'workers: many\n');
    const bad = await daemon.reload();
    expect(bad.ok).toBe(false);
    expect(bad.files[0]?.issues?.[0]?.path).toBe('workers');
    expect(lines.filter((l) => l.msg === 'daemon.reload_invalid').at(-1)).toMatchObject({
      level: 'error',
      file: bad.files[0]?.file,
      path: 'workers',
      issue: bad.files[0]?.issues?.[0]?.message,
    });
    expect(lines.filter((l) => l.msg === 'daemon.reload_needs_restart')).toHaveLength(1);
    await expect(raw('GET', '/v1/reload')).resolves.toMatchObject({ status: 405 });
  });

  it('serves Prometheus metrics on /metrics', async () => {
    const { run } = await api.run('ok');
    await settled(run.id);
    const text = await api.metrics();
    expect(text).toContain('# TYPE oa_runs_finished_total counter');
    expect(text).toContain('oa_runs_finished_total{task="ok",status="succeeded"} 1');
    expect(text).toContain('oa_run_attempts_total{task="ok"} 1');
    expect(text).toContain('oa_runs_queued_total{task="ok"} 1');
    expect(text).toContain('oa_events_published_total{type="manual.run",result="inserted"} 1');
    expect(text).toContain('oa_config_tasks 3');
    expect(text).toMatch(/oa_build_info\{version="[^"]+"\} 1/);
    expect(text).toMatch(/oa_db_size_bytes \d+/);
    expect(text).toMatch(/oa_api_requests_total\{method="POST",status="201"\} 1/);
    const res = await new Promise<{ status: number; type: string | undefined }>(
      (resolve, reject) => {
        const req = request(
          { socketPath: daemon.config.socket, method: 'GET', path: '/metrics' },
          (r) => {
            r.resume();
            resolve({ status: r.statusCode ?? 0, type: r.headers['content-type'] });
          },
        );
        req.on('error', reject);
        req.end();
      },
    );
    expect(res).toEqual({ status: 200, type: 'text/plain; version=0.0.4; charset=utf-8' });
    await expect(raw('POST', '/metrics')).resolves.toMatchObject({ status: 405 });
  });

  it('serves /metrics over TCP when metrics.listen is set, applied on reload (#59)', async () => {
    // Off unless configured.
    expect(daemon.metricsServer.address()).toBeUndefined();
    const agent = (extra: string): void => {
      writeFileSync(join(dir, 'agent.yaml'), `db: state.db\nsocket: core.sock\n${extra}`);
    };
    agent('metrics: { listen: "127.0.0.1:0" }\n');
    expect(await api.reload()).toMatchObject({ ok: true, restart_required: [] });
    const first = daemon.metricsServer.address();
    expect(first?.host).toBe('127.0.0.1');
    const scrape = (port: number | undefined): Promise<Response> =>
      fetch(`http://127.0.0.1:${String(port)}/metrics`);
    const res = await scrape(first?.port);
    expect(res.status).toBe(200);
    expect(await res.text()).toMatch(/oa_config_reloads_total\{result="ok"\} 1/);
    expect((await fetch(`http://127.0.0.1:${String(first?.port)}/v1/health`)).status).toBe(404);

    // An address in use: the rest of the reload applies, the endpoint stays where it was.
    const taken = await new Promise<Server>((resolve) => {
      const s = createServer();
      s.listen(0, '127.0.0.1', () => {
        resolve(s);
      });
    });
    const port = (taken.address() as { port: number }).port;
    agent(`workers: 7\nmetrics: { listen: "127.0.0.1:${String(port)}" }\n`);
    expect(await daemon.reload()).toMatchObject({ ok: true });
    expect(daemon.config.workers).toBe(7);
    expect(daemon.metricsServer.address()).toEqual(first);
    expect(lines.filter((l) => l.msg === 'metrics.listen_failed')).toEqual([
      expect.objectContaining({ level: 'error', listen: `127.0.0.1:${String(port)}` }),
    ]);

    // A restart with that address fails without leaving anything open.
    await daemon.stop();
    await expect(startDaemon({ configFile: join(dir, 'agent.yaml'), log: log() })).rejects.toThrow(
      /cannot listen for metrics/,
    );
    expect(existsSync(join(dir, 'core.sock'))).toBe(false);
    await new Promise<void>((resolve) =>
      taken.close(() => {
        resolve();
      }),
    );

    // Configured from the start; removing the key turns it off on reload.
    agent(`metrics: { listen: ${String(port)} }\n`);
    daemon = await startDaemon({ configFile: join(dir, 'agent.yaml'), log: log() });
    api = new ApiClient({ socketPath: daemon.config.socket });
    expect(daemon.metricsServer.address()).toEqual({ host: '127.0.0.1', port });
    expect((await scrape(port)).status).toBe(200);
    agent('');
    expect(await api.reload()).toMatchObject({ ok: true });
    expect(daemon.metricsServer.address()).toBeUndefined();
    await expect(scrape(port)).rejects.toThrow();
  });

  it('runs the retention pass on start and exposes it', async () => {
    expect(daemon.core.retention).toBeDefined();
    const report = await daemon.core.retention?.run();
    expect(report).toMatchObject({ runs: 0, ledger: 0, events: 0, workspaces: 0 });
    expect(lines.some((l) => l.msg === 'retention.purged')).toBe(true);
  });

  it('reloads the tasks file and keeps the old one when the new one is invalid', async () => {
    writeFileSync(join(dir, 'tasks.yaml'), 'tasks: [');
    expect((await daemon.reload()).ok).toBe(false);
    expect(daemon.core.config().tasks).toHaveLength(3);
    writeFileSync(join(dir, 'tasks.yaml'), TASKS.split('  - name: bad')[0] ?? '');
    expect((await daemon.reload()).ok).toBe(true);
    expect(daemon.core.config().tasks.map((t) => t.name)).toEqual(['ok']);
  });

  it('refuses a reload of a file that is not valid YAML without quoting it (#341)', async () => {
    const canary = 'canary-value-123';
    writeFileSync(join(dir, 'keys.yaml'), `api_key: ${canary}: [oops\n`, { mode: 0o600 });
    const refused = async (agentYaml: string, message: RegExp) => {
      writeFileSync(join(dir, 'agent.yaml'), `db: state.db\nsocket: core.sock\n${agentYaml}\n`);
      // SIGHUP and `oa reload` both end in daemon.reload(); the API serves its report.
      const report = await api.reload();
      expect(report.ok).toBe(false);
      expect(report.files.filter((f) => !f.ok)).toEqual([
        expect.objectContaining({
          file: join(dir, 'keys.yaml'),
          issues: [expect.objectContaining({ message: expect.stringMatching(message) as string })],
        }),
      ]);
      expect(JSON.stringify(report)).not.toContain(canary);
    };
    await refused('tasks: keys.yaml', /^YAML syntax error at line 1, column 10: /);
    await refused(
      'connectors: [keys.yaml]',
      /^cannot read manifest: YAML syntax error at line 1, column 10: /,
    );
    // One error line per refusal: core.config_invalid for the tasks, daemon.reload_invalid
    // for the manifest.
    expect(
      lines.filter((l) => l.level === 'error' && typeof l.issue === 'string').map((l) => l.issue),
    ).toEqual([
      expect.stringMatching(/^YAML syntax error at line 1, column 10/),
      expect.stringMatching(/^cannot read manifest: YAML syntax error at line 1, column 10/),
    ]);
    expect(JSON.stringify(lines)).not.toContain(canary);
    expect(daemon.core.config().tasks).toHaveLength(3);
  });

  it.skipIf(process.getuid?.() === 0)(
    'refuses a reload that cannot read tasks.d and keeps the previous config (#17)',
    async () => {
      mkdirSync(join(dir, 'tasks.d'));
      writeFileSync(join(dir, 'tasks.d', 'a.yaml'), TASKS);
      writeFileSync(
        join(dir, 'agent.yaml'),
        'db: state.db\nsocket: core.sock\nlog: { level: debug }\ntasks: tasks.d\n',
      );
      expect((await daemon.reload()).ok).toBe(true);
      chmodSync(join(dir, 'tasks.d'), 0o000);
      try {
        const report = await daemon.reload();
        expect(report).toMatchObject({ ok: false, tasks: 3 });
        expect(report.files.find((f) => !f.ok)).toMatchObject({
          file: join(dir, 'tasks.d'),
          issues: [{ message: expect.stringMatching(/^cannot read directory: EACCES/) as string }],
        });
        await expect(api.reload()).resolves.toMatchObject({ ok: false });
        expect(daemon.core.config().tasks).toHaveLength(3);
        expect((await api.health()).ok).toBe(true);
      } finally {
        chmodSync(join(dir, 'tasks.d'), 0o755);
      }
    },
  );
});

describe('GET /v1/cost', () => {
  it('sums the ledger since a duration or a timestamp and rejects bad queries', async () => {
    await expect(api.cost()).resolves.toMatchObject({ by: 'task', rows: [], total_usd: 0 });
    const r = await api.cost({ since: '2026-09-01', by: 'day' });
    expect(r).toMatchObject({ since: '2026-09-01T00:00:00.000Z', by: 'day', rows: [] });
    await expect(raw('GET', '/v1/cost?since=yesterday')).resolves.toMatchObject({ status: 400 });
    await expect(raw('GET', '/v1/cost?by=hour')).resolves.toMatchObject({ status: 400 });
    await expect(raw('POST', '/v1/cost')).resolves.toMatchObject({ status: 405 });
  });
});

describe('POST /v1/events', () => {
  it('publishes, deduplicates and dispatches to matching tasks', async () => {
    const first = await api.emit({
      type: 'ping',
      source: 'test',
      dedup_key: 'p1',
      payload: { n: 2 },
    });
    expect(first.status).toBe('inserted');
    if (first.status !== 'inserted') {
      return;
    }
    expect(first.event).toMatchObject({
      type: 'ping',
      source: 'test',
      depth: 0,
      payload: { n: 2 },
    });
    await expect(api.getEvent(first.event.id)).resolves.toEqual(first.event);

    const dup = await api.emit({
      type: 'ping',
      source: 'test',
      dedup_key: 'p1',
      payload: { n: 3 },
    });
    expect(dup).toMatchObject({
      status: 'duplicate',
      dedup_key: 'p1',
      event: { dedup_key: 'p1' },
    });

    const filtered = await api.emit({ type: 'ping', source: 'test', payload: { n: 0 } });
    expect(filtered.status).toBe('inserted');

    await daemon.core.executor.idle();
    const runs = await api.listRuns({ task: 'on_ping' });
    expect(runs.map((r) => [r.event_id, r.status])).toEqual([[first.event.id, 'succeeded']]);
  });

  it('threads correlation and depth through parent_id', async () => {
    const root = await api.emit({ type: 'a.b', source: 'test' });
    if (root.status !== 'inserted') {
      throw new Error('unexpected');
    }
    const child = await api.emit({ type: 'a.c', source: 'test', parent_id: root.event.id });
    expect(child.status === 'inserted' && child.event).toMatchObject({
      correlation_id: root.event.correlation_id,
      parent_id: root.event.id,
      depth: 1,
    });
    await expect(
      api.emit({ type: 'a.c', source: 'test', parent_id: 'evt_nope' }),
    ).rejects.toMatchObject({
      status: 400,
      message: expect.stringMatching(/unknown parent/) as unknown,
    });
  });

  it('rejects malformed events with 400 and per-field issues', async () => {
    const err = await api.emit({ type: 'Bad Type', source: '' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(400);
    expect((err as ApiError).issues.map((i) => i.path)).toEqual(['source']);
    await expect(api.emit({ type: 'bad type', source: 'x' })).rejects.toMatchObject({
      status: 400,
      message: expect.stringMatching(/invalid event type/) as unknown,
    });
    await expect(raw('POST', '/v1/events', '{not json')).resolves.toMatchObject({ status: 400 });
    await expect(
      raw('POST', '/v1/events', JSON.stringify({ type: 'x.y', extra: 1 })),
    ).resolves.toMatchObject({ status: 400 });
  });

  it('rejects the core-assigned keys of an event record and defaults source to api (#69)', async () => {
    for (const key of ['id', 'ts', 'depth', 'seq', 'origin']) {
      const value =
        key === 'id'
          ? 'evt_x'
          : key === 'ts'
            ? '2026-01-01T00:00:00Z'
            : key === 'origin'
              ? 'chat:assistant'
              : 1;
      await expect(
        raw('POST', '/v1/events', JSON.stringify({ type: 'x.y', [key]: value })),
        key,
      ).resolves.toMatchObject({ status: 400 });
    }
    await expect(raw('POST', '/v1/events', JSON.stringify({ type: 'x.y' }))).resolves.toMatchObject(
      { status: 201, body: { event: { source: 'api' } } },
    );
  });
});

describe('GET /v1/events', () => {
  it('lists the newest events in order, filters by type or pattern, and pages after a seq', async () => {
    await expect(api.listEvents()).resolves.toEqual([]);
    const emitted = async (type: string) => {
      const r = await api.emit({ type, source: 'test' });
      if (r.status !== 'inserted') {
        throw new Error('duplicate');
      }
      return r.event;
    };
    const a = await emitted('mail.in');
    const b = await emitted('mail.out');
    const c = await emitted('chat.in');
    const ids = (events: { id: string }[]) => events.map((e) => e.id);
    expect(ids(await api.listEvents())).toEqual([a.id, b.id, c.id]);
    expect(ids(await api.listEvents({ limit: 2 }))).toEqual([b.id, c.id]);
    expect(ids(await api.listEvents({ type: 'mail.*' }))).toEqual([a.id, b.id]);
    expect(ids(await api.listEvents({ type: 'chat.in' }))).toEqual([c.id]);
    expect(ids(await api.listEvents({ after: a.seq }))).toEqual([b.id, c.id]);
    expect(ids(await api.listEvents({ after: a.seq, type: 'chat.*', limit: 1 }))).toEqual([c.id]);
    await expect(api.listEvents({ type: 'Bad Type' })).rejects.toMatchObject({ status: 400 });
    await expect(raw('GET', '/v1/events?after=-1')).resolves.toMatchObject({ status: 400 });
  });
});

describe('POST /v1/runs and GET /v1/runs', () => {
  it('queues a manual run with the given input event and runs it to completion', async () => {
    const { event_id, run } = await api.run('ok', {
      type: 'custom.input',
      payload: { x: 1 },
      correlation_id: 'cor_test',
    });
    // The executor may already have picked the run up before the response was built.
    expect(run).toMatchObject({ task: 'ok', event_id, correlation_id: 'cor_test' });
    expect(['queued', 'running']).toContain(run.status);
    await expect(api.getEvent(event_id)).resolves.toMatchObject({
      type: 'manual.run',
      source: 'manual',
      payload: { task: 'ok', event: { type: 'custom.input', payload: { x: 1 } } },
    });
    expect((await settled(run.id)).status).toBe('succeeded');
  });

  it('reports a failed run with its error', async () => {
    const { run } = await api.run('bad');
    const final = await settled(run.id);
    expect(final.status).toBe('failed');
    expect(final.error).toMatch(/exit|false|1/);
  });

  it('lists newest first with status/task/limit filters', async () => {
    const a = await api.run('ok');
    const b = await api.run('bad');
    await daemon.core.executor.idle();
    expect((await api.listRuns()).map((r) => r.id)).toEqual([b.run.id, a.run.id]);
    expect((await api.listRuns({ status: 'failed' })).map((r) => r.task)).toEqual(['bad']);
    expect((await api.listRuns({ task: 'ok' })).map((r) => r.id)).toEqual([a.run.id]);
    expect(await api.listRuns({ limit: 1 })).toHaveLength(1);
    await expect(api.listRuns({ status: 'nope' as 'failed' })).rejects.toMatchObject({
      status: 400,
    });
  });

  it('answers 404 for unknown tasks, runs, events and routes, 405 for wrong methods', async () => {
    await expect(api.run('nope')).rejects.toMatchObject({ status: 404 });
    await expect(api.getRun('run_nope')).rejects.toMatchObject({ status: 404 });
    await expect(api.getEvent('evt_nope')).rejects.toMatchObject({ status: 404 });
    await expect(raw('GET', '/v1/nothing')).resolves.toMatchObject({ status: 404 });
    await expect(raw('DELETE', '/v1/health')).resolves.toMatchObject({ status: 405 });
    await expect(raw('PUT', '/v1/events')).resolves.toMatchObject({ status: 405 });
    await expect(api.getTranscript('run_nope')).rejects.toMatchObject({ status: 404 });
    await expect(api.getRunLedger('run_nope')).rejects.toMatchObject({ status: 404 });
  });

  it("serves a run's attempts with their times, error and output (#89)", async () => {
    const { run } = await api.run('bad');
    await settled(run.id);
    const body = await api.getRunAttempts(run.id);
    expect(body).toMatchObject({
      run_id: run.id,
      attempts: [{ run_id: run.id, attempt: 1, status: 'failed', stdout: null, stderr: null }],
    });
    expect(body.attempts[0]?.error).toMatch(/exit code 1/);
    expect(body.attempts[0]?.finished_at).not.toBeNull();
    await expect(api.getRunAttempts('run_nope')).rejects.toMatchObject({ status: 404 });
  });

  it("serves a run's transcript (empty for a shell run) and its ledger rows", async () => {
    const { run } = await api.run('ok');
    await settled(run.id);
    await expect(api.getTranscript(run.id)).resolves.toEqual({ run_id: run.id, entries: [] });
    daemon.core.store.transcripts.append({
      run_id: run.id,
      ts: '2026-09-29T10:00:00.000Z',
      turn: 1,
      kind: 'prompt',
      text: 'hello',
      data: null,
    });
    const second = daemon.core.store.transcripts.append({
      run_id: run.id,
      ts: '2026-09-29T10:00:01.000Z',
      turn: 1,
      kind: 'stop',
      text: null,
      data: { stop_reason: 'end_turn' },
    });
    const all = await api.getTranscript(run.id);
    expect(all.entries.map((e) => e.kind)).toEqual(['prompt', 'stop']);
    expect(all.entries[1]).toMatchObject({ id: second, data: { stop_reason: 'end_turn' } });
    const after = await api.getTranscript(run.id, { after: second - 1, limit: 5 });
    expect(after.entries.map((e) => e.id)).toEqual([second]);
    await expect(raw('GET', `/v1/runs/${run.id}/transcript?after=x`)).resolves.toMatchObject({
      status: 400,
    });

    daemon.core.store.ledger.insert({
      run_id: run.id,
      task: 'ok',
      provider: 'p',
      model: 'm',
      in_tok: 10,
      out_tok: 5,
      cache_read: 0,
      cache_write: 0,
      usd: 0.25,
      priced_by: 'table',
      ts: '2026-09-29T10:00:00.000Z',
    });
    const ledger = await api.getRunLedger(run.id);
    expect(ledger).toMatchObject({ run_id: run.id, total_usd: 0.25 });
    expect(ledger.entries).toMatchObject([{ provider: 'p', model: 'm', usd: 0.25 }]);
  });

  it('rejects oversized bodies', async () => {
    const big = JSON.stringify({ type: 'x.y', payload: 'a'.repeat(2 * 1024 * 1024) });
    // A client error before a complete response fails this test (#76). On Linux the client
    // can report EPIPE after it sent the whole body and read the whole response; that
    // response stands. See post() in api/server.test.ts.
    const res = await new Promise<{ status: number; text: string }>((resolve, reject) => {
      let result: { status: number; text: string } | undefined;
      const req = request(
        { socketPath: daemon.config.socket, method: 'POST', path: '/v1/events', agent: false },
        (r) => {
          let text = '';
          r.setEncoding('utf8');
          r.on('data', (c: string) => (text += c));
          r.on('end', () => {
            result = { status: r.statusCode ?? 0, text };
          });
        },
      );
      req.on('error', (err) => {
        if (result === undefined) {
          reject(err);
        } else {
          resolve(result);
        }
      });
      req.on('close', () => {
        if (result === undefined) {
          reject(new Error('the connection closed without a complete response'));
        } else {
          resolve(result);
        }
      });
      req.end(big);
    });
    expect(res).toEqual({ status: 413, text: '{"error":"request body exceeds 1048576 bytes"}' });
  });
});

describe('/v1/connectors', () => {
  it('lists nothing and answers 404 for a restart when no connector is configured', async () => {
    await expect(api.listConnectors()).resolves.toEqual([]);
    await expect(api.restartConnector('fake')).rejects.toMatchObject({ status: 404 });
    expect((await raw('GET', '/v1/connectors/fake/restart')).status).toBe(405);
  });

  it('listens before a connector that hangs in initialize is up (#195)', async () => {
    await daemon.stop();
    writeFileSync(
      join(dir, 'agent.yaml'),
      [
        'db: state.db',
        'socket: core.sock',
        'connectors:',
        '  - { name: slow, exec: [node, -e, "process.stdin.resume()"] }',
        '',
      ].join('\n'),
    );
    const started = startDaemon({ configFile: join(dir, 'agent.yaml'), log: log() });
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<'timeout'>((r) => {
      timer = setTimeout(() => {
        r('timeout');
      }, 2000);
    });
    const first = await Promise.race([started, timedOut]);
    clearTimeout(timer);
    daemon = await started; // stopped by afterEach either way
    expect(first).not.toBe('timeout');
    api = new ApiClient({ socketPath: daemon.config.socket });
    expect(await api.listConnectors()).toMatchObject([{ name: 'slow', state: 'starting' }]);
  }, 90_000); // before the fix startDaemon waited out the 60 s connect timeout

  it('lists supervised and built-in connectors and restarts a supervised one', async () => {
    await daemon.stop();
    writeFileSync(
      join(dir, 'agent.yaml'),
      [
        'db: state.db',
        'socket: core.sock',
        'secrets: { backend: env, prefix: T_ }',
        'connectors:',
        `  - { name: fake, exec: [node, "${FIXTURES}fake-mcp.ts"], config: { token: "\${secrets.tok}" }, restart: { base: 20ms, max: 100ms } }`,
        '  - { name: watch, builtin: poller, config: { connector: fake, op: echo, schedule: "0 0 1 1 *", item_key: id, event: fake.seen } }',
        '',
      ].join('\n'),
    );
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, T_TOK: 'v1' };
    {
      daemon = await startDaemon({ configFile: join(dir, 'agent.yaml'), log: log(), env });
      api = new ApiClient({ socketPath: daemon.config.socket });
      const sup = daemon.core.supervisor;
      if (sup === undefined) {
        throw new Error('no supervisor');
      }
      const s = () => sup.status()[0];
      while (s()?.state !== 'up') {
        await new Promise((r) => setTimeout(r, 10));
      }
      const list = await api.listConnectors();
      expect(list).toMatchObject([
        { name: 'fake', builtin: null, state: 'up', restarts: 0 },
        { name: 'watch', builtin: 'poller', state: 'up', pid: null },
      ]);
      const before = list[0]?.pid;

      env.T_TOK = 'v2'; // rotated at the backend
      const restarted = await api.restartConnector('fake');
      expect(restarted).toMatchObject({ name: 'fake', state: 'up', restarts: 0 });
      expect(restarted.pid).not.toBe(before);
      const signal = new AbortController().signal;
      await expect(sup.call('fake', 'env', {}, { signal })).resolves.toMatchObject({
        config: { token: 'v2' },
      });
      await expect(api.restartConnector('watch')).rejects.toMatchObject({ status: 409 });
      expect(JSON.stringify(lines)).not.toMatch(/"v1"|"v2"/);
    }
  });
});

describe('/v1/state', () => {
  it('puts, gets, lists and deletes state through the client and the raw API', async () => {
    expect(await api.getState('email', 'last_uid')).toBeUndefined();
    expect(await api.putState('email', 'last_uid', 42)).toMatchObject({
      namespace: 'email',
      key: 'last_uid',
      value: 42,
    });
    await api.putState('email', 'folder', { name: 'INBOX' });
    expect((await api.getState('email', 'last_uid'))?.value).toBe(42);
    expect((await api.listState('email')).map((e) => [e.key, e.value])).toEqual([
      ['folder', { name: 'INBOX' }],
      ['last_uid', 42],
    ]);
    expect(await api.deleteState('email', 'folder')).toBe(true);
    expect(await api.deleteState('email', 'folder')).toBe(false);
    expect(await api.listState('email')).toHaveLength(1);

    expect(await raw('GET', '/v1/state/email/nope')).toMatchObject({ status: 404 });
    expect(await raw('PUT', '/v1/state/email/x', '{"nope":1}')).toMatchObject({ status: 400 });
    expect(await raw('POST', '/v1/state/email/x', '{"value":1}')).toMatchObject({ status: 405 });
    expect(await raw('PUT', '/v1/state/a%2Fb/c%20d', '{"value":null}')).toMatchObject({
      status: 200,
      body: { namespace: 'a/b', key: 'c d', value: null },
    });
  });

  it('feeds ${state...} templates and state_updates', async () => {
    writeFileSync(
      join(dir, 'tasks.yaml'),
      TASKS +
        `  - name: cursor
    trigger: { kind: manual }
    action: { kind: shell, cmd: ["echo", "since=\${state.email.last_uid}"] }
    state_updates: { email.last_uid: "\${event.payload.uid}" }
`,
    );
    await daemon.reload();
    await api.putState('email', 'last_uid', 1);
    const { run } = await api.run('cursor', { payload: { uid: 9 } });
    expect(await settled(run.id)).toMatchObject({ status: 'succeeded', result: 'since=1' });
    expect((await api.getState('email', 'last_uid'))?.value).toBe(9);
  });
});

describe('secrets and child processes (GHSA-7pxm-h374-rwf3)', () => {
  it('keeps the env backend secrets out of an unsandboxed shell step, its result and its event', async () => {
    await daemon.stop();
    writeFileSync(
      join(dir, 'agent.yaml'),
      'db: state.db\nsocket: core.sock\nsecrets: { backend: env }\n',
    );
    writeFileSync(
      join(dir, 'tasks.yaml'),
      [
        'tasks:',
        '  - name: show_env',
        '    trigger: { kind: manual }',
        '    action: { kind: shell, cmd: [sh, -c, "env | sort"], env: { MINE: "${env.PLAIN}" } }',
        '',
      ].join('\n'),
    );
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      PLAIN: 'visible',
      OA_SECRET_DEMO_TOKEN: 'not-a-real-secret',
    };
    daemon = await startDaemon({ configFile: join(dir, 'agent.yaml'), log: log(), env });
    api = new ApiClient({ socketPath: daemon.config.socket });
    const { run } = await api.run('show_env');
    const done = await settled(run.id);
    expect(done.status).toBe('succeeded');
    const out = done.result as string;
    expect(out).toContain('PLAIN=visible');
    expect(out).toContain('MINE=visible');
    expect(out).not.toContain('OA_SECRET_DEMO_TOKEN');
    expect(out).not.toContain('not-a-real-secret');
    const events = await api.listEvents({ type: 'task.show_env.succeeded' });
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events[0]?.payload)).not.toContain('not-a-real-secret');
  });

  it("keeps a connector's own secret out of the run, the log, the store and stderr when its op error quotes it (#375)", async () => {
    await daemon.stop();
    writeFileSync(
      join(dir, 'agent.yaml'),
      [
        'db: state.db',
        'socket: core.sock',
        'secrets: { backend: env, prefix: T_ }',
        'connectors:',
        `  - { name: fake, exec: [node, "${FIXTURES}fake-mcp.ts"], env: { API_TOKEN: "\${secrets.tok}" } }`,
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(dir, 'tasks.yaml'),
      [
        'tasks:',
        '  - name: quoted',
        '    trigger: { kind: manual }',
        '    action: { kind: connector, connector: fake, op: fail_env, args: { names: [API_TOKEN] } }',
        '',
      ].join('\n'),
    );
    const stderr: string[] = [];
    const write = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderr.push(String(chunk));
      return true;
    });
    try {
      const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, T_TOK: 'tok-canary-375-daemon' };
      daemon = await startDaemon({ configFile: join(dir, 'agent.yaml'), log: log(), env });
      api = new ApiClient({ socketPath: daemon.config.socket });
      while (daemon.core.supervisor?.status()[0]?.state !== 'up') {
        await new Promise((r) => setTimeout(r, 10));
      }
      const { run } = await api.run('quoted');
      const done = await settled(run.id);
      expect(done).toMatchObject({
        status: 'failed',
        error: 'fake.fail_env: refused: API_TOKEN=[secret:tok]',
      });
      await daemon.stop();
    } finally {
      write.mockRestore();
    }
    // Every byte the store wrote, the write-ahead log too.
    const db = ['state.db', 'state.db-wal']
      .filter((f) => existsSync(join(dir, f)))
      .map((f) => readFileSync(join(dir, f)).toString('latin1'))
      .join('');
    expect(db).toContain('[secret:tok]');
    for (const where of [JSON.stringify(lines), db, stderr.join('')]) {
      expect(where.includes('tok-canary-375')).toBe(false);
    }
  });
});

/**
 * systemd's default `KillMode=control-group` sends SIGTERM to every process of the unit at
 * the moment it signals the daemon: the daemon, a `shell` action's child, the connectors.
 */
describe('a stop whose signal also reaches the children (#348)', () => {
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

  /** The pid written to `file`, once it is there; killed after the test either way. */
  async function pidIn(file: string): Promise<number> {
    await until(() => existsSync(file) && readFileSync(file, 'utf8').trim() !== '');
    const pid = Number(readFileSync(file, 'utf8').trim());
    pidsToKill.push(pid);
    return pid;
  }

  async function until(pred: () => boolean, ms = 10_000): Promise<void> {
    const end = Date.now() + ms;
    while (!pred()) {
      if (Date.now() > end) {
        throw new Error('timed out waiting');
      }
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  it('gives back the runs whose processes it killed, fails none and respawns nothing', async () => {
    await daemon.stop();
    const child = join(dir, 'child.pid');
    const op = join(dir, 'op.pid');
    writeFileSync(
      join(dir, 'tasks.yaml'),
      [
        TASKS,
        '  - name: sleeper',
        '    trigger: { kind: manual }',
        `    action: { kind: shell, cmd: [sh, -c, "echo $$ > ${child}; exec sleep 30"] }`,
        '  - name: fetch',
        '    trigger: { kind: manual }',
        `    action: { kind: connector, connector: fake, op: slow, args: { ms: 30000, mark: "${op}" } }`,
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(dir, 'agent.yaml'),
      [
        'db: state.db',
        'socket: core.sock',
        'shutdown: { grace: 10s }',
        'connectors:',
        `  - { name: fake, exec: [node, "${FIXTURES}fake-mcp.ts"], restart: { base: 20ms, max: 100ms } }`,
        '',
      ].join('\n'),
    );
    daemon = await startDaemon({ configFile: join(dir, 'agent.yaml'), log: log() });
    api = new ApiClient({ socketPath: daemon.config.socket });
    await until(() => daemon.core.supervisor?.status()[0]?.state === 'up');
    const shellRun = (await api.run('sleeper')).run;
    const opRun = (await api.run('fetch')).run;
    const childPid = await pidIn(child);
    const connectorPid = await pidIn(op); // the op is in the connector's handler

    // As systemd does it: the daemon's stop and the children's SIGTERM in the same instant.
    const stopped = daemon.stop();
    process.kill(childPid, 'SIGTERM');
    process.kill(connectorPid, 'SIGTERM');
    // A run asked for once the stop has begun is left for the next start.
    const late = daemon.core.runTask('ok').run;
    await stopped;

    const msgs = lines.map((l) => String(l.msg));
    expect(lines.filter((l) => l.msg === 'run.failed')).toEqual([]);
    expect(msgs).not.toContain('connector.restart_scheduled');
    expect(
      lines
        .filter((l) => l.msg === 'run.abandoned')
        .map((l) => [l.task, l.reason])
        .sort(),
    ).toEqual([
      ['fetch', 'connector "fake" exited'],
      ['sleeper', 'shell child killed by SIGTERM'],
    ]);
    expect(lines.filter((l) => l.msg === 'executor.children_killed')).toMatchObject([
      { level: 'warn', runs: 2 },
    ]);
    // The connector's exit is logged, but nothing is respawned.
    expect(lines.filter((l) => l.msg === 'connector.exited')).toMatchObject([
      { connector: 'fake', stopping: true },
    ]);
    const store = openStore(daemon.config.db);
    try {
      expect(store.runs.getById(shellRun.id)).toMatchObject({ status: 'running', attempt: 0 });
      expect(store.runs.getById(opRun.id)).toMatchObject({ status: 'running', attempt: 0 });
      expect(store.runs.getById(late.id)).toMatchObject({ status: 'queued', attempt: 0 });
      expect(
        store.events
          .listAfter(0, 1000)
          .map((e) => e.type)
          .filter((t) => t.startsWith('task.')),
      ).toEqual([]);
    } finally {
      store.close();
    }
  }, 30_000);

  it('runs a given-back connector op again at the next start, though its connector is not up yet', async () => {
    await daemon.stop();
    const op = join(dir, 'op.pid');
    // The connector answers `initialize` only once this file exists (`FAKE_START_GATE`).
    const gate = join(dir, 'gate');
    writeFileSync(
      join(dir, 'tasks.yaml'),
      [
        TASKS,
        '  - name: fetch',
        '    trigger: { kind: manual }',
        `    action: { kind: connector, connector: fake, op: slow, args: { ms: "\${to_number(env.SLOW_MS)}", mark: "${op}" } }`,
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(dir, 'agent.yaml'),
      [
        'db: state.db',
        'socket: core.sock',
        'log: { level: debug }',
        'shutdown: { grace: 10s }',
        'connectors:',
        `  - { name: fake, exec: [node, "${FIXTURES}fake-mcp.ts"], env: { FAKE_START_GATE: "${gate}" } }`,
        '',
      ].join('\n'),
    );
    const env = (ms: number): NodeJS.ProcessEnv => ({
      PATH: process.env.PATH,
      SLOW_MS: String(ms),
    });

    writeFileSync(gate, '');
    daemon = await startDaemon({
      configFile: join(dir, 'agent.yaml'),
      log: log(),
      env: env(30_000),
    });
    api = new ApiClient({ socketPath: daemon.config.socket });
    await until(() => daemon.core.supervisor?.status()[0]?.state === 'up');
    const run = (await api.run('fetch')).run;
    const connectorPid = await pidIn(op);
    const stopped = daemon.stop();
    process.kill(connectorPid, 'SIGTERM');
    await stopped;
    expect(lines.filter((l) => l.msg === 'run.abandoned')).toMatchObject([{ run_id: run.id }]);

    // The next start: the run is resumed while its connector is still starting.
    rmSync(gate);
    lines = [];
    daemon = await startDaemon({ configFile: join(dir, 'agent.yaml'), log: log(), env: env(10) });
    api = new ApiClient({ socketPath: daemon.config.socket });
    await until(() => lines.some((l) => l.msg === 'run.started' && l.run_id === run.id));
    expect(daemon.core.supervisor?.status()[0]?.state).toBe('starting');
    writeFileSync(gate, '');
    const ended = (l: Record<string, unknown>): boolean =>
      (l.msg === 'run.succeeded' || l.msg === 'run.failed') && l.run_id === run.id;
    await until(() => lines.some(ended));

    expect(await api.getRun(run.id)).toMatchObject({
      status: 'succeeded',
      attempt: 1,
      error: null,
    });
    expect(lines.filter((l) => l.msg === 'run.failed')).toEqual([]);
    expect(lines.filter((l) => l.msg === 'connector.waiting')).toMatchObject([
      { connector: 'fake', op: 'slow' },
    ]);
    const failed = await api.listEvents({ type: 'task.fetch.failed' });
    expect(failed).toEqual([]);
  }, 30_000);
});
