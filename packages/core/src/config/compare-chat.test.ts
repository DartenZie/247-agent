import { describe, expect, it } from 'vitest';

import { chatReach, chatSide, compareChatTask, CHAT_PERMISSIONS } from './compare-chat.js';
import { escapeText } from '../text-escape.js';
import { quote, quoteList } from './compare-format.js';
import { TasksFile, type TaskConfig } from './schema.js';

const shell = { kind: 'shell', cmd: ['true'] };

/** A tree with one chat task whose action gets `extra` merged in after validation. */
function side(extra: Record<string, unknown> = {}, more: unknown[] = []): TaskConfig[] {
  const tasks = TasksFile.parse({
    tasks: [
      {
        name: 'assistant',
        trigger: { kind: 'event', type: 'chat.message' },
        retry: { attempts: 2 },
        action: { kind: 'chat', connector: 'chat', tasks: ['deploy_*'] },
      },
      { name: 'deploy_web', trigger: { kind: 'manual' }, action: shell },
      { name: 'deploy_db', trigger: { kind: 'manual' }, action: shell },
      ...more,
    ],
  }).tasks;
  // Fields a later build adds (confirm, …) are not in this schema: set them as the parsed
  // action of that build would hold them.
  Object.assign(tasks[0]?.action ?? {}, extra);
  return tasks;
}

const compare = (a: TaskConfig[], b: TaskConfig[]) =>
  compareChatTask('assistant', chatSide(a), chatSide(b)).map((c) => `${c.level} ${c.message}`);

describe('compareChatTask', () => {
  it('reports a chat field it does not know as changed, not as nothing', () => {
    expect(compare(side({ answer_mode: 'words' }), side({ answer_mode: 'taps' }))).toEqual([
      'changed "answer_mode" changed (not classified), needs reading: "words" → "taps"',
    ]);
    // confirm_timeout is a setting now, with the daemon's default.
    expect(compare(side(), side({ confirm_timeout: '10m' }))).toEqual([
      'changed confirm_timeout: "5m" → "10m"',
    ]);
  });

  it('compares confirm by the tasks run_task starts without a tap', () => {
    expect(compare(side({ confirm: ['deploy_*'] }), side({ confirm: ['deploy_db'] }))).toEqual([
      'widened run_task now starts without a confirmation tap "deploy_web"',
    ]);
    expect(compare(side({ confirm: ['deploy_db'] }), side({ confirm: ['deploy_*'] }))).toEqual([
      'narrowed run_task now asks for a confirmation tap before it starts "deploy_web"',
    ]);
    expect(compare(side({ confirm: ['deploy_*'] }), side())).toEqual([
      'widened run_task now starts without a confirmation tap "deploy_db", "deploy_web"',
    ]);
    // A shape this build cannot judge is still reported.
    expect(compare(side({ confirm: true }), side({ confirm: false }))).toEqual([
      'changed confirm changed (not classified)',
    ]);
  });

  it('extends by one row: every row names the fields it covers', () => {
    expect(CHAT_PERMISSIONS.flatMap((r) => r.fields)).toEqual([
      'tasks',
      'events',
      'inspect',
      'tools',
      'confirm',
    ]);
  });
});

describe('chatReach', () => {
  it('follows events hop by hop, past waits, and stops at chat: false and chat tasks', () => {
    const tasks = side({ events: ['order.placed'] }, [
      {
        name: 'pack',
        trigger: { kind: 'event', type: 'order.placed' },
        action: shell,
        emit: [{ type: 'order.packed' }],
      },
      {
        name: 'ship',
        trigger: { kind: 'event', type: 'order.packed' },
        action: shell,
        chat: false,
      },
      { name: 'bill', trigger: { kind: 'event', type: 'task.pack.succeeded' }, action: shell },
      {
        name: 'hold',
        trigger: { kind: 'manual' },
        action: { kind: 'wait', for: { type: 'task.bill.*' } },
        emit: [{ type: 'held.done' }],
      },
      { name: 'after', trigger: { kind: 'event', type: 'held.done' }, action: shell },
      {
        name: 'deploy_hook',
        trigger: { kind: 'event', type: 'task.deploy_web.failed' },
        action: shell,
      },
    ]);
    const [chat] = tasks;
    if (chat === undefined) {
      throw new Error('no chat task');
    }
    expect(chatReach(chat, chatSide(tasks))).toEqual({
      runs: ['after', 'bill', 'deploy_hook', 'pack'],
      waits: ['hold'],
    });
  });
});

describe('quoting', () => {
  it('keeps every untrusted value on one line inside its quotes', () => {
    expect(quote('a"b\\c\nd‮e\u0085f')).toBe('"a\\"b\\\\c\\nd\\u{202e}e\\u{85}f"');
    expect(escapeText('say "hi"\r\n', false)).toBe('say "hi"\\u{d}\\n');
    // Never cut: a value and a list are printed whole.
    expect(quote('x'.repeat(200))).toHaveLength(202);
    expect(quoteList(Array.from({ length: 23 }, (_, i) => String(i)))).toMatch(/"21", "22"$/);
  });
});
