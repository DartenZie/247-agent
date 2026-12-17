import { describe, expect, it } from 'vitest';

import { chatEmitVerdict, chatStartVerdict, listsTask } from '../actions/chat-allow.js';
import { chatAllowlistWarnings, chatEventTurnWarnings, checkChatAllowlists } from './crosscheck.js';
import { TasksFile, type TaskConfig } from './schema.js';

const shell = { kind: 'shell', cmd: ['true'] };
const tasks = (chatTasks: string[]): TaskConfig[] =>
  TasksFile.parse({
    tasks: [
      {
        name: 'assistant',
        trigger: { kind: 'event', type: 'chat.message' },
        retry: { attempts: 2 },
        action: { kind: 'chat', connector: 'tg', tasks: chatTasks },
      },
      {
        name: 'helper',
        trigger: { kind: 'event', type: 'chat.message' },
        retry: { attempts: 2 },
        action: { kind: 'chat', connector: 'tg' },
      },
      { name: 'deploy', trigger: { kind: 'manual' }, action: shell },
      { name: 'report_daily', trigger: { kind: 'manual' }, action: shell },
      { name: 'wipe', trigger: { kind: 'manual' }, action: shell, chat: false },
    ],
  }).tasks;

describe('checkChatAllowlists', () => {
  it('refuses an unknown name, a chat task and a vetoed task, and lets patterns be', () => {
    const t = tasks(['deploy', 'ghost', 'assistant', 'helper', 'wipe', 'report_*', 'nothing_*']);
    expect(checkChatAllowlists(t, t)).toEqual([
      { path: 'tasks[0].action.tasks[1]', message: 'unknown task "ghost"' },
      {
        path: 'tasks[0].action.tasks[2]',
        message: '"assistant" is a chat task: chat never starts a chat task, itself included',
      },
      {
        path: 'tasks[0].action.tasks[3]',
        message: '"helper" is a chat task: chat never starts a chat task, itself included',
      },
      {
        path: 'tasks[0].action.tasks[4]',
        message: 'task "wipe" sets chat: false: chat can never start it; remove one or the other',
      },
    ]);
    expect(chatAllowlistWarnings(t, t)).toEqual([
      {
        path: 'tasks[0].action.tasks[6]',
        task: 'assistant',
        message: '"nothing_*" names no task chat could start',
      },
    ]);
  });

  it('judges a file against the tasks of every file', () => {
    const t = tasks(['deploy']);
    expect(checkChatAllowlists(t.slice(0, 1), t)).toEqual([]);
    expect(checkChatAllowlists(t.slice(0, 1), t.slice(0, 1))).toEqual([
      { path: 'tasks[0].action.tasks[0]', message: 'unknown task "deploy"' },
    ]);
  });
});

describe('chatAllowlistWarnings: confirm (#320)', () => {
  it('warns about a confirm entry that names no task chat may start', () => {
    const t = TasksFile.parse({
      tasks: [
        {
          name: 'assistant',
          trigger: { kind: 'event', type: 'chat.message' },
          retry: { attempts: 2 },
          action: {
            kind: 'chat',
            connector: 'tg',
            tasks: ['deploy', 'report_*'],
            confirm: ['deploy', 'report_*', 'wipe', 'unlisted', 'nothing_*', 'helper'],
          },
        },
        {
          name: 'helper',
          trigger: { kind: 'event', type: 'chat.message' },
          retry: { attempts: 2 },
          action: { kind: 'chat', connector: 'tg' },
        },
        { name: 'deploy', trigger: { kind: 'manual' }, action: shell },
        { name: 'report_daily', trigger: { kind: 'manual' }, action: shell },
        { name: 'unlisted', trigger: { kind: 'manual' }, action: shell },
        { name: 'wipe', trigger: { kind: 'manual' }, action: shell, chat: false },
      ],
    }).tasks;
    expect(chatAllowlistWarnings(t, t)).toEqual(
      ['wipe', 'unlisted', 'nothing_*', 'helper'].map((entry, k) => ({
        path: `tasks[0].action.confirm[${String(k + 2)}]`,
        task: 'assistant',
        message: `"${entry}" in confirm names no task chat may start (tasks, not a chat task, no chat: false): it asks nothing`,
      })),
    );
  });
});

