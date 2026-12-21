/**
 * The `chat` action's read tools, notes and history search on a real daemon (#317): a
 * temporary SQLite file, the daemon's own chat runner and registry, the fake provider
 * scripted per request, the fake chat connector, driven through the API. What is asserted
 * is what an operator sees: the chat, the state API, the runs, and what the model was sent.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import type { ChatExtension } from './actions/chat-extension.js';
import { CHAT_EXTENSIONS } from './actions/chat-registry.js';
import { createChatRunner } from './actions/chat.js';
import { defineChatTool } from './actions/chat-tools.js';
import { ApiClient } from './api/client.js';
import { defaultRunners } from './core.js';
import { startDaemon, type Daemon } from './daemon.js';
import { converseParams } from './llm/anthropic.js';
import { fakeConverseResponse, fakeProviderFactory, type FakeProvider } from './llm/testing.js';
import type { ConverseRequest, ConverseResponse, ToolCall } from './llm/types.js';
import { createLogger } from './log.js';
import { notesNamespace } from './store/chat-notes.js';
import type { JsonValue, RunRecord } from './store/types.js';

const FIXTURES = new URL('../test/fixtures/', import.meta.url).pathname;
const TERMINAL = ['succeeded', 'failed', 'cancelled'];

const agentYaml = `
db: state.db
socket: core.sock
tasks: tasks.yaml
shutdown: { grace: 0s }
secrets: { backend: file, path: keys.yaml }
providers:
  anthropic: { type: anthropic, api_key: "\${secrets.anthropic_api_key}" }
defaults:
  retry: { attempts: 1 }
  llm: { provider: anthropic }
  chat: { debounce: 20ms }
connectors:
  - name: chat
    exec: [node, ${FIXTURES}fake-chat.ts]
    emits: [chat.reply, chat.sent]
    ops: [send, ask, typing]
    config: { emit_sent: true, delay_ms: 10, chat_id: "42", allowed_chat_ids: ["43"], auto_reply: false }
`;

const tasksYaml = (action: string): string => `
tasks:
  - name: assistant
    trigger: { kind: event, type: chat.message }
    retry: { attempts: 2, base: 0s }
    action: { kind: chat, connector: chat${action === '' ? '' : `, ${action}`} }
  - name: site_build
    display_name: Website build
    description: Builds the web site and uploads it.
    trigger: { kind: manual }
    action: { kind: shell, cmd: [sh, -c, "echo built; echo 'no space left' >&2; exit 1"] }
  - name: secret_sync
    trigger: { kind: manual }
    action: { kind: shell, cmd: [echo, synced] }
events:
  - { type: site.changed, display_name: Website change }
`;

/** The model's script: the tool calls each person's message asks for, then the result echoed. */
type Plan = Record<string, ToolCall[]>;

function lastSaid(req: ConverseRequest): string {
  const texts = req.messages.flatMap((m) =>
    m.role === 'user'
      ? m.content.flatMap((p) => {
          if (p.type !== 'text') {
            return [];
          }
          const o = JSON.parse(p.text) as { from?: string; text?: string };
          return o.from === 'person' && typeof o.text === 'string' ? [o.text] : [];
        })
      : [],
  );
  return texts.at(-1) ?? '';
}

/** The tool results after the last response: the model is past its calls. */
function results(req: ConverseRequest): string[] {
  const i = req.messages.findLastIndex((m) => m.role === 'assistant');
  return req.messages
    .slice(i + 1)
    .flatMap((m) =>
      m.role === 'user'
        ? m.content.flatMap((p) => (p.type === 'tool_result' ? [p.content] : []))
        : [],
    );
}

const script =
  (plan: Plan) =>
  (req: ConverseRequest): ConverseResponse => {
    const done = results(req);
    if (done.length > 0) {
      return fakeConverseResponse({ text: done.join('\n') });
    }
    const calls = plan[lastSaid(req)];
    return calls === undefined
      ? fakeConverseResponse({ text: 'ok' })
      : fakeConverseResponse({ toolCalls: calls });
  };

const call = (name: string, input: Record<string, JsonValue> = {}, id = name): ToolCall => ({
  id: `toolu_${id}`,
  name,
  input,
});

