import { describe, expect, it } from 'vitest';

import { issuesFromZod } from './load.js';
import { EmitRule, Retry, Task, TasksFile } from './schema.js';

const base = {
  name: 'a',
  trigger: { kind: 'manual' },
  action: { kind: 'shell', cmd: ['echo', '${event.payload}'] },
};

function issues(task: unknown): string[] {
  const r = Task.safeParse(task);
  return r.success ? [] : issuesFromZod(r.error).map((i) => `${i.path}: ${i.message}`);
}

describe('Task schema: budget and llm actions', () => {
  it('validates budget and the llm action through the task', () => {
    expect(
      issues({
        ...base,
        action: {
          kind: 'llm',
          input: 'Classify: ${event.payload.body}',
          output_schema: { type: 'object' },
        },
        budget: { max_usd: 0.5 },
      }),
    ).toEqual([]);
    expect(issues({ ...base, budget: { max_usd: 0 } })).toEqual([
      'budget.max_usd: Too small: expected number to be >0',
    ]);
    expect(issues({ ...base, action: { kind: 'llm', input: 'x', batch: true } })).toEqual([]);
    expect(issues({ ...base, action: { kind: 'llm', input: 'x', batch: 'yes' } })).toEqual([
      'action.batch: Invalid input: expected boolean, received string',
    ]);
    expect(issues({ ...base, action: { kind: 'llm', input: '${secrets.x}' } })).toEqual([]);
    const agent = {
      kind: 'agent',
      connector: 'claude',
      workspace: { kind: 'temp' },
      tools: ['read', 'edit'],
      prompt: 'do ${event.payload.thing}',
    };
    expect(issues({ ...base, action: agent })).toEqual([]);
    expect(issues({ ...base, action: { ...agent, runtime: 'claude-agent-sdk' } })).toEqual([
      'action: Unrecognized key: "runtime"',
    ]);
    expect(issues({ ...base, action: { ...agent, tools: ['Bash'] } })).toEqual([
      expect.stringMatching(/^action\.tools\[0\]: Invalid option/),
    ]);
    expect(issues({ ...base, action: { ...agent, mcp_servers: ['email'] } })).toEqual([]);
    expect(issues({ ...base, action: { ...agent, mcp_servers: ['email', 'email'] } })).toEqual([
      'action.mcp_servers[1]: connector "email" is listed twice',
    ]);
    expect(
      issues({ ...base, action: { ...agent, post: [{ shell: ['true'], when: 'result.[' }] } }),
    ).toEqual([expect.stringMatching(/^action\.post\[0\]\.when: invalid JMESPath/)]);
  });
});

