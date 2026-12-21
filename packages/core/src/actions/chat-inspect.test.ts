import { describe, expect, it } from 'vitest';

import type { InspectPort, InspectTask, RunDetail } from '../executor/inspect-port.js';
import type { AttemptRecord } from '../store/attempts.js';
import type { ConversationEntry, ConversationsPort } from '../store/conversations.js';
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
    result: {
      outcome: 'matched',
      event: {
        type: 'task.secret_sync.succeeded',
        source: 'task:secret_sync',
        payload: { run_id: 'run_secret', result: { token_url: 'https://internal/reset' } },
      },
    },
  }),
  run('run_test', 'site_chat', { status: 'running', finished_at: null }),
  run('run_other_chat', 'site_chat', { result: { reply: 'Your test results are fine.' } }),
  run('run_same_chat', 'site_chat', { result: { reply: 'The backup ran at 2.' } }),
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

const task = (name: string, over: Partial<InspectTask> = {}): InspectTask => ({
  name,
  display_name: null,
  description: null,
  trigger: 'manual',
  paused: false,
  chat: false,
  schedule: null,
  next_fire: null,
  types: null,
  ...over,
});

const TASKS: InspectTask[] = [
  task('backup', {
    description: 'Backs up the database.',
    trigger: 'cron',
    schedule: '0 2 * * *',
    next_fire: '2026-12-17T02:00:00.000Z',
  }),
  task('secret_sync'),
  task('site_build', {
    trigger: 'event',
    paused: true,
    types: ['task.secret_sync.succeeded', 'site.changed'],
  }),
  task('site_chat', { trigger: 'event', types: ['chat.message'], chat: true }),
];

