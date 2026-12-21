import { describe, expect, it } from 'vitest';

import { normaliseAction, normaliseTask, pinnedTask, tasksFileAliases } from './aliases.js';

const shell = { kind: 'shell', cmd: ['true'] };

describe('older field names', () => {
  it('moves type_any to type and reports the use at its path', () => {
    const raw = { name: 'a', trigger: { kind: 'event', type_any: ['a.b'] }, action: shell };
    const r = normaliseTask(raw, ['tasks', 0]);
    expect(r.value).toEqual({
      name: 'a',
      trigger: { kind: 'event', type: ['a.b'] },
      action: shell,
    });
    expect(r.uses).toEqual([
      {
        path: ['tasks', 0, 'trigger', 'type_any'],
        old: 'type_any',
        name: 'type',
        newPath: ['tasks', 0, 'trigger', 'type'],
      },
    ]);
    expect(r.conflicts).toEqual([]);
    // The input is not changed.
    expect(raw.trigger).toEqual({ kind: 'event', type_any: ['a.b'] });
  });

  it('returns a task under the new names as it is', () => {
    const raw = { name: 'a', trigger: { kind: 'event', type: 'a.b' }, action: shell };
    const r = normaliseTask(raw);
    expect(r.value).toBe(raw);
    expect(r.uses).toEqual([]);
    expect(
      normaliseTask(normaliseTask({ ...raw, trigger: { kind: 'event', type_any: ['x'] } }).value)
        .uses,
    ).toEqual([]);
  });

  it('reports both names in one place as a conflict and keeps the new one', () => {
    const r = normaliseTask({ trigger: { kind: 'event', type: 'a.b', type_any: ['c.d'] } });
    expect(r.value).toEqual({ trigger: { kind: 'event', type: 'a.b' } });
    expect(r.conflicts.map((c) => c.path)).toEqual([['trigger', 'type_any']]);
  });

  it('leaves what is not a task or an action alone', () => {
    expect(normaliseTask('x').value).toBe('x');
    expect(normaliseAction(null).value).toBe(null);
    expect(normaliseTask({ trigger: { kind: 'cron', type_any: 1 } }).uses).toEqual([]);
  });

  it('reads a pinned task of an older build: type as a list, older names moved', () => {
    expect(
      pinnedTask({ name: 'a', trigger: { kind: 'event', type: 'a.b' }, action: shell }),
    ).toEqual({ name: 'a', trigger: { kind: 'event', type: ['a.b'] }, action: shell });
    expect(
      pinnedTask({
        name: 'a',
        trigger: { kind: 'event', type_any: ['a.b', 'c.d'] },
        action: shell,
      }),
    ).toEqual({ name: 'a', trigger: { kind: 'event', type: ['a.b', 'c.d'] }, action: shell });
  });

  it('moves shell to cmd in the post gates of an agent action and of an agent step', () => {
    const agent = { kind: 'agent', prompt: 'x', post: [{ cmd: ['a'] }, { shell: ['b'] }] };
    const r = normaliseAction({ kind: 'sequence', steps: [shell, agent] }, ['action']);
    expect(r.value).toEqual({
      kind: 'sequence',
      steps: [shell, { kind: 'agent', prompt: 'x', post: [{ cmd: ['a'] }, { cmd: ['b'] }] }],
    });
    expect(r.uses.map((u) => [u.path.join('.'), u.old, u.name])).toEqual([
      ['action.steps.1.post.1.shell', 'shell', 'cmd'],
    ]);
    expect(normaliseAction(r.value).value).toBe(r.value);
    expect(
      normaliseAction({ kind: 'agent', post: [{ cmd: ['a'], shell: ['b'] }] }).conflicts,
    ).toEqual([
      { path: ['post', 0, 'shell'], old: 'shell', name: 'cmd', newPath: ['post', 0, 'cmd'] },
    ]);
  });

  it('moves input to prompt on an llm action and step, never on another kind', () => {
    const llm = { kind: 'llm', input: 'x' };
    const r = normaliseAction({ kind: 'sequence', steps: [llm, { kind: 'decide', input: 'y' }] });
    expect(r.value).toEqual({
      kind: 'sequence',
      steps: [
        { kind: 'llm', prompt: 'x' },
        { kind: 'decide', input: 'y' },
      ],
    });
    expect(r.uses.map((u) => u.path.join('.'))).toEqual(['steps.0.input']);
    expect(normaliseAction({ kind: 'llm', input: 'x', prompt: 'y' }).value).toEqual({
      kind: 'llm',
      prompt: 'y',
    });
  });

  it('moves result.schema to output_schema on an agent action, keeping result.path', () => {
    const r = normaliseAction({ kind: 'agent', result: { path: 'R.json', schema: 's.json' } }, [
      'action',
    ]);
    expect(r.value).toEqual({ kind: 'agent', result: { path: 'R.json' }, output_schema: 's.json' });
    expect(r.uses.map((u) => [u.path.join('.'), u.old, u.name])).toEqual([
      ['action.result.schema', 'result.schema', 'output_schema'],
    ]);
    expect(normaliseAction(r.value).value).toBe(r.value);
    expect(
      normaliseAction({ kind: 'agent', result: { schema: 'a.json' }, output_schema: {} }).conflicts,
    ).toEqual([
      {
        path: ['result', 'schema'],
        old: 'result.schema',
        name: 'output_schema',
        newPath: ['output_schema'],
      },
    ]);
    expect(normaliseAction({ kind: 'agent', result: 'x' }).uses).toEqual([]);
  });

  it('lists the uses of a tasks file by task', () => {
    const doc = {
      tasks: [
        { name: 'a', trigger: { kind: 'manual' }, action: shell },
        { name: 'b', trigger: { kind: 'event', type_any: ['x.y'] }, action: shell },
      ],
    };
    expect(tasksFileAliases(doc).map((u) => u.path)).toEqual([['tasks', 1, 'trigger', 'type_any']]);
    expect(tasksFileAliases({ tasks: 'x' })).toEqual([]);
  });
});
