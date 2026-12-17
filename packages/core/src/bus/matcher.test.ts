import { describe, expect, it } from 'vitest';

import { createLogger } from '../log.js';
import type { EventRecord } from '../store/types.js';
import { labelledEventTypes, taskSource } from './matcher.js';
import { config, shell } from './testing.js';

function ev(over: Partial<EventRecord>): EventRecord {
  return {
    seq: 1,
    id: 'evt_1',
    type: 'x.y',
    source: 'test',
    ts: '2026-09-19T10:00:00.000Z',
    correlation_id: 'cor_1',
    parent_id: null,
    dedup_key: null,
    depth: 0,
    origin: null,
    payload: null,
    ...over,
  };
}

const cronTask = config([
  { name: 'poll', trigger: { kind: 'cron', schedule: '* * * * *' }, action: shell },
]).tasks[0];
const manualTask = config([{ name: 'm', trigger: { kind: 'manual' }, action: shell }]).tasks[0];
const notify = config([
  {
    name: 'notify',
    trigger: { kind: 'event', type_any: ['task.*.failed', 'budget.exceeded'] },
    action: shell,
  },
]).tasks[0];
const classify = config([
  {
    name: 'classify',
    trigger: {
      kind: 'event',
      type: 'email.received',
      filter: "payload.from == 'editor@example.com'",
    },
    action: shell,
  },
]).tasks[0];

describe('compileTask', () => {
  it('cron tasks match only their own tick', () => {
    expect(cronTask?.overlapSkip).toBe(true);
    expect(cronTask?.matches(ev({ type: 'cron.tick', payload: { task: 'poll' } }))).toBe(true);
    expect(cronTask?.matches(ev({ type: 'cron.tick', payload: { task: 'other' } }))).toBe(false);
    expect(cronTask?.matches(ev({ type: 'email.received' }))).toBe(false);
  });

  it('event tasks match by type pattern and filter', () => {
    expect(notify?.matches(ev({ type: 'task.publish.failed' }))).toBe(true);
    expect(notify?.matches(ev({ type: 'budget.exceeded' }))).toBe(true);
    expect(notify?.matches(ev({ type: 'task.publish.succeeded' }))).toBe(false);
    expect(notify?.matches(ev({ type: 'task.a.b.failed' }))).toBe(false);
    const from = (f: string) => ev({ type: 'email.received', payload: { from: f } });
    expect(classify?.matches(from('editor@example.com'))).toBe(true);
    expect(classify?.matches(from('spam@example.com'))).toBe(false);
    expect(classify?.matches(ev({ type: 'email.received' }))).toBe(false);
  });

  it('treats a filter runtime error as no match and warns', () => {
    const t = config([
      { name: 't', trigger: { kind: 'event', type: 'a.b', filter: 'sum(payload)' }, action: shell },
    ]).tasks[0];
    const lines: string[] = [];
    const log = createLogger({ sink: (l) => lines.push(l), level: 'debug' });
    expect(t?.matches(ev({ type: 'a.b', payload: 'oops' }), log)).toBe(false);
    expect(lines[0]).toContain('trigger.filter_error');
  });

  it('never matches events produced by the task itself', () => {
    expect(notify?.matches(ev({ type: 'task.notify.failed', source: taskSource('notify') }))).toBe(
      false,
    );
    expect(notify?.matches(ev({ type: 'task.other.failed', source: taskSource('other') }))).toBe(
      true,
    );
    expect(
      notify?.matches(
        ev({ type: 'manual.run', source: taskSource('notify'), payload: { task: 'notify' } }),
      ),
    ).toBe(false);
  });

  it('matches manual.run for its own name whatever the trigger kind', () => {
    for (const t of [cronTask, manualTask, notify, classify]) {
      expect(
        t?.matches(ev({ type: 'manual.run', source: 'manual', payload: { task: t.name } })),
      ).toBe(true);
      expect(
        t?.matches(ev({ type: 'manual.run', source: 'manual', payload: { task: 'someone_else' } })),
      ).toBe(false);
    }
    expect(manualTask?.matches(ev({ type: 'cron.tick', payload: { task: 'm' } }))).toBe(false);
    expect(manualTask?.matches(ev({ type: 'anything.else' }))).toBe(false);
  });
});

describe('CompiledTask.explain (#92)', () => {
  it('says why an event does not match: own source, type, filter false or filter error', () => {
    expect(
      classify?.explain(ev({ type: 'email.received', payload: { from: 'editor@example.com' } })),
    ).toEqual({ matched: true });
    expect(classify?.explain(ev({ type: 'email.recieved' }))).toEqual({
      matched: false,
      reason: 'type',
      detail: 'wants email.received',
    });
    expect(notify?.explain(ev({ type: 'chat.in' }))).toEqual({
      matched: false,
      reason: 'type',
      detail: 'wants task.*.failed or budget.exceeded',
    });
    expect(
      classify?.explain(ev({ type: 'email.received', payload: { from: 'spam@example.com' } })),
    ).toEqual({
      matched: false,
      reason: 'filter',
      detail: "payload.from == 'editor@example.com'",
    });
    expect(
      notify?.explain(ev({ type: 'task.notify.failed', source: taskSource('notify') })),
    ).toEqual({ matched: false, reason: 'own_source', detail: 'task:notify' });
    expect(cronTask?.explain(ev({ type: 'cron.tick', payload: { task: 'other' } }))).toEqual({
      matched: false,
      reason: 'type',
      detail: 'wants its own cron.tick',
    });
    expect(manualTask?.explain(ev({ type: 'x.y' }))).toEqual({
      matched: false,
      reason: 'type',
      detail: 'wants manual.run for m',
    });
    const t = config([
      { name: 't', trigger: { kind: 'event', type: 'a.b', filter: 'sum(payload)' }, action: shell },
    ]).tasks[0];
    expect(t?.explain(ev({ type: 'a.b', payload: 'oops' }))).toMatchObject({
      matched: false,
      reason: 'filter_error',
      detail: expect.stringMatching(/.+/) as string,
    });
  });
});

describe('labelledEventTypes', () => {
  it('keeps the core types and every type a task names exactly, never a pattern', () => {
    const types = labelledEventTypes(
      config([
        {
          name: 'triage',
          trigger: { kind: 'event', type_any: ['email.received', 'chat.*'] },
          action: {
            kind: 'sequence',
            steps: [shell, { kind: 'wait', for: { type: 'approval.given' }, timeout: '1h' }],
          },
          emit: [{ type: 'mail.triaged' }],
        },
        { name: 'poll', trigger: { kind: 'cron', schedule: '* * * * *' }, action: shell },
      ]),
    );
    expect([...types].sort()).toEqual([
      'approval.given',
      'budget.exceeded',
      'chat.refused',
      'cron.missed',
      'cron.tick',
      'email.received',
      'llm.batch.ended',
      'loop.detected',
      'mail.triaged',
      'manual.run',
      'retention.workspace_kept',
      'task.poll.cancelled',
      'task.poll.failed',
      'task.poll.succeeded',
      'task.triage.cancelled',
      'task.triage.failed',
      'task.triage.succeeded',
    ]);
  });
});