class Rig {
  dir = mkdtempSync(join(tmpdir(), 'oa-chat-read-'));
  daemon: Daemon | undefined;
  api!: ApiClient;
  model: FakeProvider;
  lines: string[] = [];
  private next = 100;

  constructor(
    plan: Plan,
    action = '',
    private readonly extensions?: ChatExtension[],
    custom?: (req: ConverseRequest) => ConverseResponse,
  ) {
    writeFileSync(join(this.dir, 'agent.yaml'), agentYaml);
    writeFileSync(join(this.dir, 'tasks.yaml'), tasksYaml(action));
    writeFileSync(join(this.dir, 'keys.yaml'), 'anthropic_api_key: "sk-ant-test-0123456789"\n', {
      mode: 0o600,
    });
    this.model = fakeProviderFactory(undefined, undefined, undefined, custom ?? script(plan));
  }

  async boot(): Promise<void> {
    this.daemon = await startDaemon({
      configFile: join(this.dir, 'agent.yaml'),
      llmFactories: { anthropic: this.model.factory },
      ...(this.extensions === undefined
        ? {}
        : {
            runners: {
              ...defaultRunners,
              chat: createChatRunner({ extensions: [...CHAT_EXTENSIONS, ...this.extensions] }),
            },
          }),
      log: createLogger({ level: 'debug', sink: (l) => this.lines.push(l) }),
    });
    this.api = new ApiClient({ socketPath: this.daemon.config.socket });
    await until(
      () => this.daemon?.core.supervisor?.status().every((s) => s.state === 'up') ?? false,
    );
  }

  async dispose(): Promise<void> {
    if (process.env.CHAT_DEBUG !== undefined) {
      console.log(this.lines.join('\n'));
    }
    await this.daemon?.stop();
    rmSync(this.dir, { recursive: true, force: true });
  }

  /** A person writes in the chat, and the turn it starts finishes. */
  async say(text: string, chat = '42'): Promise<RunRecord> {
    this.next += 1;
    const res = await this.api.emit({
      type: 'chat.message',
      source: 'chat',
      dedup_key: `chat:message:${chat}:${String(this.next)}`,
      payload: {
        text,
        message_id: this.next,
        chat_id: chat,
        from: { id: 7, name: 'Miro', username: 'miro' },
        date: new Date().toISOString(),
      },
    });
    if (res.status !== 'inserted') {
      throw new Error('duplicate message');
    }
    let run: RunRecord | undefined;
    await until(async () => {
      [run] = (await this.api.listRuns({ task: 'assistant', limit: 100 })).filter(
        (r) => r.event_id === res.event.id && TERMINAL.includes(r.status),
      );
      return run !== undefined;
    });
    await this.daemon?.core.executor.idle();
    if (run === undefined) {
      throw new Error('no run');
    }
    return run;
  }

  /** Runs a task by hand and waits for it to end. */
  async runTask(task: string): Promise<RunRecord> {
    const { run } = await this.api.run(task);
    let done: RunRecord | undefined;
    await until(async () => {
      done = await this.api.getRun(run.id);
      return TERMINAL.includes(done.status);
    });
    return done ?? run;
  }

  /** The last reply posted to the chat. */
  async lastPosted(): Promise<string> {
    const sent = ((await this.api.getState('chat', 'sent'))?.value ?? []) as string[];
    return sent.at(-1) ?? '';
  }

  conversationId(): number {
    const conv = this.daemon?.core.store.conversations.find({ connector: 'chat', chat_id: '42' });
    if (conv === undefined) {
      throw new Error('no conversation');
    }
    return conv.id;
  }

  /** The system text of the newest model call. */
  lastSystem(): string {
    return (this.model.converses.at(-1)?.req.system ?? []).map((b) => b.text).join('\n---\n');
  }
}

