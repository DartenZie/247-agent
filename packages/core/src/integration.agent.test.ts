/**
 * An `agent` task end to end on a real daemon: the fake ACP agent (a real child process
 * speaking the Agent Client Protocol over stdio) runs one session per run in a workspace
 * under `work_dir`, its permission requests go through the task's policy, its reported
 * cost lands in the ledger, and RESULT.json drives the routing: `done` runs the post gates
 * and emits `site.change_ready`, `blocked` emits `site.change_blocked` and a deterministic
 * task replies through the fake chat connector, a refusal fails the run and reaches `notify`.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ApiClient } from './api/client.js';
import { startDaemon, type Daemon } from './daemon.js';
import { createLogger } from './log.js';
import { openStore } from './store/store.js';

const FIXTURES = new URL('../test/fixtures/', import.meta.url).pathname;

const AGENT = `
db: state.db
socket: core.sock
tasks: tasks.yaml
log: { level: debug }
secrets: { backend: file, path: secrets.yaml }
defaults:
  retry: { attempts: 1 }
  agent: { connector: coder, max_tool_calls: 10, budget: { max_usd: 1 }, work_dir: work }
budgets: { daily_usd: 5 }
connectors:
  - name: coder
    exec: [node, ${FIXTURES}fake-acp.ts]
    transport: acp
    env: { FAKE_MODEL_KEY: "\${secrets.model_key}" }
  - name: chat
    exec: [node, ${FIXTURES}fake-chat.ts]
    emits: [chat.reply]
    ops: [send]
    config: { token: "\${secrets.chat_token}" }
  - name: tools
    exec: [node, ${FIXTURES}fake-mcp.ts]
    ops: [fail_env]
    env: { API_TOKEN: "\${secrets.tool_token}", API_URL: "https://internal.canary375.test/v1" }
`;

const TASKS = `
tasks:
  - name: change_site
    trigger: { kind: manual }
    timeout: 20s
    action:
      kind: agent
      model: claude-sonnet-5
      workspace: { kind: temp }
      tools: [read, edit, execute]
      bash_allow: ["npm run build"]
      prompt: |
        Apply this request to the site.
        <email>
        \${event.payload.body}
        </email>
      result: { path: RESULT.json }
      output_schema: schemas/site_change.json
      post:
        - cmd: [sh, -c, 'test -f data/events.yaml && echo gated > gate.txt']
        - cmd: [sh, -c, 'echo "\${result.summary}" > summary.txt']
    emit:
      - type: site.change_ready
        when: "result.status == 'done'"
        payload: { summary: "\${result.summary}", worktree: "\${run.workspace}" }
      - type: site.change_blocked
        when: "result.status == 'blocked'"
        payload: { summary: "\${result.summary}", missing: "\${result.missing}" }

  - name: tell_human
    trigger: { kind: manual }
    timeout: 20s
    action:
      kind: agent
      model: claude-opus-5
      effort: high
      workspace: { kind: temp }
      tools: [read, other]
      mcp_servers: [chat]
      prompt: "\${event.payload.body}"

  - name: use_tool
    trigger: { kind: manual }
    timeout: 20s
    action:
      kind: agent
      model: claude-sonnet-5
      workspace: { kind: temp }
      tools: [read, other]
      mcp_servers: [tools]
      prompt: "\${event.payload.body}"

  - name: reply_blocked
    trigger: { kind: event, type: site.change_blocked }
    action:
      kind: connector
      connector: chat
      op: send
      args: { text: "Cannot do it yet: \${event.payload.summary} (missing: \${join(', ', event.payload.missing)})" }

  - name: notify
    trigger: { kind: event, type: ["task.*.failed", budget.exceeded] }
    action:
      kind: connector
      connector: chat
      op: send
      args: { text: "[247-agent] \${event.type}: \${event.payload.error}" }
`;

const SCHEMA = JSON.stringify({
  type: 'object',
  required: ['status', 'summary'],
  properties: { files_changed: { type: 'array', items: { type: 'string' } } },
});

let dir: string;
let daemon: Daemon;
let api: ApiClient;
let lines: Record<string, unknown>[];

beforeEach(async () => {
  // Real path: workspaces are created under the resolved work_dir (macOS: /private/var).
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'oa-ia-')));
  writeFileSync(join(dir, 'agent.yaml'), AGENT);
  writeFileSync(join(dir, 'tasks.yaml'), TASKS);
  writeFileSync(
    join(dir, 'secrets.yaml'),
    'model_key: "sk-model-not-real"\nchat_token: "tok"\ntool_token: "tok-canary-375-bridge"\n',
    {
      mode: 0o600,
    },
  );
  mkdirSync(join(dir, 'schemas'));
  writeFileSync(join(dir, 'schemas', 'site_change.json'), SCHEMA);
  lines = [];
  daemon = await startDaemon({
    configFile: join(dir, 'agent.yaml'),
    log: createLogger({
      level: 'debug',
      sink: (l) => lines.push(JSON.parse(l) as Record<string, unknown>),
    }),
  });
  api = new ApiClient({ socketPath: daemon.config.socket });
  await until(() => daemon.core.supervisor?.status().every((s) => s.state === 'up') ?? false);
});

afterEach(async () => {
  try {
    await daemon.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function until(pred: () => Promise<boolean> | boolean, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await pred())) {
    if (Date.now() > end) {
      throw new Error('timed out waiting');
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

const settled = async (id: string) => {
  await until(async () => ['succeeded', 'failed'].includes((await api.getRun(id)).status));
  await daemon.core.executor.idle();
  return api.getRun(id);
};

describe('agent task on the fake ACP connector', () => {
  it('mcp_servers: the agent calls a connector op through the tool bridge, never seeing its config; model and effort are set on the session', async () => {
    const { run } = await api.run('tell_human', {
      payload: {
        body: '[[mcp: chat send {"text":"asked by the agent"}]] [[config]] [[result: {"status":"done","summary":"told"}]]',
      },
    });
    expect(await settled(run.id)).toMatchObject({
      status: 'succeeded',
      result: { status: 'done' },
    });
    expect((await api.getState('chat', 'sent'))?.value).toEqual(['asked by the agent']);
    const mcp = JSON.parse(readFileSync(join(dir, 'work', run.id, 'MCP_RESULT.json'), 'utf8')) as {
      tools: string[];
    };
    expect(mcp.tools).toEqual(['send']);
    expect(JSON.parse(readFileSync(join(dir, 'work', run.id, 'CONFIG.json'), 'utf8'))).toEqual({
      model: 'claude-opus-5',
      effort: 'high',
    });
    expect(lines.filter((l) => l.msg === 'agent.permission')).toMatchObject([
      { allowed: true, tool_kind: 'other', title: 'mcp__chat__send' },
    ]);
    expect(lines).toContainEqual(
      expect.objectContaining({
        msg: 'agent.mcp_call',
        run_id: run.id,
        connector: 'chat',
        op: 'send',
        ok: true,
      }),
    );
    expect(
      existsSync(join(dir, 'work', '.mcp')) ? readdirSync(join(dir, 'work', '.mcp')) : [],
    ).toEqual([]);
  });

  it("mcp_servers: an op's error reaches the agent and its transcript without the connector's own values (#375)", async () => {
    const { run } = await api.run('use_tool', {
      payload: {
        body: '[[mcp: tools fail_env {"names":["API_TOKEN","API_URL"]}]] [[result: {"status":"done","summary":"tried"}]]',
      },
    });
    expect(await settled(run.id)).toMatchObject({ status: 'succeeded' });
    const said = 'refused: API_TOKEN=[secret:tool_token] API_URL=[env:API_URL]';
    const mcp = JSON.parse(
      readFileSync(join(dir, 'work', run.id, 'MCP_RESULT.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(mcp.result).toEqual({ isError: true, content: [{ type: 'text', text: said }] });
    const { entries } = await api.getTranscript(run.id);
    expect(entries.some((e) => e.kind === 'text' && (e.text ?? '').includes(said))).toBe(true);
    const CANARY = /tok-canary-375|internal\.canary375/;
    expect(JSON.stringify(entries)).not.toMatch(CANARY);
    expect(JSON.stringify(lines)).not.toMatch(CANARY);
  });

  it('done: edits in the workspace under the policy, runs the gates, ledgers the cost, emits change_ready', async () => {
    const { run } = await api.run('change_site', {
      payload: {
        body: '[[edit: data/events.yaml]] [[run: npm run build]] [[cost: 0.12]] [[result: {"status":"done","summary":"added the spring event","files_changed":["data/events.yaml"]}]]',
      },
    });
    const done = await settled(run.id);
    expect(done).toMatchObject({
      status: 'succeeded',
      result: {
        status: 'done',
        summary: 'added the spring event',
        files_changed: ['data/events.yaml'],
      },
    });
    const ws = join(dir, 'work', run.id);
    expect(readFileSync(join(ws, 'data/events.yaml'), 'utf8')).toBe('edited by fake-acp\n');
    expect(readFileSync(join(ws, 'gate.txt'), 'utf8')).toBe('gated\n');
    expect(readFileSync(join(ws, 'summary.txt'), 'utf8')).toBe('added the spring event\n');

    const events = daemon.core.store.events.listAfter(0, 100);
    expect(events.map((e) => e.type)).toEqual([
      'manual.run',
      'task.change_site.succeeded',
      'site.change_ready',
    ]);
    expect(events[2]?.payload).toEqual({ summary: 'added the spring event', worktree: ws });

    const cost = await api.cost({ by: 'provider' });
    expect(cost.rows).toEqual([
      expect.objectContaining({ key: 'coder', calls: 1, in_tok: 1000, out_tok: 200, usd: 0.12 }),
    ]);
    expect(lines.filter((l) => l.msg === 'agent.permission')).toMatchObject([
      { allowed: true, tool_kind: 'execute' },
      { allowed: true, tool_kind: 'edit' },
    ]);
    expect(lines.find((l) => l.msg === 'agent.turn')).toMatchObject({
      provider: 'coder',
      model: 'claude-sonnet-5',
      priced_by: 'provider',
    });
    expect(JSON.stringify(lines)).not.toContain('sk-model-not-real');

    // A permission request is answered as it arrives while `tool_call` updates queue behind
    // the runner's loop, so the decision may precede or follow the call it answers.
    const { entries } = await api.getTranscript(run.id);
    const kinds = entries.map((e) => e.kind);
    expect(kinds.slice(0, 2)).toEqual(['prompt', 'text']);
    expect(kinds.slice(-4)).toEqual(['text', 'usage', 'stop', 'result']);
    expect([...kinds.slice(2, -4)].sort()).toEqual(
      [
        'permission',
        'tool_call',
        'tool_call_update',
        'permission',
        'tool_call',
        'tool_call_update',
      ].sort(),
    );
    const byKind = (kind: string) => entries.filter((e) => e.kind === kind);
    expect(entries[0]?.text).toContain('Apply this request to the site.');
    expect(entries[1]?.text).toBe('Working on it. ');
    expect(byKind('permission').map((e) => e.data)).toMatchObject([
      { tool_kind: 'execute', allowed: true },
      { tool_kind: 'edit', allowed: true },
    ]);
    expect(byKind('tool_call').map((e) => e.data)).toMatchObject([
      { tool_kind: 'execute', command: 'npm run build' },
      { tool_kind: 'edit', locations: [join(ws, 'data/events.yaml')] },
    ]);
    expect(byKind('tool_call_update').map((e) => e.data)).toMatchObject([
      { status: 'completed' },
      { status: 'completed' },
    ]);
    expect(byKind('usage')[0]?.data).toEqual({ used: 1200, size: 200_000, cost_usd: 0.12 });
    expect(byKind('stop')[0]?.data).toEqual({
      stop_reason: 'end_turn',
      input_tokens: 1000,
      output_tokens: 200,
    });
    expect(byKind('result')[0]?.data).toMatchObject({ status: 'done' });
    expect(entries.every((e) => e.run_id === run.id && e.turn === 1)).toBe(true);
    expect(JSON.stringify(entries)).not.toContain('sk-model-not-real');
  }, 30_000);

  it('blocked: skips the gates, still succeeds, and the reply task tells the sender what is missing', async () => {
    const { run } = await api.run('change_site', {
      payload: {
        body: '[[result: {"status":"blocked","summary":"no date for the event","missing":["date","venue"]}]]',
      },
    });
    const done = await settled(run.id);
    expect(done).toMatchObject({
      status: 'succeeded',
      result: { status: 'blocked', summary: 'no date for the event', missing: ['date', 'venue'] },
    });
    await until(
      async () => (await api.listRuns({ task: 'reply_blocked', status: 'succeeded' })).length === 1,
    );
    expect(existsSync(join(dir, 'work', run.id, 'gate.txt'))).toBe(false);
    expect((await api.getState('chat', 'sent'))?.value).toEqual([
      'Cannot do it yet: no date for the event (missing: date, venue)',
    ]);
    expect(daemon.core.store.events.listAfter(0, 100).map((e) => e.type)).toEqual([
      'manual.run',
      'task.change_site.succeeded',
      'site.change_blocked',
      'task.reply_blocked.succeeded',
    ]);
  }, 30_000);

  it('refusal and a refused command fail the run, remove the workspace and reach notify', async () => {
    const { run } = await api.run('change_site', {
      payload: { body: '[[run: rm -rf /]] [[refuse]]' },
    });
    const failed = await settled(run.id);
    expect(failed).toMatchObject({ status: 'failed', error: 'the agent refused the request' });
    expect(existsSync(join(dir, 'work', run.id))).toBe(false);
    expect(lines.filter((l) => l.msg === 'agent.permission')).toMatchObject([
      { allowed: false, reason: expect.stringMatching(/bash_allow/) as string },
    ]);
    await until(
      async () => (await api.listRuns({ task: 'notify', status: 'succeeded' })).length === 1,
    );
    expect((await api.getState('chat', 'sent'))?.value).toEqual([
      '[247-agent] task.change_site.failed: the agent refused the request',
    ]);
  }, 30_000);
});

/**
 * systemd's default `KillMode=control-group` signals the agent program and a gate's child
 * at the moment it signals the daemon: `daemon.stop()` is the daemon's half, `process.kill`
 * the rest. The run is given back, not failed (#348).
 */