describe('Task schema: emit, retry, state_updates and templates', () => {
  it('accepts the documented routing shapes', () => {
    expect(
      issues({
        ...base,
        action: { kind: 'shell', cmd: ['x'], env: { P: '${secrets.ftp_pass}' } },
        retry: { attempts: 3 },
        emit: [
          {
            type: 'email.received',
            each: '${result.emails}',
            dedup_key: 'email:${item.id}',
            payload: '${item}',
          },
          { type: 'x.y', when: "result.kind != 'ignore'", payload: { k: '${result.kind}' } },
        ],
        state_updates: { 'email.last_uid': '${result.last_uid}', 'email.meta-1': { a: 1 } },
      }),
    ).toEqual([]);
    expect(Retry.parse({})).toEqual({
      attempts: 1,
      backoff: 'exponential',
      base: '30s',
      max: '1h',
    });
    expect(Task.parse({ ...base, retry: { attempts: 2, base: '1m' } }).retry).toMatchObject({
      attempts: 2,
      base: '1m',
      max: '1h',
    });
  });

  it('rejects bad emit rules', () => {
    const badType = EmitRule.safeParse({ type: 'task.*.x' });
    expect(!badType.success && issuesFromZod(badType.error)[0]?.path).toBe('type');
    expect(issues({ ...base, emit: [{ type: 'x.y', when: 'result[' }] })).toEqual([
      expect.stringMatching(/^emit\[0\]\.when: invalid JMESPath/),
    ]);
    expect(issues({ ...base, emit: [{ type: 'x.y', each: 'items: ${result.items}' }] })).toEqual([
      expect.stringMatching(/^emit\[0\]\.each: each must be a single/),
    ]);
    expect(
      issues({ ...base, emit: [{ type: 'x.y', payload: { p: '${secrets.ftp_pass}' } }] }),
    ).toEqual([expect.stringMatching(/^emit\[0\]: secrets cannot be used here/)]);
    expect(issues({ ...base, emit: [{ type: 'x.y', payload: '${ event[ }' }] })).toEqual([
      expect.stringMatching(/^emit\[0\]: invalid JMESPath/),
    ]);
  });

  it('rejects bad state_updates keys and secrets in values', () => {
    expect(issues({ ...base, state_updates: { last_uid: 1 } })).toEqual([
      expect.stringMatching(/^state_updates\.last_uid: state keys are/),
    ]);
    expect(issues({ ...base, state_updates: { 'a.b': '${secrets.x}' } })).toEqual([
      expect.stringMatching(/^state_updates: secrets cannot be used here/),
    ]);
  });

  it("refuses state_updates into a chat's notes, which would put an event's text in front of the model", () => {
    expect(
      issues({ ...base, state_updates: { 'chat_notes_7.menu': '${event.payload.text}' } }),
    ).toEqual([
      expect.stringMatching(
        /^state_updates\.chat_notes_7\.menu: "chat_notes_\*" holds a chat's notes/,
      ),
    ]);
    expect(issues({ ...base, state_updates: { 'chat_notesx.a': 1 } })).toEqual([]);
  });

  it('checks templates inside the action and refuses whole-object secrets', () => {
    expect(issues({ ...base, action: { kind: 'shell', cmd: ['${ event[ }'] } })).toEqual([
      expect.stringMatching(/^action: invalid JMESPath/),
    ]);
    expect(issues({ ...base, action: { kind: 'shell', cmd: ['x'], stdin: '${secrets}' } })).toEqual(
      [expect.stringMatching(/^action: reference secrets by name/)],
    );
    expect(issues({ ...base, retry: { attempts: 0 } })).toEqual([
      expect.stringMatching(/^retry\.attempts/),
    ]);
  });

  it('validates connector, wait and sequence actions through the task', () => {
    expect(
      issues({
        ...base,
        action: {
          kind: 'sequence',
          steps: [
            {
              kind: 'connector',
              connector: 'chat',
              op: 'ask',
              args: { text: '${event.payload.summary}' },
            },
            {
              kind: 'wait',
              for: { type: 'chat.reply', filter: "payload.cid == '${event.correlation_id}'" },
              timeout: '24h',
            },
            { kind: 'shell', when: 'steps[1].payload.approved == `true`', cmd: ['git', 'push'] },
          ],
        },
      }),
    ).toEqual([]);
    expect(issues({ ...base, action: { kind: 'wait', for: { type: 'chat reply' } } })).toEqual([
      expect.stringMatching(/^action\.for\.type/),
    ]);
  });
});

