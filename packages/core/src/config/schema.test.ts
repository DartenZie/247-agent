import { describe, expect, it } from 'vitest';

import { TasksFile } from './schema.js';

const action = { kind: 'shell', cmd: ['true'] };

function issues(input: unknown): { path: string; message: string }[] {
  const r = TasksFile.safeParse(input);
  if (r.success) {
    return [];
  }
  return r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
}

function withTask(task: Record<string, unknown>): unknown {
  return { tasks: [{ name: 'a', action, ...task }] };
}

describe('TasksFile schema', () => {
  it('accepts minimal cron, event and manual tasks and applies defaults', () => {
    const r = TasksFile.safeParse({
      tasks: [
        { name: 'c', trigger: { kind: 'cron', schedule: '*/5 * * * *' }, action },
        { name: 'e', trigger: { kind: 'event', type: 'email.received' }, action },
        { name: 'm', trigger: { kind: 'manual' }, action },
      ],
    });
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.tasks[0]?.concurrency).toBe(1);
      expect(r.data.tasks[0]?.trigger).toEqual({
        kind: 'cron',
        schedule: '*/5 * * * *',
        overlap: 'skip',
        missed: 'skip',
      });
    }
  });

  it('accepts missed: skip | run_once on a cron trigger and nothing else (#99)', () => {
    const cron = (missed: unknown) =>
      issues(withTask({ trigger: { kind: 'cron', schedule: '0 3 * * *', missed } }));
    expect(cron('run_once')).toEqual([]);
    expect(cron('skip')).toEqual([]);
    expect(cron('all').map((i) => i.path)).toEqual(['tasks.0.trigger.missed']);
  });

  it('accepts declared manual params and rejects bad names, defaults and enums', () => {
    expect(
      issues(
        withTask({
          trigger: {
            kind: 'manual',
            params: {
              name: { type: 'string', description: 'who to greet' },
              age: { type: 'integer', required: false },
              env: { enum: ['staging', 'prod'], default: 'staging' },
            },
          },
        }),
      ),
    ).toEqual([]);
    const bad = (params: unknown) => issues(withTask({ trigger: { kind: 'manual', params } }));
    expect(bad({ 'Bad-Name': {} })[0]?.path).toBe('tasks.0.trigger.params.Bad-Name');
    expect(bad({ n: { type: 'integer', default: 'x' } })).toEqual([
      { path: 'tasks.0.trigger.params.n.default', message: 'expected integer, got string "x"' },
    ]);
    expect(bad({ n: { enum: ['a'], default: 'b' } })).toEqual([
      { path: 'tasks.0.trigger.params.n.default', message: 'expected one of "a", got "b"' },
    ]);
    expect(bad({ n: { type: 'integer', enum: ['a'] } })).toEqual([
      { path: 'tasks.0.trigger.params.n.enum.0', message: 'expected integer, got string "a"' },
    ]);
    expect(bad({ n: { required: true, default: 'x' } })[0]?.message).toMatch(
      /a param with a default is not required/,
    );
    expect(bad({ n: { type: 'date' } })[0]?.path).toBe('tasks.0.trigger.params.n.type');
  });

  it('rejects invalid cron expressions, never-firing schedules and unknown time zones', () => {
    expect(issues(withTask({ trigger: { kind: 'cron', schedule: '61 * * * *' } }))).toEqual([
      {
        path: 'tasks.0.trigger.schedule',
        message: expect.stringMatching(/Invalid value for minute/) as string,
      },
    ]);
    expect(
      issues(withTask({ trigger: { kind: 'cron', schedule: '0 0 30 2 *' } }))[0]?.message,
    ).toMatch(/never fires/);
    expect(
      issues(withTask({ trigger: { kind: 'cron', schedule: '* * * * *', tz: 'Nope/Zone' } })),
    ).toEqual([
      { path: 'tasks.0.trigger.tz', message: expect.stringMatching(/unknown time zone/) as string },
    ]);
    expect(
      issues(withTask({ trigger: { kind: 'cron', schedule: '0 9 * * *', tz: 'Europe/Prague' } })),
    ).toEqual([]);
  });

  it('takes type as a pattern or a list of them, and returns the list', () => {
    const one = TasksFile.parse(withTask({ trigger: { kind: 'event', type: 'a.b' } }));
    const two = TasksFile.parse(withTask({ trigger: { kind: 'event', type: ['a.b', 'c.*'] } }));
    expect(one.tasks[0]?.trigger).toEqual({ kind: 'event', type: ['a.b'] });
    expect(two.tasks[0]?.trigger).toEqual({ kind: 'event', type: ['a.b', 'c.*'] });
    // Parsing the result again yields it unchanged.
    expect(TasksFile.parse(two)).toEqual(two);
    expect(issues(withTask({ trigger: { kind: 'event', type: [] } }))[0]?.path).toBe(
      'tasks.0.trigger.type',
    );
  });

  it('requires type', () => {
    expect(issues(withTask({ trigger: { kind: 'event' } }))[0]?.message).toBe(
      '"type" is required: an event type pattern, or a list of them',
    );
  });

  it('reads type_any as type, and refuses both', () => {
    const old = TasksFile.parse(withTask({ trigger: { kind: 'event', type_any: ['a.b', 'c.*'] } }));
    const now = TasksFile.parse(withTask({ trigger: { kind: 'event', type: ['a.b', 'c.*'] } }));
    expect(old).toEqual(now);
    expect(
      issues(withTask({ trigger: { kind: 'event', type: 'a.b', type_any: ['c.d'] } })),
    ).toEqual([
      {
        path: 'tasks.0.trigger.type_any',
        message: '"type" and its older name "type_any" are both given; keep only "type"',
      },
    ]);
  });

  it('rejects bad type patterns with a precise path', () => {
    expect(issues(withTask({ trigger: { kind: 'event', type: 'task.**' } }))[0]?.path).toBe(
      'tasks.0.trigger.type',
    );
    expect(
      issues(withTask({ trigger: { kind: 'event', type: ['ok.fine', 'task.fail*'] } }))[0]?.path,
    ).toBe('tasks.0.trigger.type.1');
  });

  it('rejects invalid filters', () => {
    expect(
      issues(withTask({ trigger: { kind: 'event', type: 'a.b', filter: 'payload.x ==' } })),
    ).toEqual([
      {
        path: 'tasks.0.trigger.filter',
        message: expect.stringMatching(/invalid JMESPath/) as string,
      },
    ]);
  });

  it('rejects duplicate names, unknown keys, bad names and bad durations', () => {
    expect(
      issues({
        tasks: [
          { name: 'a', trigger: { kind: 'manual' }, action },
          { name: 'a', trigger: { kind: 'manual' }, action },
        ],
      }),
    ).toEqual([{ path: 'tasks.1.name', message: expect.stringMatching(/duplicate/) as string }]);
    expect(issues(withTask({ trigger: { kind: 'manual' }, trigers: 1 }))[0]?.message).toMatch(
      /Unrecognized key/,
    );
    expect(
      issues({ tasks: [{ name: 'Bad-Name', trigger: { kind: 'manual' }, action }] })[0]?.path,
    ).toBe('tasks.0.name');
    expect(issues(withTask({ trigger: { kind: 'manual' }, timeout: '5 minutes' }))[0]?.path).toBe(
      'tasks.0.timeout',
    );
    expect(
      issues(withTask({ trigger: { kind: 'manual' }, action: { kind: 'teleport' } }))[0]?.path,
    ).toBe('tasks.0.action.kind');
  });

  it('rejects on_failure and points to the failed event', () => {
    expect(
      issues(withTask({ trigger: { kind: 'manual' }, on_failure: { notify: 'chat' } })),
    ).toEqual([
      {
        path: 'tasks.0.on_failure',
        message:
          'on_failure is not supported: trigger another task on the "task.a.failed" event instead',
      },
    ]);
  });

  it('rejects timer durations a Node timer cannot hold, and a zero timeout', () => {
    const manual = { kind: 'manual' };
    expect(issues(withTask({ trigger: manual, timeout: '24d' }))).toEqual([]);
    expect(issues(withTask({ trigger: manual, timeout: '577h' }))[0]?.path).toBe('tasks.0.timeout');
    for (const timeout of ['30d', '0s']) {
      expect(issues(withTask({ trigger: manual, timeout }))).toEqual([
        {
          path: 'tasks.0.timeout',
          message: expect.stringMatching(/between 1ms and 24d/) as string,
        },
      ]);
    }
    expect(issues(withTask({ trigger: manual, retry: { base: '25d', max: '30d' } }))).toEqual([
      { path: 'tasks.0.retry.base', message: expect.stringMatching(/24d/) as string },
      { path: 'tasks.0.retry.max', message: expect.stringMatching(/24d/) as string },
    ]);
    expect(
      issues(
        withTask({
          trigger: manual,
          action: { kind: 'connector', connector: 'c', op: 'o', timeout: '30d' },
        }),
      ),
    ).toEqual([
      { path: 'tasks.0.action.timeout', message: expect.stringMatching(/24d/) as string },
    ]);
  });

  it('rejects a task that listens to its own lifecycle events', () => {
    expect(
      issues({
        tasks: [{ name: 'notify', trigger: { kind: 'event', type: 'task.notify.failed' }, action }],
      }),
    ).toEqual([
      { path: 'tasks.0.trigger.type', message: expect.stringMatching(/its own/) as string },
    ]);
    expect(
      issues({
        tasks: [
          { name: 'notify', trigger: { kind: 'event', type: 'task.notify.cancelled' }, action },
        ],
      }),
    ).toEqual([
      { path: 'tasks.0.trigger.type', message: expect.stringMatching(/its own/) as string },
    ]);
    expect(
      issues({
        tasks: [{ name: 'notify', trigger: { kind: 'event', type: ['task.*.failed'] }, action }],
      }),
    ).toEqual([]);
  });
});