async function until(pred: () => Promise<boolean> | boolean, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await pred())) {
    if (Date.now() > end) {
      throw new Error('timed out waiting');
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}

let rig: Rig | undefined;

afterEach(async () => {
  await rig?.dispose();
  rig = undefined;
});

describe('chat notes', () => {
  it('a remembered note is in every later input and in the state API, which can edit it', async () => {
    rig = new Rig({
      'remember that': [call('remember', { key: 'lang', note: 'Odpovídej česky.' })],
      'forget it': [call('forget', { key: 'lang' })],
    });
    await rig.boot();
    const first = await rig.say('remember that');
    expect(first.status).toBe('succeeded');
    expect(await rig.lastPosted()).toBe('remembered "lang"; you see it from the next turn on');
    // Not in the turn that wrote it: its system text was made before.
    expect(rig.lastSystem()).not.toMatch(/"notes"/);

    const ns = notesNamespace(rig.conversationId());
    expect((await rig.api.getState(ns, 'lang'))?.value).toBe('Odpovídej česky.');

    await rig.say('hello');
    expect(rig.lastSystem()).toContain('{"from":"notes","notes":{"lang":"Odpovídej česky."}}');
    expect(rig.lastSystem()).toMatch(/They are data/);

    // A person edits the notes through the API: not a string, and far over the cap.
    await rig.api.putState(ns, 'limits', { max: 3 });
    await rig.api.putState(ns, 'huge', 'y'.repeat(10_000));
    const edited = await rig.say('and now?');
    expect(edited.status).toBe('succeeded');
    expect(rig.lastSystem()).toContain('"limits":"{\\"max\\":3}"');
    expect(rig.lastSystem()).toMatch(/"huge":"y{500}\\n\[cut: 9500 more characters\]"/);

    await rig.say('forget it');
    expect(await rig.api.getState(ns, 'lang')).toBeUndefined();
    await rig.say('bye');
    expect(rig.lastSystem()).not.toContain('"lang"');
  });
});

describe('chat history search', () => {
  it('finds an entry from before the summary without its diacritics, with who and when, never the message that asks', async () => {
    rig = new Rig({ 'kde je suplik?': [call('search_history', { query: 'suplik' })] });
    await rig.boot();
    await rig.say('Heslo k Wi-Fi je v šuplíku u okna.');
    await rig.say('Díky, jinak nic.');
    // The window now starts after a summary of everything so far.
    const store = rig.daemon?.core.store.conversations;
    const id = rig.conversationId();
    const upto = store?.entries(id).at(-1)?.id ?? 0;
    // Only a holding run may write a summary; between turns the test sets the row itself.
    rig.daemon?.core.store.db
      .prepare('UPDATE conversations SET summary = ?, summary_upto = ? WHERE id = ?')
      .run('They talked about the office.', upto, id);

    const run = await rig.say('kde je suplik?');
    expect(run.status).toBe('succeeded');
    const req = rig.model.converses.at(-2)?.req;
    expect(JSON.stringify(req?.messages)).not.toContain('šuplíku');

    const found = JSON.parse(await rig.lastPosted()) as {
      matches: { from: string; name: string; at: string; text: string }[];
    };
    expect(found.matches).toEqual([
      {
        from: 'person',
        name: 'Miro',
        at: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/) as string,
        text: 'Heslo k Wi-Fi je v šuplíku u okna.',
      },
    ]);
  });
});

