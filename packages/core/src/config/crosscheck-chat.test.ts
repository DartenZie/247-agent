import { describe, expect, it } from 'vitest';

import { chatEmitVerdict, chatStartVerdict, listsTask } from '../actions/chat-allow.js';
import {
  chatAllowlistWarnings,
  chatConfirmWarnings,
  chatEventTurnWarnings,
  checkChatAllowlists,
} from './crosscheck.js';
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
        message: `"${entry}" in confirm names no task chat may start, through run_task or an event it may publish (not a chat task, no chat: false): it does nothing`,
      })),
    );
  });

  it('counts a task an event chat may publish starts as one confirm names', () => {
    const t = TasksFile.parse({
      tasks: [
        {
          name: 'assistant',
          trigger: { kind: 'event', type: 'chat.message' },
          retry: { attempts: 2 },
          action: {
            kind: 'chat',
            connector: 'tg',
            tasks: ['deploy'],
            events: ['wipe.*'],
            confirm: ['wipe'],
          },
        },
        { name: 'deploy', trigger: { kind: 'manual' }, action: shell },
        { name: 'wipe', trigger: { kind: 'event', type: 'wipe.requested' }, action: shell },
      ],
    }).tasks;
    expect(chatAllowlistWarnings(t, t)).toEqual([]);
  });
});

describe('chatConfirmWarnings (#320)', () => {
  const t = TasksFile.parse({
    tasks: [
      {
        name: 'assistant',
        trigger: { kind: 'event', type: 'chat.message' },
        retry: { attempts: 2 },
        action: {
          kind: 'chat',
          connector: 'tg',
          tasks: ['prepare', 'deploy'],
          events: ['ops.*', 'note.added'],
          confirm: ['deploy', 'wipe', 'closed'],
        },
      },
      // Chat may start it without a tap; its emit starts deploy, which needs one.
      {
        name: 'prepare',
        trigger: { kind: 'manual' },
        action: shell,
        emit: [{ type: 'deploy.requested' }],
      },
      { name: 'deploy', trigger: { kind: 'event', type_any: ['deploy.requested'] }, action: shell },
      // An event chat may publish (ops.*) starts it: emit_event refuses that event.
      { name: 'wipe', trigger: { kind: 'event', type: 'ops.wipe' }, action: shell },
      // chat: false closes every path, so neither warning is about it.
      {
        name: 'closed',
        trigger: { kind: 'event', type: 'ops.close' },
        action: shell,
        chat: false,
      },
      // Started by an event chat may publish, without a tap: its outcome starts wipe.
      { name: 'noter', trigger: { kind: 'event', type: 'note.added' }, action: shell },
      {
        name: 'after_note',
        trigger: { kind: 'event', type: 'task.noter.succeeded' },
        action: shell,
      },
    ],
  }).tasks;

  it('warns where chat reaches a task under confirm without a tap, and where emit_event cannot', () => {
    const out = chatConfirmWarnings(t, t);
    expect(out).toEqual([
      {
        path: 'tasks[0].action.events[0]',
        task: 'assistant',
        message:
          '"ops.*" matches ops.wipe, the trigger of task "wipe" in confirm: emit_event publishes no such event unless the filter leaves "wipe" out; list narrower types',
      },
      {
        path: 'tasks[0].action.confirm[0]',
        task: 'assistant',
        message:
          'task "deploy" in confirm also starts on deploy.requested, which task "prepare" publishes, and chat may start "prepare" without a tap: that path asks nothing. Give "deploy" chat: false to close every path from chat',
      },
    ]);
  });

  it('does not warn when the one step is a task under confirm itself', () => {
    const narrowed = t.map((task) =>
      task.name === 'assistant' && task.action.kind === 'chat'
        ? { ...task, action: { ...task.action, confirm: ['deploy', 'prepare', 'wipe', 'closed'] } }
        : task,
    );
    expect(chatConfirmWarnings(narrowed, narrowed).map((w) => w.path)).toEqual([
      'tasks[0].action.events[0]',
    ]);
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
