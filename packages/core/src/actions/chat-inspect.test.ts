import { describe, expect, it } from 'vitest';

import type { InspectPort, RunDetail } from '../executor/inspect-port.js';
import type { AttemptRecord } from '../store/attempts.js';
import type { JsonValue, RunRecord } from '../store/types.js';
import { ChatAction } from './chat.js';
import { chatInspect } from './chat-inspect.js';
import type { ChatTurn } from './chat-extension.js';
import { runToolCall, type ChatToolContext, type ToolCallOutcome } from './chat-tools.js';
import { testContext } from './testing.js';

const T0 = '2026-12-16T08:00:00.000Z';

function run(id: string, task: string, over: Partial<RunRecord> = {}): RunRecord {
  return {
    id,
    task,
    event_id: `evt_${id}`,
    correlation_id: 'cor_1',
    status: 'succeeded',
    attempt: 1,
    created_at: T0,
    started_at: T0,
    finished_at: T0,
    result: null,
    error: null,
    ...over,
  };
}

const RUNS = [
  run('run_backup', 'backup', {
    status: 'failed',
    error: 'exit 1: disk full',
    result: { big: 'x'.repeat(5000) },
  }),
  run('run_secret', 'secret_sync'),
  run('run_site', 'site_build', {
    status: 'waiting',
    finished_at: null,
    error: 'timed out waiting for task.secret_sync.succeeded',
    result: { from: 'task:secret_sync' },
  }),
];

const attempt = (over: Partial<AttemptRecord>): AttemptRecord => ({
  run_id: 'run_backup',
  attempt: 1,
  status: 'failed',
  started_at: T0,
  finished_at: T0,
  error: 'exit 1: disk full',
  stdout: null,
  stderr: null,
  ...over,
});

/** A port over fixed tasks and runs; `site_build` was started by `secret_sync` and waits on it. */
const fakePort: InspectPort = {
  tasks: () => [
    { name: 'backup', description: 'Backs up the database.', trigger: 'cron', paused: false },
    { name: 'secret_sync', description: null, trigger: 'manual', paused: false },
    { name: 'site_build', description: null, trigger: 'event', paused: true },
  ],
  runs: (f) => RUNS.filter((r) => f.tasks.includes(r.task)).slice(0, f.limit),
  run: (id): RunDetail | undefined => {
    const r = RUNS.find((x) => x.id === id);
    if (r === undefined) {
      return undefined;
    }
    return {
      run: r,
      attempts:
        r.id === 'run_backup'
          ? [attempt({ stderr: `${'e'.repeat(3000)}disk full` }), attempt({ attempt: 2 })]
          : [],
      wait:
        r.id === 'run_site'
          ? {
              run_id: r.id,
              task: r.task,
              type: 'task.secret_sync.succeeded',
              filter: "payload.run_id == 'run_secret'",
              expires_at: null,
              on_timeout: 'fail',
              resume: null,
              created_at: T0,
              consumed: [],
              outcome: null,
              event_id: null,
            }
          : undefined,
      trigger: {
        seq: 1,
        id: r.event_id,
        type: r.id === 'run_site' ? 'task.secret_sync.succeeded' : 'cron.tick',
        source: r.id === 'run_site' ? 'task:secret_sync' : 'scheduler',
        ts: T0,
        correlation_id: 'cor_1',
        parent_id: null,
        dedup_key: null,
        depth: 0,
        origin: null,
        payload: { result: 'secret_sync says hi' },
      },
    };
  },
};

const turn: ChatTurn = {
  kind: 'user',
  conversation: { id: 1, connector: 'chat', chat_id: '42' },
  trigger: testContext().event,
  people: () => [],
};

async function call(
  name: string,
  input: Record<string, JsonValue>,
  inspect?: string[],
): Promise<ToolCallOutcome> {
  const action = ChatAction.parse({
    kind: 'chat',
    connector: 'chat',
    ...(inspect === undefined ? {} : { inspect }),
  });
  const ctx = testContext({ inspect: fakePort });
  const tools = new Map(chatInspect.tools?.(turn, action, ctx).map((t) => [t.name, t]));
  const t: ChatToolContext = {
    action: ctx,
    turn,
    callId: 'toolu_1',
    dedupKey: 'chat:run_test:toolu_1',
    repeat: false,
    resumed: undefined,
    park: () => Promise.reject(new Error('no park here')),
  };
  return runToolCall(tools, { id: 'toolu_1', name, input }, t);
}