describe('chat read tools', () => {
  it('shows tasks and runs that inspect matches, and a hidden run as one that does not exist', async () => {
    const plan: Plan = {
      'what tasks?': [call('list_tasks')],
      'which runs?': [call('list_runs')],
      'a missing one?': [call('get_run', { id: 'run_nope' })],
      'hidden task?': [call('list_runs', { task: 'secret_sync' })],
      'no such task?': [call('list_runs', { task: 'site_nothing' })],
    };
    rig = new Rig(plan, 'inspect: [assistant, "site_*"]');
    await rig.boot();
    const failed = await rig.runTask('site_build');
    const hidden = await rig.runTask('secret_sync');
    expect([failed.status, hidden.status]).toEqual(['failed', 'succeeded']);
    // The model would read the ids from list_runs; the script is told them.
    plan['the hidden one?'] = [call('get_run', { id: hidden.id })];
    plan['why did it fail?'] = [call('get_run', { id: failed.id })];

    await rig.say('what tasks?');
    expect(JSON.parse(await rig.lastPosted())).toEqual({
      tasks: [
        { name: 'assistant', trigger: 'event', events: ['chat.message'], paused: false },
        {
          name: 'site_build',
          display_name: 'Website build',
          description: 'Builds the web site and uploads it.',
          trigger: 'manual',
          paused: false,
        },
      ],
    });

    await rig.say('which runs?');
    const listed = (JSON.parse(await rig.lastPosted()) as { runs: { id: string; task: string }[] })
      .runs;
    expect(listed.map((r) => r.task)).not.toContain('secret_sync');
    expect(listed.map((r) => r.id)).toContain(failed.id);

    await rig.say('the hidden one?');
    expect(await rig.lastPosted()).toBe(`unknown run "${hidden.id}": list_runs lists the runs`);
    await rig.say('a missing one?');
    expect(await rig.lastPosted()).toBe('unknown run "run_nope": list_runs lists the runs');
    await rig.say('hidden task?');
    expect(await rig.lastPosted()).toBe('unknown task "secret_sync": list_tasks lists the tasks');
    await rig.say('no such task?');
    expect(await rig.lastPosted()).toBe('unknown task "site_nothing": list_tasks lists the tasks');

    const run = await rig.say('why did it fail?');
    expect(run.status).toBe('succeeded');
    const detail = JSON.parse(await rig.lastPosted()) as Record<string, unknown>;
    expect(detail).toMatchObject({
      id: failed.id,
      task: 'site_build',
      status: 'failed',
      error: expect.stringMatching(/exit code 1/) as string,
      started_by: { event: 'manual.run', source: 'manual' },
      attempts: [{ attempt: 1, status: 'failed' }],
      output: { attempt: 1, stdout: 'built\n', stderr: 'no space left\n' },
    });

    // No tool result the model was sent names the hidden task, but the answer to the call
    // that asked for it by name.
    const sent = rig.model.converses
      .flatMap((c) => c.req.messages)
      .flatMap((m) =>
        m.role === 'user'
          ? m.content.flatMap((p) => (p.type === 'tool_result' ? [p.content] : []))
          : [],
      );
    expect([...new Set(sent.filter((r) => r.includes('secret_sync')))]).toEqual([
      'unknown task "secret_sync": list_tasks lists the tasks',
    ]);
  });
});

describe('chat read tools across conversations', () => {
  it("get_run shows another chat's turn without its reply, what started it or its result", async () => {
    const plan: Plan = {};
    rig = new Rig(plan);
    await rig.boot();
    const other = await rig.say('my test results are private', '43');
    const own = await rig.say('hello');
    expect([other.status, own.status]).toEqual(['succeeded', 'succeeded']);
    plan['the other chat?'] = [call('get_run', { id: other.id })];
    plan['my own turn?'] = [call('get_run', { id: own.id })];
    plan['what is going on?'] = [call('list_runs', { status: 'active' })];

    await rig.say('the other chat?');
    const shown = await rig.lastPosted();
    const view = JSON.parse(shown) as Record<string, unknown>;
    expect(view).toMatchObject({ id: other.id, task: 'assistant', status: 'succeeded' });
    expect(view).not.toHaveProperty('result');
    expect(view).not.toHaveProperty('started_by');
    expect(view).not.toHaveProperty('output');
    expect(view.left_out).toMatch(/another conversation/);
    expect(shown).not.toMatch(/private|"43"/);

    await rig.say('my own turn?');
    const mine = JSON.parse(await rig.lastPosted()) as Record<string, unknown>;
    expect(mine).toMatchObject({ id: own.id, started_by: { event: 'chat.message' } });
    expect(mine.result).toMatch(/"reply":"ok"/);

    const asking = await rig.say('what is going on?');
    const active = JSON.parse(await rig.lastPosted()) as { runs: Record<string, unknown>[] };
    expect(active.runs).toEqual([
      expect.objectContaining({ id: asking.id, status: 'running', this_turn: true }),
    ]);
  });
});