describe('chat-allow', () => {
  it('matches task patterns on whole names', () => {
    expect(listsTask(['report_*'], 'report_daily')).toBe(true);
    expect(listsTask(['report_*'], 'xreport_daily')).toBe(false);
    expect(listsTask(['*'], 'anything')).toBe(true);
    expect(listsTask(['deploy'], 'deploy_prod')).toBe(false);
  });

  it('needs every list to name a task: a reload that narrows applies at once', () => {
    const t = tasks([]);
    const ask = (allow: string[][]) =>
      chatStartVerdict({
        task: 'deploy',
        allow,
        lookup: (n) => t.find((x) => x.name === n),
        paused: () => false,
      });
    expect(ask([['deploy'], ['*']])).toEqual({ ok: true });
    expect(ask([['deploy'], []])).toMatchObject({ ok: false, reason: 'not_allowed' });
    expect(ask([])).toMatchObject({ ok: false, reason: 'not_allowed' });
  });

  it('refuses the core and chat namespaces whatever the pattern allows', () => {
    for (const type of [
      'chat.message',
      'chat.reply',
      'manual.run',
      'cron.tick',
      'task.x.failed',
      'loop.detected',
      'budget.exceeded',
      'llm.batch.ended',
      'retention.workspace_kept',
    ]) {
      expect(chatEmitVerdict(type, [['*.*', '*.*.*']])).toMatchObject({
        ok: false,
        reason: 'core',
      });
    }
    expect(chatEmitVerdict('ops.go', [['*.*']])).toEqual({ ok: true });
    expect(chatEmitVerdict('ops.go', [['*.*'], ['ops.stop']])).toMatchObject({
      reason: 'not_allowed',
    });
    expect(chatEmitVerdict('ops.*', [['*.*']])).toMatchObject({ reason: 'invalid' });
  });
});

describe('chatEventTurnWarnings', () => {
  const parse = (assistant: Record<string, unknown>, more: unknown[] = []): TaskConfig[] =>
    TasksFile.parse({
      tasks: [
        {
          name: 'assistant',
          retry: { attempts: 2 },
          trigger: { kind: 'event', type: 'chat.message' },
          ...assistant,
          action: { kind: 'chat', connector: 'tg', ...(assistant.action as object) },
        },
        { name: 'deploy', trigger: { kind: 'manual' }, action: shell },
        ...more,
      ],
    }).tasks;

  it('warns about a filter that throws on the daemon events the trigger names', () => {
    const t = parse({
      trigger: {
        kind: 'event',
        type_any: ['chat.message', 'task.*.failed'],
        filter: "!starts_with(payload.text, '/')",
      },
    });
    expect(chatEventTurnWarnings(t, t)).toEqual([
      expect.objectContaining({
        path: 'tasks[0].trigger.filter',
        message: expect.stringMatching(
          /^the filter fails on a task\.x\.failed event .*type != 'chat\.message' \|\| …$/,
        ) as string,
      }),
    ]);
    const guarded = parse({
      trigger: {
        kind: 'event',
        type_any: ['chat.message', 'task.*.failed'],
        filter: "type != 'chat.message' || !starts_with(payload.text, '/')",
      },
    });
    expect(chatEventTurnWarnings(guarded, guarded)).toEqual([]);
  });

  it('warns when the trigger takes none of the outcomes of the tasks chat may start', () => {
    const t = parse({ action: { tasks: ['deploy'] } });
    expect(chatEventTurnWarnings(t, t)).toEqual([
      expect.objectContaining({
        path: 'tasks[0].trigger',
        message: expect.stringMatching(/^the trigger takes none of the outcomes/) as string,
      }),
    ]);
    const told = parse({
      action: { tasks: ['deploy'] },
      trigger: { kind: 'event', type_any: ['chat.message', 'task.deploy.failed'] },
    });
    expect(chatEventTurnWarnings(told, told)).toEqual([]);
  });

  it('warns when chat may publish what a run without the veto waits for', () => {
    const waiter = (chat?: boolean): unknown => ({
      name: 'release',
      trigger: { kind: 'manual' },
      ...(chat === undefined ? {} : { chat }),
      action: {
        kind: 'sequence',
        steps: [{ kind: 'wait', for: { type: 'deploy.approved' }, timeout: '1h' }],
      },
    });
    const t = parse({ action: { events: ['deploy.*', 'ops.go'] } }, [waiter()]);
    expect(chatEventTurnWarnings(t, t)).toEqual([
      {
        path: 'tasks[0].action.events[0]',
        task: 'assistant',
        message:
          '"deploy.*" matches deploy.approved, which task "release" waits for: chat could end that wait itself, such as an approval; give "release" chat: false, or list narrower types',
      },
    ]);
    const vetoed = parse({ action: { events: ['deploy.*'] } }, [waiter(false)]);
    expect(chatEventTurnWarnings(vetoed, vetoed)).toEqual([]);
  });
});