/** A port over fixed tasks and runs; `site_build` was started by `secret_sync` and waits on it. */
const fakePort: InspectPort = {
  tasks: () => TASKS,
  eventNames: () => [],
  runs: (f) =>
    RUNS.filter(
      (r) =>
        (f.tasks === undefined || f.tasks.includes(r.task)) &&
        (f.statuses === undefined || f.statuses.includes(r.status)),
    ).slice(0, f.limit),
  run: (id): RunDetail | undefined => {
    const r = RUNS.find((x) => x.id === id);
    if (r === undefined) {
      return undefined;
    }
    return {
      run: r,
      chat: r.task === 'site_chat',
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
              filter: "payload.run_id == 'run_secret' && payload.task == 'secret_sync'",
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

/** This turn's conversation holds entries of `run_same_chat` (and of this run). */
const conversations = {
  entries: (id: number, f?: { run_id?: string }): ConversationEntry[] =>
    id === 1 && (f?.run_id === 'run_same_chat' || f?.run_id === 'run_test')
      ? [{ id: 1 } as ConversationEntry]
      : [],
} as unknown as ConversationsPort;

async function call(
  name: string,
  input: Record<string, JsonValue>,
  inspect?: string[],
  port: InspectPort = fakePort,
): Promise<ToolCallOutcome> {
  const action = ChatAction.parse({
    kind: 'chat',
    connector: 'chat',
    ...(inspect === undefined ? {} : { inspect }),
  });
  const ctx = testContext({ inspect: port, conversations });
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
  it('list_tasks lists only the tasks inspect matches, with how each starts', async () => {
    const out = await call('list_tasks', {}, VISIBLE);
    expect(json(out)).toEqual({
      tasks: [
        {
          name: 'backup',
          description: 'Backs up the database.',
          trigger: 'cron',
          schedule: '0 2 * * *',
          next_fire: expect.stringMatching(/^2026-12-17T\d\d:00:00[+-]\d\d:\d\d$/) as string,
          paused: false,
        },
        // The event type that names a hidden task is left out.
        { name: 'site_build', trigger: 'event', events: ['site.changed'], paused: true },
        { name: 'site_chat', trigger: 'event', events: ['chat.message'], paused: false },
      ],
    });
    expect(json(await call('list_tasks', {})).tasks).toHaveLength(4);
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
    expect(all.map((r) => r.id)).toEqual([
      'run_backup',
      'run_site',
      'run_test',
      'run_other_chat',
      'run_same_chat',
    ]);
    expect(all[0]).toMatchObject({ task: 'backup', status: 'failed', error: 'exit 1: disk full' });
  });

  it('list_runs asks the port for every task when inspect hides none, else for each visible one', async () => {
    const asked: unknown[] = [];
    const spy: InspectPort = {
      ...fakePort,
      runs: (f) => {
        asked.push(f.tasks);
        return fakePort.runs(f);
      },
    };
    await call('list_runs', {}, undefined, spy);
    await call('list_runs', {}, VISIBLE, spy);
    expect(asked).toEqual([undefined, ['backup', 'site_build', 'site_chat']]);
  });

  it('list_runs lists what is active in one call and marks the run of this turn', async () => {
    const out = json(await call('list_runs', { status: 'active' }, VISIBLE));
    expect(out).toEqual({
      runs: [
        expect.objectContaining({ id: 'run_site', status: 'waiting' }) as unknown,
        expect.objectContaining({ id: 'run_test', status: 'running', this_turn: true }) as unknown,
      ],
    });
    const line = (out.runs as Record<string, unknown>[])[0];
    expect(line).not.toHaveProperty('this_turn');
  });

  it('get_run answers for a hidden run as for one that does not exist', async () => {
    const hidden = await call('get_run', { id: 'run_secret' }, VISIBLE);
    const missing = await call('get_run', { id: 'run_nothing' }, VISIBLE);
    expect(hidden.content).toBe('unknown run "run_secret": list_runs lists the runs');
    expect(missing.content).toBe('unknown run "run_nothing": list_runs lists the runs');
    expect(hidden.kind).toBe('refused');
  });

  it('get_run names no hidden task in what started the run, what it waits for or an event of its result', async () => {
    const out = json(await call('get_run', { id: 'run_site' }, VISIBLE));
    expect(out).toMatchObject({
      id: 'run_site',
      status: 'waiting',
      started_by: { at: expect.any(String) as string },
      waiting_for: { until: null, on_timeout: 'fail' },
    });
    expect(out.started_by).not.toHaveProperty('event');
    expect(out.waiting_for).not.toHaveProperty('event');
    // The matched event's payload (that task's own result) is left out, its names replaced.
    expect(JSON.parse(out.result as string)).toEqual({
      outcome: 'matched',
      event: {
        type: 'task.<hidden>.succeeded',
        source: 'task:<hidden>',
        payload: '<left out: a hidden task>',
      },
    });
    // Free text a visible run wrote is shown as it is: inspect is no boundary for it.
    expect(out.error).toBe('timed out waiting for task.secret_sync.succeeded');
    // With the task visible, everything is shown.
    const open = json(await call('get_run', { id: 'run_site' }));
    expect(open).toMatchObject({
      started_by: { event: 'task.secret_sync.succeeded', source: 'task:secret_sync' },
      waiting_for: {
        event: 'task.secret_sync.succeeded',
        filter: "payload.run_id == 'run_secret' && payload.task == 'secret_sync'",
      },
    });
    expect(open.result).toMatch(/token_url/);
  });

  it("get_run replaces a hidden task's name in a wait's filter, which is config", async () => {
    const site = fakePort.run('run_site');
    if (site?.wait === undefined) {
      throw new Error('run_site waits');
    }
    const waiting: RunDetail = { ...site, wait: { ...site.wait, type: 'deploy.done' } };
    const port: InspectPort = { ...fakePort, run: () => waiting };
    const out = json(await call('get_run', { id: 'run_site' }, VISIBLE, port));
    expect(out.waiting_for).toEqual({
      event: 'deploy.done',
      filter: "payload.run_id == 'run_secret' && payload.task == '<hidden>'",
      until: null,
      on_timeout: 'fail',
    });
  });

  it("get_run shows a chat task's run whole only when it is of this turn's conversation", async () => {
    const other = json(await call('get_run', { id: 'run_other_chat' }));
    expect(other).toMatchObject({ id: 'run_other_chat', status: 'succeeded' });
    expect(other).not.toHaveProperty('result');
    expect(other).not.toHaveProperty('started_by');
    expect(other.left_out).toMatch(/another conversation/);
    const same = json(await call('get_run', { id: 'run_same_chat' }));
    expect(same.result).toBe('{"reply":"The backup ran at 2."}');
    expect(same).toHaveProperty('started_by');
    expect(same).not.toHaveProperty('left_out');
    expect(json(await call('get_run', { id: 'run_test' }))).not.toHaveProperty('left_out');
  });

  it("get_run leaves out what another conversation's run waits for in detail", async () => {
    const detail = fakePort.run('run_other_chat');
    if (detail === undefined) {
      throw new Error('run_other_chat');
    }
    // A turn of another chat parked on its confirmation question.
    const parked: RunDetail = {
      ...detail,
      run: { ...detail.run, status: 'waiting' },
      wait: {
        run_id: 'run_other_chat',
        task: detail.run.task,
        type: 'chat.reply',
        filter:
          "source == 'tg' && correlation_id == 'chat_confirm_0123' && to_string(payload.chat_id) == '-100777'",
        expires_at: '2026-12-17T10:05:00.000Z',
        on_timeout: 'succeed',
        resume: null,
        created_at: T0,
        consumed: [],
        outcome: null,
        event_id: null,
      },
    };
    const port: InspectPort = { ...fakePort, run: () => parked };
    const out = json(await call('get_run', { id: 'run_other_chat' }, undefined, port));
    expect(out.waiting_for).toEqual({
      event: 'chat.reply',
      until: expect.any(String) as string,
      on_timeout: 'succeed',
    });
    expect(JSON.stringify(out)).not.toMatch(/chat_confirm_0123|-100777/);
    expect(out.left_out).toMatch(/what it waits for/);
  });

  it('get_run shows the error, the attempts, a capped result and the end of the output', async () => {
    const out = json(await call('get_run', { id: 'run_backup' }, VISIBLE));
    expect(out).toMatchObject({
      status: 'failed',
      error: 'exit 1: disk full',
      // An attempt's error equal to the run's is left out.
      attempts: [
        { attempt: 1, status: 'failed' },
        { attempt: 2, status: 'failed' },
      ],
      output: {
        attempt: 1,
        stderr: expect.stringMatching(/^\[cut: 1009 earlier characters\]\n.*disk full$/s) as string,
      },
    });
    expect((out.attempts as Record<string, unknown>[])[0]).not.toHaveProperty('error');
    expect(out.result).toMatch(/^\{"big":"x+\n\[cut: \d+ more characters\]$/);
    // The error and the output come before the attempts.
    const keys = Object.keys(out);
    expect(keys.indexOf('error')).toBeLessThan(keys.indexOf('output'));
    expect(keys.indexOf('output')).toBeLessThan(keys.indexOf('attempts'));
    // Local time with its offset.
    expect(out.created).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/);
  });
});

describe('read tools within their caps', () => {
  const T = new Date().toISOString();
  const line = (i: number): string =>
    `${T} rsync: [sender] send_files failed to open "/srv/data/file${String(i)}.bin": Permission denied (13)\n`;
  const stderr = Array.from({ length: 200 }, (_, i) => line(i)).join('');
  const error = `exit code 23: ${stderr.slice(-1024)}`;

  it('get_run keeps the end of stderr and stays valid JSON, with attempts that repeat the error', async () => {
    const attempts: AttemptRecord[] = Array.from({ length: 5 }, (_, i) => ({
      run_id: 'run_rsync',
      attempt: i + 1,
      status: 'failed',
      started_at: T,
      finished_at: T,
      error: i === 0 ? `${error} (first)` : error,
      stdout: '"Starting backup"\n'.repeat(200),
      stderr,
    }));
    const r = run('run_rsync', 'backup', {
      status: 'failed',
      attempt: 5,
      error,
      result: { quoted: '"'.repeat(3000) },
    });
    const port: InspectPort = {
      ...fakePort,
      run: () => ({ run: r, attempts, wait: undefined, trigger: undefined, chat: false }),
    };
    const out = await call('get_run', { id: 'run_rsync' }, undefined, port);
    expect(out.kind).toBe('ok');
    expect(out.content.length).toBeLessThanOrEqual(8000);
    const view = JSON.parse(out.content) as Record<string, unknown>;
    expect((view.output as { stderr: string }).stderr).toMatch(
      /file199\.bin": Permission denied \(13\)\n$/,
    );
    expect(view.error).toMatch(/^exit code 23/);
    const errs = (view.attempts as { error?: string }[]).map((a) => a.error);
    expect(errs.filter((e) => e !== undefined)).toHaveLength(1);
  });

  it('list_runs with 20 long errors shows all 20 runs as valid JSON', async () => {
    const runs = Array.from({ length: 20 }, (_, i) =>
      run(`run_01JFZ3K8Q4X9T2M7B5N6P${String(i).padStart(4, '0')}`, 'backup', {
        status: 'failed',
        error: `exit code 23: ${'rsync: send_files failed to open "/srv/x.bin": Permission denied (13)\n'.repeat(5)}`,
      }),
    );
    const port: InspectPort = { ...fakePort, runs: () => runs };
    const out = await call('list_runs', { limit: 20 }, undefined, port);
    const view = JSON.parse(out.content) as { runs: { id: string; error: string }[] };
    expect(view.runs).toHaveLength(20);
    expect(view.runs[19]?.error).toMatch(/^exit code 23/);
  });

  it('list_tasks leaves display names to the system text, so they push no task out', async () => {
    const tasks = Array.from({ length: 60 }, (_, i) =>
      task(`task_${String(i)}`, {
        display_name: 'n'.repeat(80),
        types: ['x'.repeat(150)],
        trigger: 'event',
      }),
    );
    const out = await call('list_tasks', {}, ['*'], { ...fakePort, tasks: () => tasks });
    expect(out.content).not.toContain('display_name');
    expect(out.content).not.toContain('more_tasks');
  });

  it('list_tasks with many tasks shortens descriptions first and never drops a task unsaid', async () => {
    const many = (n: number, chars: number): InspectPort => ({
      ...fakePort,
      tasks: () =>
        Array.from({ length: n }, (_, i) =>
          task(`task_${String(i)}`, {
            description: 'd'.repeat(chars),
            trigger: 'event',
            types: ['x.y'],
          }),
        ),
    });
    const hundred = JSON.parse(
      (await call('list_tasks', {}, undefined, many(100, 500))).content,
    ) as {
      tasks: { name: string; description?: string }[];
    };
    expect(hundred.tasks).toHaveLength(100);
    expect(hundred.tasks[99]?.name).toBe('task_99');
    const lots = await call('list_tasks', {}, undefined, many(400, 500));
    expect(lots.content.length).toBeLessThanOrEqual(16000);
    const view = JSON.parse(lots.content) as { tasks: unknown[]; more_tasks: string[] };
    expect(view.tasks.length + view.more_tasks.length).toBe(400);
    expect(view.more_tasks.at(-1)).toBe('task_399');
  });
});