const json = (o: ToolCallOutcome): Record<string, unknown> =>
  JSON.parse(o.content) as Record<string, unknown>;

const VISIBLE = ['backup', 'site_*'];

describe('read tools', () => {
  it('list_tasks lists only the tasks inspect matches', async () => {
    const out = await call('list_tasks', {}, VISIBLE);
    expect(json(out)).toEqual({
      tasks: [
        { name: 'backup', description: 'Backs up the database.', trigger: 'cron', paused: false },
        { name: 'site_build', description: null, trigger: 'event', paused: true },
      ],
    });
    expect(json(await call('list_tasks', {})).tasks).toHaveLength(3);
  });

  it('list_runs answers for a hidden task as for one that does not exist', async () => {
    const hidden = await call('list_runs', { task: 'secret_sync' }, VISIBLE);
    const missing = await call('list_runs', { task: 'site_nothing' }, VISIBLE);
    expect(hidden).toEqual({
      content: 'unknown task "secret_sync": list_tasks lists the tasks',
      isError: true,
      kind: 'refused',
    });
    expect(missing.content).toBe('unknown task "site_nothing": list_tasks lists the tasks');
    const all = json(await call('list_runs', {}, VISIBLE)).runs as { id: string }[];
    expect(all.map((r) => r.id)).toEqual(['run_backup', 'run_site']);
    expect(all[0]).toMatchObject({ task: 'backup', status: 'failed', error: 'exit 1: disk full' });
  });

  it('get_run answers for a hidden run as for one that does not exist', async () => {
    const hidden = await call('get_run', { id: 'run_secret' }, VISIBLE);
    const missing = await call('get_run', { id: 'run_nothing' }, VISIBLE);
    expect(hidden.content).toBe('unknown run "run_secret": list_runs lists the runs');
    expect(missing.content).toBe('unknown run "run_nothing": list_runs lists the runs');
    expect(hidden.kind).toBe('refused');
  });

  it('get_run never names a hidden task: not in what started the run, nor in what it waits for', async () => {
    const out = await call('get_run', { id: 'run_site' }, VISIBLE);
    expect(out.content).not.toMatch(/secret/);
    expect(json(out)).toMatchObject({
      error: 'timed out waiting for task.<hidden>.succeeded',
      result: '{"from":"task:<hidden>"}',
    });
    const listed = await call('list_runs', {}, VISIBLE);
    expect(listed.content).not.toMatch(/secret/);
    expect(json(out)).toMatchObject({
      id: 'run_site',
      status: 'waiting',
      started_by: { at: expect.any(String) as string },
      waiting_for: { until: null, on_timeout: 'fail' },
    });
    // With the task visible, both are shown.
    const open = json(await call('get_run', { id: 'run_site' }));
    expect(open).toMatchObject({
      started_by: { event: 'task.secret_sync.succeeded', source: 'task:secret_sync' },
      waiting_for: {
        event: 'task.secret_sync.succeeded',
        filter: "payload.run_id == 'run_secret'",
      },
    });
  });

  it('get_run shows the error, the attempts, a capped result and the end of the output', async () => {
    const out = json(await call('get_run', { id: 'run_backup' }, VISIBLE));
    expect(out).toMatchObject({
      status: 'failed',
      error: 'exit 1: disk full',
      attempts: [{ attempt: 1 }, { attempt: 2 }],
      output: {
        attempt: 1,
        stderr: expect.stringMatching(/^\[cut: 1509 earlier characters\]\n.*disk full$/s) as string,
      },
    });
    expect(out.result).toMatch(/^\{"big":"x+\n\[cut: \d+ more characters\]$/);
    // Local time with its offset.
    expect(out.created).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/);
  });
});
