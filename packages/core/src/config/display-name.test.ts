import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { issuesFromZod, loadTasks } from './load.js';
import { TasksFile } from './schema.js';

const task = (name: string, display?: string): Record<string, unknown> => ({
  name,
  ...(display === undefined ? {} : { display_name: display }),
  trigger: { kind: 'manual' },
  action: { kind: 'shell', cmd: ['true'] },
});

function issues(file: unknown): string[] {
  const r = TasksFile.safeParse(file);
  return r.success ? [] : issuesFromZod(r.error).map((i) => `${i.path}: ${i.message}`);
}

describe('display names in a tasks file', () => {
  it('takes one for a task and for an event type, trimmed', () => {
    const r = TasksFile.parse({
      tasks: [task('backup_home', '  Home backup ')],
      events: [{ type: 'site.changed', display_name: 'Změna webu' }],
    });
    expect(r.tasks[0]?.display_name).toBe('Home backup');
    expect(r.events).toEqual([{ type: 'site.changed', display_name: 'Změna webu' }]);
  });

  it('refuses an empty, long, multi-line or invisible one', () => {
    for (const bad of ['', ' ', 'x'.repeat(81), 'a\nb', 'a\u202eb', 'a\u200bb']) {
      expect(issues({ tasks: [task('a', bad)] }), JSON.stringify(bad)).toEqual([
        expect.stringMatching(/^tasks\[0\]\.display_name:/),
      ]);
    }
  });

  it('refuses one that already means another task, whatever its case and order', () => {
    expect(issues({ tasks: [task('a', 'Backup'), task('b', 'backup')] })).toEqual([
      expect.stringMatching(/^tasks\[1\]\.display_name: .*already means task "a"/),
    ]);
    expect(issues({ tasks: [task('backup'), task('b', 'Backup')] })).toEqual([
      expect.stringMatching(/^tasks\[1\]\.display_name: .*already means task "backup"/),
    ]);
    expect(issues({ tasks: [task('b', 'Backup'), task('backup')] })).toEqual([
      expect.stringMatching(/^tasks\[1\]\.name: "backup" is the display name of task "b"/),
    ]);
    expect(issues({ tasks: [task('backup', 'Backup')] })).toEqual([]);
  });

  it('refuses a pattern as an event type, and a type named twice', () => {
    const named = (type: string): unknown => ({ type, display_name: 'X' });
    expect(issues({ tasks: [task('a')], events: [named('site.*')] })).toEqual([
      expect.stringMatching(/^events\[0\]\.type:/),
    ]);
    expect(issues({ tasks: [task('a')], events: [named('a.b'), named('a.b')] })).toEqual([
      'events[1].type: event type "a.b" is named twice',
    ]);
  });
});

describe('display names across tasks files', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'oa-names-'));
    mkdirSync(join(dir, 'tasks.d'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const put = (file: string, doc: unknown): void => {
    writeFileSync(join(dir, 'tasks.d', file), JSON.stringify(doc, null, 2));
  };

  it('merges the event names, and reports a clash at its line in the second file', () => {
    const site = { type: 'site.changed', display_name: 'Site change' };
    put('1.yaml', { tasks: [task('a', 'Backup')], events: [site] });
    put('2.yaml', { tasks: [task('b')], events: [{ type: 'b.c', display_name: 'B' }] });
    const ok = loadTasks([join(dir, 'tasks.d')]);
    expect(ok.config?.events?.map((e) => e.type)).toEqual(['site.changed', 'b.c']);

    put('2.yaml', { tasks: [task('b', 'BACKUP')], events: [site] });
    const bad = loadTasks([join(dir, 'tasks.d')]);
    expect(bad.ok).toBe(false);
    expect(bad.files[1]).toMatchObject({
      ok: false,
      issues: [
        { path: 'tasks[0].display_name', task: 'b', line: 5 },
        {
          path: 'events[0].type',
          message: expect.stringMatching(/named twice.*1\.yaml/) as string,
        },
      ],
    });
  });
});