describe('chat tasks', () => {
  const parse = (over: Record<string, unknown> = {}, action: Record<string, unknown> = {}) =>
    TasksFile.safeParse({
      tasks: [
        {
          name: 'assistant',
          trigger: { kind: 'event', type: 'chat.message' },
          action: { kind: 'chat', connector: 'tg', ...action },
          ...over,
        },
      ],
    });
  const messages = (r: ReturnType<typeof parse>): string[] =>
    r.success ? [] : r.error.issues.map((i) => i.message);

  it('accepts a chat task and leaves its fields to defaults.chat', () => {
    const r = parse();
    expect(r.success).toBe(true);
    expect(r.data?.tasks[0]?.action).toEqual({ kind: 'chat', connector: 'tg' });
  });

  it('refuses concurrency above 1, a single retry attempt and a trigger other than an event', () => {
    expect(messages(parse({ concurrency: 2 }))).toEqual([
      'a chat task runs one turn at a time: concurrency must be 1',
    ]);
    expect(messages(parse({ retry: { attempts: 1 } }))).toEqual([
      expect.stringMatching(/retry.attempts of at least 2/),
    ]);
    expect(messages(parse({ trigger: { kind: 'manual' } }))).toEqual([
      expect.stringMatching(/use trigger kind event/),
    ]);
  });

  it('refuses a trigger that matches chat.sent or chat.reply, and takes other events for event turns', () => {
    expect(messages(parse({ trigger: { kind: 'event', type: 'chat.*' } }))).toEqual([
      expect.stringMatching(/"chat\.\*" matches chat\.sent/),
    ]);
    expect(
      messages(parse({ trigger: { kind: 'event', type_any: ['chat.message', 'chat.sent'] } })),
    ).toEqual([expect.stringMatching(/"chat\.sent" matches chat\.sent/)]);
    expect(messages(parse({ trigger: { kind: 'event', type: 'chat.reply' } }))).toEqual([
      expect.stringMatching(/"chat\.reply" matches chat\.reply: an answer to a task's question/),
    ]);
    expect(messages(parse({ trigger: { kind: 'event', type: '*.reply' } }))).toEqual([
      expect.stringMatching(/matches chat\.reply/),
    ]);
    // Any other event opens an event turn.
    expect(
      messages(
        parse({
          trigger: {
            kind: 'event',
            type_any: ['chat.message', 'deploy.failed', 'task.*.failed', 'chat.refused'],
          },
        }),
      ),
    ).toEqual([]);
    expect(messages(parse({ trigger: { kind: 'event', type: '*.message' } }))).toEqual([]);
    expect(messages(parse({ trigger: { kind: 'event', type_any: ['chat.message'] } }))).toEqual([]);
  });

  it('takes tasks and events lists, refusing core types and bad patterns', () => {
    expect(
      messages(
        parse(
          {},
          { tasks: ['deploy', 'report_*', '*'], events: ['ops.go', 'replay.*', '*.*'], wait: '0s' },
        ),
      ),
    ).toEqual([]);
    expect(messages(parse({}, { tasks: ['Deploy'] }))).toEqual([
      expect.stringMatching(/task name patterns are a-z/),
    ]);
    expect(
      messages(parse({}, { events: ['chat.message', 'task.*.succeeded', 'manual.run', 'cron.*'] })),
    ).toEqual([
      expect.stringMatching(/chat never publishes chat\.\* events/),
      expect.stringMatching(/chat never publishes task\.\* events/),
      expect.stringMatching(/chat never publishes manual\.\* events/),
      expect.stringMatching(/chat never publishes cron\.\* events/),
    ]);
    expect(messages(parse({}, { events: ['ops go'] }))).toEqual([
      expect.stringMatching(/invalid segment/),
    ]);
    expect(messages(parse({}, { wait: '3m' }))).toEqual([expect.stringMatching(/at most 2m/)]);
  });

  it('refuses templates, system with system_file, and unknown fields', () => {
    expect(messages(parse({}, { system: 'Hi ${event.payload.text}' }))).toEqual([
      expect.stringMatching(/static: nothing in it is rendered/),
    ]);
    expect(messages(parse({}, { system: 'a', system_file: 'b.md' }))).toEqual([
      'use either "system" or "system_file", not both',
    ]);
    expect(messages(parse({}, { prompt: 'x' }))).toEqual([expect.stringMatching(/prompt/)]);
  });

  it('takes a tools list of registered tools, and refuses an unknown or repeated name', () => {
    expect(messages(parse({}, { tools: ['list_tasks', 'search_history'] }))).toEqual([]);
    expect(messages(parse({}, { tools: [] }))).toEqual([]);
    expect(messages(parse({}, { tools: ['list_task'] }))).toEqual([
      expect.stringMatching(/^unknown tool "list_task": the tools are .*list_tasks/),
    ]);
    expect(messages(parse({}, { tools: ['get_run', 'get_run'] }))).toEqual([
      '"get_run" is listed twice',
    ]);
  });

  it('takes inspect patterns of task names', () => {
    expect(messages(parse({}, { inspect: ['backup', 'site_*', '*'] }))).toEqual([]);
    expect(messages(parse({}, { inspect: ['Backup'] }))).toEqual([
      expect.stringMatching(/task name patterns/),
    ]);
    expect(messages(parse({}, { inspect: ['task.*'] }))).toEqual([
      expect.stringMatching(/task name patterns/),
    ]);
  });

  it('is not a sequence step', () => {
    const r = TasksFile.safeParse({
      tasks: [
        {
          name: 's',
          trigger: { kind: 'manual' },
          action: { kind: 'sequence', steps: [{ id: 'c', kind: 'chat', connector: 'tg' }] },
        },
      ],
    });
    expect(r.success).toBe(false);
  });
});

describe('Task schema: description', () => {
  it('takes a short description, trimmed', () => {
    const r = Task.safeParse({ ...base, description: '  Backs up the database.  ' });
    expect(r.data?.description).toBe('Backs up the database.');
    expect(issues({ ...base, description: '' })).toEqual([expect.stringMatching(/^description:/)]);
    expect(issues({ ...base, description: 'x'.repeat(501) })).toEqual([
      expect.stringMatching(/^description:/),
    ]);
  });
});
