import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { checkConfigFile } from './check.js';
import { formatLoadResult } from './format.js';
import { loadConnectors, loadTasks, loadTasksFile, parseTasks } from './load.js';

const EXAMPLE = new URL('../../../../docs/examples/website-updates.yaml', import.meta.url).pathname;

describe('loadTasksFile', () => {
  it('loads the reference workflow', () => {
    const r = loadTasksFile(EXAMPLE);
    expect(formatLoadResult(r)).toEqual([`ok ${EXAMPLE} (9 tasks)`]);
    if (r.ok) {
      expect(r.config.tasks.map((t) => t.trigger.kind)).toEqual([
        'cron',
        'event',
        'event',
        'event',
        'event',
        'event',
        'event',
        'event',
        'event',
      ]);
    }
  });

  it('reports a missing file as one issue', () => {
    const r = loadTasksFile('/nonexistent/tasks.yaml');
    expect(r.ok).toBe(false);
    expect(formatLoadResult(r)).toEqual([expect.stringMatching(/cannot read file/)]);
  });
});

describe('special files', () => {
  it('refuses a FIFO as a tasks file, a manifest or agent.yaml, and never opens it to read', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oa-load-fifo-'));
    try {
      mkdirSync(join(dir, 'tasks.d'));
      mkdirSync(join(dir, 'connectors.d'));
      execFileSync('mkfifo', [join(dir, 'tasks.d', 'pipe.yaml')]);
      execFileSync('mkfifo', [join(dir, 'connectors.d', 'pipe.yaml')]);
      execFileSync('mkfifo', [join(dir, 'agent.yaml')]);
      const notRegular = /not a regular file/;
      // Reading a FIFO without a writer would block: each call returning is the test.
      const tasks = loadTasks([join(dir, 'tasks.d')]);
      expect(formatLoadResult(tasks.files[0] ?? loadTasksFile(''))).toEqual([
        expect.stringMatching(notRegular),
      ]);
      const manifests = loadConnectors([join(dir, 'connectors.d')]);
      expect(JSON.stringify(manifests.files)).toMatch(notRegular);
      expect(JSON.stringify(checkConfigFile(join(dir, 'agent.yaml')))).toMatch(notRegular);
      writeFileSync(join(dir, 'tasks.yaml'), 'tasks: []\n');
      expect(formatLoadResult(loadTasksFile(join(dir, 'tasks.yaml')))).not.toEqual([
        expect.stringMatching(notRegular),
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 5000);
});

describe('parseTasks', () => {
  it('reports YAML syntax errors as one issue', () => {
    const r = parseTasks('tasks: [', 'x.yaml');
    expect(formatLoadResult(r)).toEqual([expect.stringMatching(/^x\.yaml: YAML syntax error/)]);
  });

  it('formats schema issues with indexed paths', () => {
    const r = parseTasks(
      'tasks:\n  - name: a\n    trigger: { kind: event, type: [ok, "bad*"] , filter: "x ==" }\n    action: { kind: shell, cmd: ["true"] }\n',
      'x.yaml',
    );
    expect(formatLoadResult(r)).toEqual([
      expect.stringMatching(/^x\.yaml:3: tasks\[0\]\.trigger\.type\[1\]: task "a": /),
      expect.stringMatching(/^x\.yaml:3: tasks\[0\]\.trigger\.filter: task "a": invalid JMESPath/),
    ]);
  });

  it('reports an issue in a value under an older name at that name', () => {
    const r = parseTasks(
      'tasks:\n  - name: a\n    trigger:\n      kind: event\n      type_any: [ok, "bad*"]\n    action: { kind: shell, cmd: ["true"] }\n',
      'x.yaml',
    );
    expect(formatLoadResult(r)).toEqual([
      expect.stringMatching(/^x\.yaml:5: tasks\[0\]\.trigger\.type_any\[1\]: task "a": /),
    ]);
  });

  it('warns about each older name, at its line, naming the new one', () => {
    const r = parseTasks(
      'tasks:\n  - name: a\n    trigger:\n      kind: event\n      type_any: [ok]\n    action: { kind: shell, cmd: ["true"] }\n  - name: b\n    trigger: { kind: event, type: [ok] }\n    action: { kind: shell, cmd: ["true"] }\n',
      'x.yaml',
    );
    expect(r.ok && r.aliases).toEqual([
      {
        path: 'tasks[0].trigger.type_any',
        message: '"type_any" is an older name of "type" and is still read; write "type" instead',
        task: 'a',
        line: 5,
      },
    ]);
    expect(r.ok && r.config.tasks[0]?.trigger).toEqual(r.ok && r.config.tasks[1]?.trigger);
  });
});

describe('issue locations', () => {
  const TEXT = [
    'tasks:', // 1
    '  - name: good', // 2
    '    trigger: { kind: manual }', // 3
    '    action: { kind: shell, cmd: ["true"] }', // 4
    '  - name: needs_secret', // 5
    '    trigger:', // 6
    '      kind: event', // 7
    '      type: x.y', // 8
    '      filter: "#TOKEN"', // 9
    '    action:', // 10
    '      kind: shell', // 11
    '      cmd: ["true"]', // 12
    '  - name: no_action', // 13
    '    trigger: { kind: manual }', // 14
    '',
  ].join('\n');

  it('names the task and the line of the offending key of each schema issue', () => {
    const r = parseTasks(TEXT, 'x.yaml');
    expect(r.ok).toBe(false);
    expect(!r.ok && r.issues).toEqual([
      {
        path: 'tasks[1].trigger.filter',
        task: 'needs_secret',
        line: 9,
        message: expect.stringMatching(/^invalid JMESPath/) as string,
      },
      {
        path: 'tasks[2].action',
        task: 'no_action',
        line: 13,
        message: expect.any(String) as string,
      },
    ]);
    expect(formatLoadResult(r)[0]).toMatch(
      /^x\.yaml:9: tasks\[1\]\.trigger\.filter: task "needs_secret": invalid JMESPath/,
    );
  });

  it('gives a line but no task when the entry has no usable name', () => {
    const r = parseTasks(
      'tasks:\n  - name: 5\n    trigger: { kind: manual }\n    action: { kind: shell, cmd: ["true"] }\n',
      'x.yaml',
    );
    expect(!r.ok && r.issues).toEqual([
      { path: 'tasks[0].name', line: 2, message: expect.any(String) as string },
    ]);
    expect(formatLoadResult(r)[0]).toMatch(/^x\.yaml:2: tasks\[0\]\.name: /);
  });
});