describe('the frozen tools of a turn', () => {
  it('runs only a call the frame offered that the live set still has', async () => {
    let offered = ['wait_go'];
    const waitTool = defineChatTool({
      name: 'wait_go',
      description: 'Waits for go.',
      input: z.strictObject({}),
      execute: (_input, ctx) =>
        ctx.resumed !== undefined
          ? Promise.resolve({ resumed: true })
          : ctx.park({ type: 'test.go', timeoutMs: 60_000, on_timeout: 'fail' }, {}),
    });
    let ran = 0;
    const lateTool = defineChatTool({
      name: 'late',
      description: 'Was not there when the turn began.',
      input: z.strictObject({}),
      execute: () => {
        ran += 1;
        return Promise.resolve('ran');
      },
    });
    const gated: ChatExtension = {
      name: 'gated',
      tools: () => [waitTool, lateTool].filter((t) => offered.includes(t.name)),
    };
    // Park first; once resumed, call `late`, which the frame never offered.
    const parkThenLate = (req: ConverseRequest): ConverseResponse => {
      const done = results(req);
      if (done.length === 0) {
        return fakeConverseResponse({ toolCalls: [call('wait_go')] });
      }
      return done[0]?.includes('resumed') === true
        ? fakeConverseResponse({ toolCalls: [call('late')] })
        : fakeConverseResponse({ text: done.join('\n') });
    };
    rig = new Rig({}, '', [gated], parkThenLate);
    await rig.boot();
    await rig.api.emit({
      type: 'chat.message',
      source: 'chat',
      payload: {
        text: 'go',
        message_id: 1,
        chat_id: '42',
        from: { id: 7, name: 'Miro', username: 'miro' },
        date: new Date().toISOString(),
      },
    });
    const api = rig.api;
    await until(async () =>
      (await api.listRuns({ task: 'assistant' })).some((r) => r.status === 'waiting'),
    );
    offered = ['wait_go', 'late'];
    await api.emit({ type: 'test.go', source: 'api', payload: {} });
    await until(async () =>
      (await api.listRuns({ task: 'assistant' })).some((r) => TERMINAL.includes(r.status)),
    );
    const [run] = await api.listRuns({ task: 'assistant' });
    expect(ran).toBe(0);
    expect(run?.result).toMatchObject({
      tool_calls: [
        { name: 'wait_go', outcome: 'ok' },
        { name: 'late', outcome: 'unknown' },
      ],
    });
    const shown = rig.model.converses.map((c) => c.req.tools.map((t) => t.name));
    expect(shown).toHaveLength(3);
    for (const names of shown) {
      expect(names).toContain('wait_go');
      expect(names).not.toContain('late');
    }
  });
});

describe('the tools list', () => {
  it('offers only the listed tools, and none at all with a valid request over earlier tool calls', async () => {
    rig = new Rig({ 'what tasks?': [call('list_tasks')] }, 'tools: [list_tasks, get_run]');
    await rig.boot();
    await rig.say('what tasks?');
    expect(rig.model.converses[0]?.req.tools.map((t) => t.name)).toEqual(['list_tasks', 'get_run']);

    writeFileSync(join(rig.dir, 'tasks.yaml'), tasksYaml('tools: []'));
    expect((await rig.api.reload()).ok).toBe(true);
    const run = await rig.say('what tasks?');
    expect(run.status).toBe('succeeded');
    const req = rig.model.converses.at(-1)?.req;
    expect(req?.tools).toEqual([]);
    expect(req?.messages.some((m) => m.role === 'assistant' && m.toolCalls.length > 0)).toBe(true);
    // What the Anthropic adapter would send: no tool blocks without tool definitions.
    if (req === undefined) {
      throw new Error('no request');
    }
    const params = converseParams(req);
    expect(params.tools).toBeUndefined();
    expect(JSON.stringify(params.messages)).not.toMatch(/"type":"tool_(use|result)"/);
    expect(JSON.stringify(params.messages)).toContain('[tool call list_tasks: {}]');
    expect(JSON.stringify(params.messages)).toContain('[tool result: \\"{\\\\\\"tasks');
  });

  it('refuses a reload that names an unknown tool', async () => {
    rig = new Rig({});
    await rig.boot();
    writeFileSync(join(rig.dir, 'tasks.yaml'), tasksYaml('tools: [list_task]'));
    const report = await rig.api.reload();
    expect(report.ok).toBe(false);
    expect(JSON.stringify(report)).toContain('unknown tool \\"list_task\\"');
  });
});

describe('display names', () => {
  it('reach the model with the rule to write them, not the ids', async () => {
    rig = new Rig({});
    await rig.boot();
    await rig.say('hello');
    const system = (rig.model.converses[0]?.req.system ?? []).map((b) => b.text);
    expect(system[0]).toMatch(/Write a task's or an event type's display name/);
    const names = system.find((t) => t.startsWith('Display names')) ?? '';
    expect(names).toContain('{"task":"site_build","display_name":"Website build"}');
    expect(names).toContain('{"event":"site.changed","display_name":"Website change"}');
    expect(names).not.toContain('secret_sync');
  });
});