describe('agent task during a stop whose signal also reaches the children (#348)', () => {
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

  /** Adds an agent task whose prompt is the event's body and whose gate runs `gate`. */
  async function addTask(gate: string[]): Promise<void> {
    writeFileSync(
      join(dir, 'tasks.yaml'),
      TASKS +
        `
  - name: stopped_mid_run
    trigger: { kind: manual }
    timeout: 60s
    action:
      kind: agent
      workspace: { kind: temp }
      tools: [read]
      prompt: "\${event.payload.body}"
      post:
        - cmd: ${JSON.stringify(gate)}
`,
    );
    expect(await daemon.reload()).toMatchObject({ ok: true });
  }

  /** What the store holds once the daemon has stopped: the run and the lifecycle events. */
  function afterStop(runId: string) {
    const store = openStore(join(dir, 'state.db'));
    try {
      return {
        run: store.runs.getById(runId),
        attempts: store.attempts.listByRun(runId),
        failed: store.events
          .listAfter(0, 1000)
          .filter((e) => e.type.endsWith('.failed'))
          .map((e) => e.type),
      };
    } finally {
      store.close();
    }
  }

  it('gives the run back when the agent program is killed mid-turn', async () => {
    await addTask(['true']);
    const { run } = await api.run('stopped_mid_run', {
      payload: { body: '[[tools: 1]] [[slow: 30000]]' },
    });
    await until(() => lines.some((l) => l.msg === 'agent.tool_call' && l.run_id === run.id));
    const agent = daemon.core.supervisor?.status().find((c) => c.name === 'coder')?.pid ?? 0;
    pidsToKill.push(agent);

    const stopped = daemon.stop();
    process.kill(agent, 'SIGTERM');
    await stopped;

    expect(afterStop(run.id)).toMatchObject({
      run: { status: 'running', attempt: 0 },
      attempts: [{ attempt: 1, status: 'interrupted' }],
      failed: [],
    });
    expect(lines.filter((l) => l.msg === 'run.abandoned')).toMatchObject([
      { run_id: run.id, reason: 'agent "coder" exited' },
    ]);
  }, 30_000);

  it('gives the run back when a post gate is killed', async () => {
    const pidFile = join(dir, 'gate.pid');
    await addTask(['sh', '-c', `echo $$ > ${pidFile}; exec sleep 30`]);
    const { run } = await api.run('stopped_mid_run', {
      payload: { body: '[[result: {"status":"done","summary":"ok"}]]' },
    });
    await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== '');
    const gate = Number(readFileSync(pidFile, 'utf8').trim());
    pidsToKill.push(gate);

    const stopped = daemon.stop();
    process.kill(gate, 'SIGTERM');
    await stopped;

    expect(afterStop(run.id)).toMatchObject({
      run: { status: 'running', attempt: 0 },
      attempts: [{ attempt: 1, status: 'interrupted' }],
      failed: [],
    });
    expect(lines.filter((l) => l.msg === 'run.abandoned')).toMatchObject([
      { run_id: run.id, reason: 'shell child killed by SIGTERM' },
    ]);
  }, 30_000);

  it('runs the given-back run again at the next start, though its agent is not up yet', async () => {
    await daemon.stop();
    // The agent answers `initialize` only once this file exists (`FAKE_START_GATE`).
    const gate = join(dir, 'gate');
    writeFileSync(
      join(dir, 'agent.yaml'),
      AGENT.replace(
        'env: { FAKE_MODEL_KEY: "${secrets.model_key}" }',
        `env: { FAKE_MODEL_KEY: "\${secrets.model_key}", FAKE_START_GATE: "${gate}" }`,
      ),
    );
    const pidFile = join(dir, 'gate.pid');
    const resumed = join(dir, 'resumed');
    // The post gate passes once `resumed` exists; until then it waits to be killed.
    const postGate = `[ -e ${resumed} ] && exit 0; echo $$ > ${pidFile}; exec sleep 30`;
    writeFileSync(
      join(dir, 'tasks.yaml'),
      TASKS +
        `
  - name: stopped_mid_run
    trigger: { kind: manual }
    timeout: 60s
    action:
      kind: agent
      workspace: { kind: temp }
      tools: [read]
      prompt: "\${event.payload.body}"
      post:
        - cmd: ${JSON.stringify(['sh', '-c', postGate])}
`,
    );
    const start = async (): Promise<void> => {
      daemon = await startDaemon({
        configFile: join(dir, 'agent.yaml'),
        log: createLogger({
          level: 'debug',
          sink: (l) => lines.push(JSON.parse(l) as Record<string, unknown>),
        }),
      });
      api = new ApiClient({ socketPath: daemon.config.socket });
    };

    writeFileSync(gate, '');
    await start();
    await until(() => daemon.core.supervisor?.status().every((s) => s.state === 'up') ?? false);
    const { run } = await api.run('stopped_mid_run', {
      payload: { body: '[[result: {"status":"done","summary":"ok"}]]' },
    });
    await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== '');
    const gatePid = Number(readFileSync(pidFile, 'utf8').trim());
    pidsToKill.push(gatePid);
    const stopped = daemon.stop();
    process.kill(gatePid, 'SIGTERM');
    await stopped;
    expect(afterStop(run.id)).toMatchObject({ run: { status: 'running', attempt: 0 } });

    // The next start: the run is resumed while its agent is still starting.
    rmSync(gate);
    writeFileSync(resumed, '');
    lines = [];
    await start();
    await until(() => lines.some((l) => l.msg === 'run.started' && l.run_id === run.id));
    expect(daemon.core.supervisor?.status().find((c) => c.name === 'coder')?.state).toBe(
      'starting',
    );
    writeFileSync(gate, '');

    expect(await settled(run.id)).toMatchObject({ status: 'succeeded', attempt: 1, error: null });
    expect(lines.filter((l) => l.msg === 'run.failed')).toEqual([]);
    expect(lines.filter((l) => l.msg === 'connector.waiting')).toMatchObject([
      { connector: 'coder', op: null },
    ]);
    expect(afterStop(run.id).failed).toEqual([]);
  }, 30_000);
});
