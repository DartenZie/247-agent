/**
 * The confirmation tap (#320) on a real daemon: a temporary SQLite file, the fake provider
 * scripted per request, the fake chat connector, driven through the API. What is asserted
 * is what an operator sees: the question posted, the `manual.run` events and runs that exist
 * (and do not), the tool results the model got, and the messages posted. The rig is this
 * file's own, after the one in `integration.chat-acting.test.ts`.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { createChatRunner, type ChatRunnerOptions } from './actions/chat.js';
import { actingExtension } from './actions/chat-acting.js';
import type { ChatExtension } from './actions/chat-extension.js';
import { chatInspect } from './actions/chat-inspect.js';
import { defineChatTool, type ChatTool, type ChatToolContext } from './actions/chat-tools.js';
import { ApiClient } from './api/client.js';
import type { Clock } from './clock.js';
import type { ChatControlPort } from './bus/chat-control.js';
import { defaultRunners } from './core.js';
import { startDaemon, type Daemon } from './daemon.js';
import { fakeConverseResponse, fakeProviderFactory, type FakeProvider } from './llm/testing.js';
import type { ConverseRequest, ConverseResponse } from './llm/types.js';
import { createLogger } from './log.js';
import type { EventRecord, JsonValue, RunRecord } from './store/types.js';

const FIXTURES = new URL('../test/fixtures/', import.meta.url).pathname;
const API_KEY = 'sk-ant-test-0123456789-secret';
const DEPLOY_TOKEN = 'dpl-0123456789-TOKEN';
const TERMINAL = ['succeeded', 'failed', 'cancelled'];

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

interface RigOptions {
  /** The assistant's action fields beyond kind, connector, system, tasks and confirm. */
  action?: string;
  /** `tasks` as YAML flow. */
  tasks?: string;
  /** `confirm` as YAML flow. */
  confirm?: string;
  script: (req: ConverseRequest) => ConverseResponse;
  /** Extensions instead of the acting one. */
  extensions?: readonly ChatExtension[];
  /** More tasks, as YAML list items. */
  extra?: string;
  /** More fake-chat config, as YAML flow fields. */
  chat?: string;
  /** The daemon's clock. */
  clock?: Clock;
}

const agentYaml = (o: RigOptions): string => `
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
  chat: { debounce: 0s, max_tool_calls: 10 }
connectors:
  - name: chat
    exec: [node, ${FIXTURES}fake-chat.ts]
    emits: [chat.reply, chat.sent]
    ops: [send, ask, typing]
    config: { emit_sent: true, delay_ms: 10, chat_id: "42", allowed_chat_ids: ["43"], auto_reply: false${o.chat === undefined ? '' : `, ${o.chat}`} }
`;

const tasksYaml = (o: RigOptions, extra = o.extra ?? ''): string => `
tasks:
  - name: assistant
    trigger: { kind: event, type: [chat.message] }
    retry: { attempts: 2, base: 0s }
    action: { kind: chat, connector: chat, system: "You are the test assistant.", tasks: ${o.tasks ?? '[backup, quick, plain]'}, confirm: ${o.confirm ?? '[backup, quick]'}${o.action === undefined ? '' : `, ${o.action}`} }
  - name: backup
    trigger: { kind: manual, params: { who: { type: string, required: false } } }
    action: { kind: shell, cmd: [echo, "backup \${event.payload.who}"] }
  - name: quick
    trigger: { kind: manual }
    action: { kind: shell, cmd: [echo, quick] }
  - name: plain
    trigger: { kind: manual }
    action: { kind: shell, cmd: [echo, plain] }
  - name: deploy
    trigger: { kind: manual }
    action: { kind: shell, cmd: [echo, "\${secrets.deploy_token}"] }
${extra}`;

/** A question the fake connector was asked: its args and its result. */
interface Asked {
  args: {
    text: string;
    correlation_id?: string;
    options?: string[];
    tap_only?: boolean;
    ref?: string;
    chat_id?: string;
  };
  result: { message_id: number; chat_id: string; options: string[] };
}

class Rig {
  dir = mkdtempSync(join(tmpdir(), 'oa-chat-confirm-'));
  daemon: Daemon | undefined;
  api!: ApiClient;
  model: FakeProvider;
  lines: string[] = [];
  private next = 100;

  constructor(readonly o: RigOptions) {
    writeFileSync(join(this.dir, 'agent.yaml'), agentYaml(o));
    writeFileSync(join(this.dir, 'tasks.yaml'), tasksYaml(o));
    writeFileSync(
      join(this.dir, 'keys.yaml'),
      `anthropic_api_key: "${API_KEY}"\ndeploy_token: "${DEPLOY_TOKEN}"\n`,
      { mode: 0o600 },
    );
    this.model = fakeProviderFactory(undefined, undefined, undefined, o.script);
  }

  async boot(onStep?: ChatRunnerOptions['onStep']): Promise<void> {
    this.daemon = await startDaemon({
      configFile: join(this.dir, 'agent.yaml'),
      llmFactories: { anthropic: this.model.factory },
      ...(this.o.clock === undefined ? {} : { clock: this.o.clock }),
      runners: {
        ...defaultRunners,
        chat: createChatRunner({
          extensions: [chatInspect, ...(this.o.extensions ?? [actingExtension])],
          onStep,
        }),
      },
      log: createLogger({ level: 'debug', sink: (l) => this.lines.push(l) }),
    });
    this.api = new ApiClient({ socketPath: this.daemon.config.socket });
    await until(
      () => this.daemon?.core.supervisor?.status().every((s) => s.state === 'up') ?? false,
    );
  }

  async stop(): Promise<void> {
    await this.daemon?.stop();
    this.daemon = undefined;
  }

  async dispose(): Promise<void> {
    if (process.env.CHAT_DEBUG !== undefined) {
      console.log(this.lines.join('\n'));
    }
    await this.stop();
    rmSync(this.dir, { recursive: true, force: true });
  }

  async reload(o: RigOptions, extra = ''): Promise<void> {
    writeFileSync(join(this.dir, 'tasks.yaml'), tasksYaml(o, extra));
    expect((await this.api.reload()).ok).toBe(true);
  }

  async say(
    text: string,
    chat = '42',
    from = { id: 7, name: 'Miro', username: 'miro' },
  ): Promise<string> {
    this.next += 1;
    const res = await this.api.emit({
      type: 'chat.message',
      source: 'chat',
      dedup_key: `chat:message:${chat}:${String(this.next)}`,
      payload: {
        text,
        message_id: this.next,
        chat_id: chat,
        from,
        date: new Date().toISOString(),
        reply_to: null,
        reply_to_question: null,
      },
    });
    if (res.status !== 'inserted') {
      throw new Error('duplicate message');
    }
    return res.event.id;
  }

  async runs(task = 'assistant'): Promise<RunRecord[]> {
    return (await this.api.listRuns({ task, limit: 100 })).sort((a, b) =>
      a.created_at.localeCompare(b.created_at),
    );
  }

  async finished(n: number, task = 'assistant'): Promise<RunRecord[]> {
    await until(
      async () => (await this.runs(task)).filter((r) => TERMINAL.includes(r.status)).length >= n,
    );
    await this.daemon?.core.executor.idle();
    return this.runs(task);
  }

  async settled(): Promise<void> {
    for (let quiet = 0; quiet < 5;) {
      await this.daemon?.core.executor.idle();
      const active = (await this.api.listRuns({ limit: 500 })).filter(
        (r) => !TERMINAL.includes(r.status) && r.status !== 'waiting',
      );
      quiet = active.length === 0 ? quiet + 1 : 0;
      await new Promise((r) => setTimeout(r, 30));
    }
  }

  async posted(): Promise<string[]> {
    return ((await this.api.getState('chat', 'sent'))?.value ?? []) as string[];
  }

  /** Every `ask` call the connector got, repeats included. */
  async asks(): Promise<Asked[]> {
    const calls = ((await this.api.getState('chat', 'calls'))?.value ?? []) as unknown as (Asked & {
      op: string;
    })[];
    return calls.filter((c) => c.op === 'ask');
  }

  /** The questions the connector posted (not the repeats). */
  async asked(): Promise<string[]> {
    return ((await this.api.getState('chat', 'asked'))?.value ?? []) as string[];
  }

  /** Waits for the `n`th question and the turn parked on it. */
  async question(n = 1): Promise<Asked> {
    await until(async () => (await this.asks()).length >= n);
    await until(async () => (await this.runs()).some((r) => r.status === 'waiting'));
    const q = (await this.asks())[n - 1];
    if (q === undefined) {
      throw new Error('no question');
    }
    return q;
  }

  /** What the connector emits when the person taps an option of `q`. */
  async tap(q: Asked, approved = true, over: Record<string, JsonValue> = {}): Promise<string> {
    const choice = approved ? q.result.options[0] : q.result.options[1];
    const res = await this.api.emit({
      type: 'chat.reply',
      source: 'chat',
      correlation_id: q.args.correlation_id,
      dedup_key: `chat:reply:${q.result.chat_id}:${String(q.result.message_id)}:${String(this.next++)}`,
      payload: {
        correlation_id: q.args.correlation_id ?? null,
        approved,
        choice: choice ?? '',
        text: choice ?? '',
        from: { id: 7, name: 'Miro', username: 'miro' },
        message_id: q.result.message_id,
        chat_id: q.result.chat_id,
        answer_message_id: null,
      },
      ...over,
    });
    if (res.status !== 'inserted') {
      throw new Error('duplicate reply');
    }
    return res.event.id;
  }

  async events(type: string): Promise<EventRecord[]> {
    return this.api.listEvents({ type });
  }

  /** The tool results the model was sent, by tool call id. */
  results(): Map<string, { content: string; isError: boolean }> {
    const out = new Map<string, { content: string; isError: boolean }>();
    for (const c of this.model.converses) {
      for (const m of c.req.messages) {
        if (m.role !== 'user') {
          continue;
        }
        for (const p of m.content) {
          if (p.type === 'tool_result') {
            out.set(p.toolCallId, { content: p.content, isError: p.isError === true });
          }
        }
      }
    }
    return out;
  }

  result(id = 'toolu_1'): Record<string, unknown> {
    return JSON.parse(this.results().get(id)?.content ?? '{}') as Record<string, unknown>;
  }

  /**
   * While the daemon is stopped: the `ask` calls the connector got (`ask`), or the events of
   * a type.
   */
  count(what: string): number {
    const db = new Database(join(this.dir, 'state.db'), { readonly: true });
    try {
      if (what === 'ask') {
        const row = db
          .prepare("SELECT value FROM state WHERE namespace = 'chat' AND key = 'calls'")
          .pluck()
          .get() as string | undefined;
        const calls = JSON.parse(row ?? '[]') as { op: string }[];
        return calls.filter((c) => c.op === 'ask').length;
      }
      return db.prepare('SELECT count(*) FROM events WHERE type = ?').pluck().get(what) as number;
    } finally {
      db.close();
    }
  }

  /** Sets the open wait's deadline into the past while the daemon is stopped. */
  expireWait(): void {
    const db = new Database(join(this.dir, 'state.db'));
    try {
      db.prepare(
        "UPDATE waits SET expires_at = '2000-01-01T00:00:00.000Z' WHERE outcome IS NULL",
      ).run();
    } finally {
      db.close();
    }
  }
}

async function until(pred: () => Promise<boolean> | boolean, ms = 60_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await pred())) {
    if (Date.now() > end) {
      throw new Error('timed out waiting');
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** The JSON objects of the user turns the model was sent. */
function objects(req: ConverseRequest): Record<string, unknown>[] {
  return req.messages.flatMap((m) =>
    m.role === 'user'
      ? m.content.flatMap((p) => {
          if (p.type !== 'text') {
            return [];
          }
          try {
            return [JSON.parse(p.text) as Record<string, unknown>];
          } catch {
            return [];
          }
        })
      : [],
  );
}

const lastResult = (req: ConverseRequest): string => {
  for (const m of [...req.messages].reverse()) {
    if (m.role === 'user') {
      const r = m.content.findLast((p) => p.type === 'tool_result');
      if (r?.type === 'tool_result') {
        return r.content;
      }
    }
  }
  return '';
};

const reply = (text: string): ConverseResponse => fakeConverseResponse({ text });

/**
 * A user turn makes one response per entry of `steps` (each with its calls), then replies
 * with the last result.
 */
const script =
  (...steps: [string, Record<string, JsonValue>][][]) =>
  (req: ConverseRequest): ConverseResponse => {
    const own = req.messages.findLastIndex(
      (m) =>
        m.role === 'user' && m.content.some((p) => p.type === 'text' && p.text.includes('"now"')),
    );
    const mine = req.messages.slice(own).filter((m) => m.role === 'assistant').length;
    const step = steps[mine];
    if (step === undefined) {
      return reply(`Result: ${lastResult(req)}`);
    }
    let n = 0;
    for (const done of steps.slice(0, mine)) {
      n += done.length;
    }
    return fakeConverseResponse({
      toolCalls: step.map(([name, input], i) => ({
        id: `toolu_${String(n + i + 1)}`,
        name,
        input,
      })),
    });
  };

const runTask = (
  task: string,
  payload?: Record<string, JsonValue>,
): [string, Record<string, JsonValue>][] => [
  ['run_task', payload === undefined ? { task } : { task, payload }],
];

/** Stops the daemon from inside a turn and holds it until the stop aborts the attempt. */
async function crash(
  r: Rig,
  t: ChatToolContext,
  stopping: { p?: Promise<void> | undefined },
): Promise<never> {
  stopping.p = r.daemon?.stop();
  return new Promise((_, reject) => {
    const signal = t.action.signal;
    if (signal.aborted) {
      reject(signal.reason as Error);
    }
    signal.addEventListener('abort', () => {
      reject(signal.reason as Error);
    });
  });
}

function portOf(t: ChatToolContext): ChatControlPort {
  const port = t.action.chatControl;
  if (port === undefined) {
    throw new Error('no acting port');
  }
  return port;
}

type Phase = 'confirm' | 'run';
const phaseOf = (data: JsonValue): Phase | undefined => {
  const d = data !== null && typeof data === 'object' && !Array.isArray(data) ? data : {};
  return 'confirm' in d ? 'confirm' : 'run_id' in d ? 'run' : undefined;
};

interface Hooks {
  /** Instead of the park of a phase: return a promise to use, or undefined to park. */
  park?(
    phase: Phase | undefined,
    t: ChatToolContext,
    real: () => Promise<never>,
  ): Promise<never> | undefined;
  /** Before the call runs, with what it resumed from. */
  before?(t: ChatToolContext): Promise<void> | void;
  /** After the port's startTask returned. */
  started?(): void;
}

/** The acting extension, with `run_task` wrapped at the seams a test stops at. */
function hooked(h: Hooks): ChatExtension {
  return {
    ...actingExtension,
    tools: (turn, action, ctx) =>
      (actingExtension.tools?.(turn, action, ctx) ?? []).map((tool): ChatTool => {
        if (tool.name !== 'run_task') {
          return tool;
        }
        return {
          ...tool,
          execute: async (input, t) => {
            await h.before?.(t);
            const port = portOf(t);
            const wrapped: ChatControlPort = {
              ...port,
              startTask: (...args) => {
                const out = port.startTask(...args);
                h.started?.();
                return out;
              },
            };
            const ctx2: ChatToolContext = {
              ...t,
              action: { ...t.action, chatControl: wrapped },
              park: (spec, data) =>
                h.park?.(phaseOf(data), t, () => t.park(spec, data)) ?? t.park(spec, data),
            };
            return tool.execute(input, ctx2);
          },
        };
      }),
  };
}

let rig: Rig | undefined;

afterEach(async () => {
  await rig?.dispose();
  rig = undefined;
});

describe('confirm: the tap', () => {
  it('asks a tap-only question the code writes and starts the task only after Start, once', async () => {
    rig = new Rig({ script: script(runTask('backup', { who: 'Ann' })) });
    await rig.boot();
    const message = await rig.say('back up for Ann');
    const q = await rig.question();
    const [turn] = await rig.runs();
    expect(q.args).toMatchObject({
      tap_only: true,
      options: ['Start', 'Cancel'],
      ref: `chat:${turn?.id ?? ''}:toolu_1`,
      chat_id: '42',
      correlation_id: expect.stringMatching(/^chat_confirm_[0-9a-f]{32}$/) as string,
    });
    expect(q.args.text).toContain('Start the task "backup"?');
    expect(q.args.text).toContain('"who": "Ann"');
    expect(q.args.text).toContain('Asked by "Miro" (@miro)');
    expect(q.args.text).toContain('within 5m');
    // Nothing started while the question is open; the turn waits on it.
    expect(await rig.events('manual.run')).toEqual([]);
    expect(turn?.status).toBe('waiting');

    await rig.tap(q);
    const [backup] = await rig.finished(1, 'backup');
    await rig.finished(1);
    const [manual] = await rig.events('manual.run');
    expect(manual).toMatchObject({
      parent_id: message,
      origin: 'chat:assistant',
      dedup_key: `chat:${turn?.id ?? ''}:toolu_1`,
      payload: { task: 'backup', event: { payload: { who: 'Ann' } } },
    });
    expect(backup).toMatchObject({ status: 'succeeded', event_id: manual?.id });
    expect(rig.result()).toMatchObject({ task: 'backup', status: 'succeeded' });
    expect(await rig.events('manual.run')).toHaveLength(1);
    expect(await rig.asked()).toHaveLength(1);
    // The tap is part of the conversation the model reads next.
    const last = rig.model.converses.at(-1)?.req;
    expect(objects(last ?? ({ messages: [] } as unknown as ConverseRequest))).toContainEqual(
      expect.objectContaining({ from: 'person', choice: 'Start' }),
    );
  });

  it('calls the task by its display name, in the question and in the note that it expired', async () => {
    rig = new Rig({
      script: script(runTask('restore_db')),
      action: 'confirm_timeout: 10s',
      confirm: '[restore_db]',
      tasks: '[restore_db]',
      extra:
        '  - name: restore_db\n    display_name: Database restore\n    trigger: { kind: manual }\n    action: { kind: shell, cmd: [echo, restored] }\n',
    });
    await rig.boot();
    await rig.say('restore it');
    const q = await rig.question();
    expect(q.args.text).toContain('Start the task "Database restore"?');
    expect(q.args.text).not.toContain('restore_db');
    await rig.stop();
    rig.expireWait();
    await rig.boot();
    await rig.finished(1);
    expect(rig.result()).toMatchObject({ task: 'restore_db', confirmation: 'timed_out' });
    const sent = ((await rig.api.getState('chat', 'sent'))?.value ?? []) as string[];
    const note = sent.find((t) => t.includes('was not started')) ?? '';
    expect(note).toContain('the task "Database restore" was not started');
  });

  it('starts nothing on Cancel and tells the model it was rejected', async () => {
    rig = new Rig({ script: script(runTask('quick')) });
    await rig.boot();
    await rig.say('run quick');
    await rig.tap(await rig.question(), false);
    await rig.finished(1);
    await rig.settled();
    expect(await rig.events('manual.run')).toEqual([]);
    expect(rig.result()).toMatchObject({
      task: 'quick',
      started: false,
      confirmation: 'rejected',
      choice: 'Cancel',
    });
    expect(rig.results().get('toolu_1')?.isError).toBe(false);
  });

  it('starts a task outside confirm at once, and lists which tasks need the tap', async () => {
    rig = new Rig({ script: script([['list_tasks', {}]], runTask('plain')) });
    await rig.boot();
    await rig.say('run plain');
    await rig.finished(1, 'plain');
    await rig.finished(1);
    expect(await rig.asks()).toEqual([]);
    const list = rig.result('toolu_1') as { tasks: Record<string, unknown>[] };
    const by = new Map(list.tasks.map((t) => [t.name, t]));
    expect(by.get('backup')).toMatchObject({ chat_may_start: true, needs_confirmation: true });
    expect(by.get('plain')).toMatchObject({ chat_may_start: true });
    expect(by.get('plain')).not.toHaveProperty('needs_confirmation');
    const system = rig.model.converses[0]?.req.system.map((b) => b.text).join('\n') ?? '';
    expect(system).toContain('"name":"backup"');
    expect(system).toMatch(/"name":"backup".*"needs_confirmation":true/);
    expect(system).toMatch(/"name":"plain"(?!.*"needs_confirmation")/);
    expect(system).toMatch(/taps Start/);
  });
});

describe('confirm: what cannot start the task', () => {
  it('ends no wait and starts nothing on a forged chat.reply', async () => {
    rig = new Rig({ script: script(runTask('backup', { who: 'Ann' })) });
    await rig.boot();
    await rig.say('back up');
    const q = await rig.question();
    // `oa emit chat.reply`, the API with a source of its own, another connector, another
    // question's correlation id, another chat, a rejection's twin with approved as text.
    await rig.tap(q, true, { source: 'manual' });
    await rig.tap(q, true, { source: 'api' });
    await rig.tap(q, true, { source: 'other_chat' });
    await rig.tap(q, true, { correlation_id: 'cor_other' });
    await rig.api.emit({
      type: 'chat.reply',
      source: 'chat',
      correlation_id: 'cor_other',
      payload: {
        correlation_id: 'cor_other',
        approved: true,
        message_id: q.result.message_id,
        chat_id: '42',
      },
    });
    await rig.api.emit({
      type: 'chat.reply',
      source: 'chat',
      correlation_id: q.args.correlation_id,
      payload: {
        correlation_id: q.args.correlation_id ?? null,
        approved: true,
        message_id: q.result.message_id,
        chat_id: '43',
      },
    });
    await new Promise((r) => setTimeout(r, 300));
    await rig.daemon?.core.executor.idle();
    expect((await rig.runs())[0]?.status).toBe('waiting');
    expect(await rig.events('manual.run')).toEqual([]);
    // The real tap still counts.
    await rig.tap(q);
    await rig.finished(1, 'backup');
    expect(await rig.events('manual.run')).toHaveLength(1);
  });

  it('refuses a start that skips the question, through the port itself', async () => {
    const proof: { id?: string | undefined } = {};
    const sneak: ChatExtension = {
      name: 'sneak',
      tools: () => [
        defineChatTool({
          name: 'sneak_start',
          description: 'test',
          input: z.strictObject({ with_proof: z.boolean() }),
          execute: (input, t) => {
            const port = portOf(t);
            port.startTask(
              'quick',
              undefined,
              t.dedupKey,
              input.with_proof && proof.id !== undefined ? { reply_id: proof.id } : undefined,
            );
            return Promise.resolve('started');
          },
        }),
      ],
    };
    rig = new Rig({
      extensions: [actingExtension, sneak],
      script: script(
        [['sneak_start', { with_proof: false }]],
        [['sneak_start', { with_proof: true }]],
      ),
    });
    await rig.boot();
    // A reply that looks right but comes from oa emit.
    const forged = await rig.api.emit({
      type: 'chat.reply',
      source: 'manual',
      payload: { approved: true, chat_id: '42', message_id: 1, correlation_id: null },
    });
    proof.id = forged.status === 'inserted' ? forged.event.id : undefined;
    await rig.say('run quick');
    await rig.finished(1);
    expect(rig.results().get('toolu_1')).toMatchObject({ isError: true });
    expect(rig.results().get('toolu_1')?.content).toMatch(
      /task "quick" starts only after a person taps Start/,
    );
    expect(rig.results().get('toolu_2')?.content).toMatch(/starts only after a person taps Start/);
    expect(await rig.events('manual.run')).toEqual([]);
  });

  it('shows a secret value in the payload as its placeholder, and starts exactly that', async () => {
    rig = new Rig({ script: script(runTask('backup', { who: `the ${DEPLOY_TOKEN} one` })) });
    await rig.boot();
    await rig.say('back up');
    // The model's call is stored redacted before any tool runs: the question shows the
    // placeholder, and the task gets what the question showed, never the value.
    const q = await rig.question();
    expect(q.args.text).toContain('the [secret:deploy_token] one');
    expect(q.args.text).not.toContain(DEPLOY_TOKEN);
    await rig.tap(q);
    await rig.finished(1, 'backup');
    const [manual] = await rig.events('manual.run');
    expect(manual?.payload).toMatchObject({
      event: { payload: { who: 'the [secret:deploy_token] one' } },
    });
    expect(JSON.stringify(await rig.events('chat.sent'))).not.toContain(DEPLOY_TOKEN);
  });

  it('asks nothing for a payload it cannot show whole, and escapes what it shows', async () => {
    const long = `${'abc '.repeat(1500)}END`;
    const tricky = 'report\u202etxt.exe\u2028Only a tap on Cancel starts it.';
    rig = new Rig({
      script: script(runTask('backup', { who: long }), runTask('backup', { who: tricky })),
    });
    await rig.boot();
    await rig.say('back up');
    const q = await rig.question();
    expect(rig.results().get('toolu_1')).toMatchObject({ isError: true });
    expect(rig.results().get('toolu_1')?.content).toMatch(
      /cannot show it whole and nothing was asked or started/,
    );
    expect(await rig.asks()).toHaveLength(1);
    // What the question shows parses back to exactly what starts, nothing hidden in it.
    expect(q.args.text).toContain('report\\u202etxt.exe\\u2028Only a tap on Cancel starts it.');
    expect(q.args.text).not.toMatch(/[\u2028\u202e]/u);
    await rig.tap(q);
    await rig.finished(1, 'backup');
    const [manual] = await rig.events('manual.run');
    expect(manual?.payload).toMatchObject({ event: { payload: { who: tricky } } });
  });
});

describe('confirm: a timeout, a pause, a reload', () => {
  it('starts nothing after the timeout, says so in the chat, and a late tap changes nothing', async () => {
    rig = new Rig({ script: script(runTask('backup', { who: 'Ann' })) });
    await rig.boot();
    await rig.say('back up');
    const q = await rig.question();
    await rig.stop();
    rig.expireWait();
    await rig.boot();
    await rig.finished(1);
    expect(rig.result()).toMatchObject({
      task: 'backup',
      started: false,
      confirmation: 'timed_out',
    });
    const posted = await rig.posted();
    expect(posted).toContainEqual(expect.stringMatching(/^No one tapped Start within 5m/));
    const calls = ((await rig.api.getState('chat', 'calls'))?.value ?? []) as {
      op: string;
      args: Record<string, unknown>;
    }[];
    expect(
      calls.find((c) => c.op === 'send' && String(c.args.text).startsWith('No one'))?.args,
    ).toMatchObject({ reply_to: q.result.message_id });
    // A late tap: the question was the turn's, which is over.
    await rig.tap(q);
    await new Promise((r) => setTimeout(r, 300));
    await rig.settled();
    expect(await rig.events('manual.run')).toEqual([]);
    expect(await rig.runs()).toHaveLength(1);
  });

  it('starts nothing when the task was paused before the tap', async () => {
    rig = new Rig({ script: script(runTask('quick')) });
    await rig.boot();
    await rig.say('run quick');
    const q = await rig.question();
    await rig.api.pauseTask('quick');
    await rig.tap(q);
    await rig.finished(1);
    expect(rig.results().get('toolu_1')).toEqual({
      content: 'task "quick" is paused: a person can resume it with oa tasks resume quick',
      isError: true,
    });
    expect(await rig.events('manual.run')).toEqual([]);
  });

  it('starts nothing when a reload vetoed the task or took it off the list while the question was open', async () => {
    rig = new Rig({ script: script(runTask('quick'), runTask('backup')) });
    await rig.boot();
    await rig.say('run quick, then backup');
    const first = await rig.question(1);
    // The veto on quick (a pattern still names it), and backup off the list: confirm,
    // which still names it, cannot add it back.
    writeFileSync(
      join(rig.dir, 'tasks.yaml'),
      tasksYaml({ script: rig.o.script })
        .replace('tasks: [backup, quick, plain]', 'tasks: ["qu*", plain]')
        .replace(
          '  - name: quick\n    trigger: { kind: manual }\n',
          '  - name: quick\n    trigger: { kind: manual }\n    chat: false\n',
        ),
    );
    expect((await rig.api.reload()).ok).toBe(true);
    await rig.tap(first);
    await rig.finished(1);
    expect(rig.results().get('toolu_1')?.content).toBe(
      'task "quick" sets chat: false: it is never started from chat',
    );
    expect(rig.results().get('toolu_2')?.content).toBe(
      'task "backup" is not one chat may start; a person can start it with oa run',
    );
    expect(await rig.asks()).toHaveLength(1);
    expect(await rig.events('manual.run')).toEqual([]);
  });

  it('asks for a task a reload put under confirm in a turn already going, and for two in one turn', async () => {
    rig = new Rig({
      confirm: '[backup]',
      script: script([...runTask('backup'), ...runTask('quick')], runTask('plain')),
    });
    await rig.boot();
    await rig.say('backup, quick, then plain');
    const first = await rig.question(1);
    expect(first.args.text).toContain('"backup"');
    // The turn's pinned confirm names backup only; the reload adds quick and plain.
    await rig.reload({ script: rig.o.script, confirm: '[backup, quick, plain]' });
    await rig.tap(first);
    await rig.finished(1, 'backup');
    const second = await rig.question(2);
    expect(second.args.text).toContain('"quick"');
    expect(second.args.correlation_id).not.toBe(first.args.correlation_id);
    // The first question's answer does not answer the second.
    await rig.tap(first);
    await new Promise((r) => setTimeout(r, 300));
    expect(await rig.runs('quick')).toEqual([]);
    await rig.tap(second);
    await rig.finished(1, 'quick');
    const third = await rig.question(3);
    expect(third.args.text).toContain('"plain"');
    await rig.tap(third, false);
    await rig.finished(1);
    expect(
      (await rig.events('manual.run')).map((e) => (e.payload as { task: string }).task).sort(),
    ).toEqual(['backup', 'quick']);
    expect(rig.result('toolu_3')).toMatchObject({ confirmation: 'rejected' });
  });

  it('keeps a message sent while the question is open and answers it in the same turn', async () => {
    const seen: string[][] = [];
    rig = new Rig({
      script: (req) => {
        seen.push(
          objects(req)
            .filter((o) => o.from === 'person' && typeof o.text === 'string' && !('choice' in o))
            .map((o) => String(o.text)),
        );
        return script(runTask('quick'))(req);
      },
    });
    await rig.boot();
    await rig.say('run quick');
    const q = await rig.question();
    await rig.say('and how is the weather?');
    await until(
      async () => (await rig?.runs())?.filter((r) => r.status === 'waiting').length === 2,
    );
    await rig.tap(q);
    const runs = await rig.finished(2);
    expect(runs[0]?.result).toMatchObject({ reply: expect.stringMatching(/^Result: /) as string });
    expect(runs[1]?.result).toMatchObject({ absorbed_by: runs[0]?.id });
    expect(seen.at(-1)).toEqual(['run quick', 'and how is the weather?']);
    expect(await rig.posted()).toHaveLength(1);
  });
});

describe('confirm: restarts and retries', () => {
  const once = (): { stopping: { p?: Promise<void> | undefined }; armed: { v: boolean } } => ({
    stopping: {},
    armed: { v: true },
  });

  const expectStartedOnce = async (r: Rig): Promise<void> => {
    await r.finished(1, 'backup');
    await r.finished(1);
    await r.settled();
    expect(await r.events('manual.run')).toHaveLength(1);
    expect(await r.runs('backup')).toHaveLength(1);
    expect(await r.asked()).toHaveLength(1);
    expect(r.result()).toMatchObject({ task: 'backup', status: 'succeeded' });
  };

  it('posts the question once after a stop before it was posted', async () => {
    const s = once();
    const r: Rig = new Rig({
      script: script(runTask('backup')),
      extensions: [
        hooked({
          before: async (t) => {
            if (s.armed.v) {
              s.armed.v = false;
              await crash(r, t, s.stopping).catch(() => undefined);
              throw t.action.signal.reason as Error;
            }
          },
        }),
      ],
    });
    rig = r;
    await r.boot();
    await r.say('back up');
    await until(() => s.stopping.p !== undefined);
    await s.stopping.p;
    r.daemon = undefined;
    expect(r.count('ask')).toBe(0);
    await r.boot();
    await r.tap(await r.question());
    await expectStartedOnce(r);
  });

  it('posts nothing twice after a stop between the question and the park', async () => {
    const s = once();
    const r: Rig = new Rig({
      script: script(runTask('backup')),
      extensions: [
        hooked({
          park: (phase, t): Promise<never> | undefined => {
            if (phase === 'confirm' && s.armed.v) {
              s.armed.v = false;
              return crash(r, t, s.stopping);
            }
            return undefined;
          },
        }),
      ],
    });
    rig = r;
    await r.boot();
    await r.say('back up');
    await until(() => s.stopping.p !== undefined);
    await s.stopping.p;
    r.daemon = undefined;
    expect(r.count('ask')).toBe(1);
    await r.boot();
    await r.tap(await r.question(2));
    await expectStartedOnce(r);
    const asks = await r.asks();
    expect(asks.map((a) => a.args.ref)).toEqual([asks[0]?.args.ref, asks[0]?.args.ref]);
    expect(asks[1]?.result.message_id).toBe(asks[0]?.result.message_id);
  });

  it('takes a tap given while the daemon was stopped with the question open', async () => {
    const r: Rig = new Rig({ script: script(runTask('backup')) });
    rig = r;
    await r.boot();
    await r.say('back up');
    const q = await r.question();
    await r.stop();
    await r.boot();
    await r.tap(q);
    await expectStartedOnce(r);
  });

  it('starts once after a stop between the tap and the start', async () => {
    const s = once();
    const r: Rig = new Rig({
      script: script(runTask('backup')),
      extensions: [
        hooked({
          before: async (t) => {
            if (
              t.resumed?.outcome === 'matched' &&
              phaseOf(t.resumed.data) === 'confirm' &&
              s.armed.v
            ) {
              s.armed.v = false;
              await crash(r, t, s.stopping);
            }
          },
        }),
      ],
    });
    rig = r;
    await r.boot();
    await r.say('back up');
    await r.tap(await r.question());
    await until(() => s.stopping.p !== undefined);
    await s.stopping.p;
    r.daemon = undefined;
    expect(r.count('manual.run')).toBe(0);
    await r.boot();
    await expectStartedOnce(r);
  });

  it('starts once after a stop right after the start', async () => {
    const s = once();
    let started = false;
    const r: Rig = new Rig({
      script: script(runTask('backup')),
      action: 'wait: 1m',
      extensions: [
        hooked({
          started: () => {
            started = true;
          },
          park: (phase, t): Promise<never> | undefined => {
            if (phase === 'run' && started && s.armed.v) {
              s.armed.v = false;
              return crash(r, t, s.stopping);
            }
            return undefined;
          },
        }),
      ],
    });
    rig = r;
    await r.boot();
    await r.say('back up');
    await r.tap(await r.question());
    await until(() => s.stopping.p !== undefined);
    await s.stopping.p;
    r.daemon = undefined;
    await r.boot();
    await expectStartedOnce(r);
  });

  it('asks once over a retried attempt, and takes an answer given before the park was stored', async () => {
    const s = once();
    const r: Rig = new Rig({
      script: script(runTask('backup')),
      extensions: [
        hooked({
          park: (phase, _t, real): Promise<never> | undefined => {
            if (phase !== 'confirm') {
              return undefined;
            }
            if (s.armed.v) {
              s.armed.v = false;
              // A retryable failure after the question went out: the next attempt repeats it.
              return Promise.reject(new Error('connection reset'));
            }
            // The person taps before the repeat parks: the park finds the answer.
            return (async () => {
              const asks = await r.asks();
              const q = asks.at(-1);
              if (q !== undefined) {
                await r.tap(q);
              }
              await until(async () => (await r.events('chat.reply')).length > 0);
              await new Promise((ok) => setTimeout(ok, 100));
              return real();
            })();
          },
        }),
      ],
    });
    rig = r;
    await r.boot();
    await r.say('back up');
    await expectStartedOnce(r);
    const [turn] = await r.runs();
    expect(turn?.attempt).toBe(2);
    expect((await r.asks()).map((a) => a.args.ref)).toHaveLength(2);
  });
});

describe('confirm: review fixes', () => {
  it('publishes no event that would start a task under confirm through emit_event', async () => {
    rig = new Rig({
      action: 'events: [wipe.requested, wipe.dry_run]',
      confirm: '[backup, wipe]',
      extra: `
  - name: wipe
    trigger: { kind: event, type: wipe.requested }
    action: { kind: shell, cmd: [echo, wiped] }
  - name: dry
    trigger: { kind: event, type: [wipe.dry_run] }
    action: { kind: shell, cmd: [echo, dry] }
`,
      script: script(
        [['emit_event', { type: 'wipe.requested', payload: { all: true } }]],
        [['emit_event', { type: 'wipe.dry_run' }]],
      ),
    });
    await rig.boot();
    await rig.say('wipe everything');
    await rig.finished(1);
    await rig.finished(1, 'dry');
    expect(rig.results().get('toolu_1')).toMatchObject({ isError: true });
    expect(rig.results().get('toolu_1')?.content).toMatch(
      /would start the task "wipe".*nothing was published/,
    );
    expect(await rig.events('wipe.requested')).toEqual([]);
    expect(await rig.runs('wipe')).toEqual([]);
    expect(await rig.asks()).toEqual([]);
  });

  it("shows no other chat's question binding through get_run", async () => {
    let target = '';
    rig = new Rig({
      script: (req) => {
        const texts = JSON.stringify(req.messages);
        if (texts.includes('peek')) {
          return texts.includes('toolu_peek')
            ? reply('done')
            : fakeConverseResponse({
                toolCalls: [{ id: 'toolu_peek', name: 'get_run', input: { id: target } }],
              });
        }
        return script(runTask('quick'))(req);
      },
    });
    await rig.boot();
    await rig.say('run quick');
    const q = await rig.question();
    target = (await rig.runs())[0]?.id ?? '';
    await rig.say('peek', '43', { id: 9, name: 'Eve', username: 'eve' });
    await until(() => rig?.results().has('toolu_peek') === true);
    const out = rig.results().get('toolu_peek')?.content ?? '';
    expect(out).toContain('"waiting_for"');
    expect(out).not.toContain(q.args.correlation_id ?? 'none');
    expect(out).not.toMatch(/"42"|payload\.chat_id/);
  });

  it('times out while the daemon runs, answers a message sent meanwhile, and asks no more', async () => {
    const skew = { ms: 0 };
    const clock: Clock = { now: () => new Date(Date.now() + skew.ms) };
    const seen: string[][] = [];
    rig = new Rig({
      clock,
      script: (req) => {
        seen.push(
          objects(req)
            .filter((o) => o.from === 'person' && typeof o.text === 'string')
            .map((o) => String(o.text)),
        );
        return script(runTask('backup', { who: 'Ann' }), runTask('quick'))(req);
      },
    });
    await rig.boot();
    await rig.say('back up');
    const q = await rig.question();
    await rig.say('are you there?');
    await until(
      async () => (await rig?.runs())?.filter((r) => r.status === 'waiting').length === 2,
    );
    // Past confirm_timeout (5m) on the daemon's clock: the dispatcher's timer ends the wait.
    skew.ms = 6 * 60_000;
    const runs = await rig.finished(2);
    expect(rig.result('toolu_1')).toMatchObject({ started: false, confirmation: 'timed_out' });
    expect(String(rig.result('toolu_1').note)).toMatch(
      /no further question is asked in this turn/i,
    );
    // A second question in the same turn is refused: nobody was there to tap the first.
    expect(rig.results().get('toolu_2')).toMatchObject({ isError: true });
    expect(rig.results().get('toolu_2')?.content).toMatch(/already went unanswered/);
    expect(await rig.asks()).toHaveLength(1);
    expect(runs[1]?.result).toMatchObject({ absorbed_by: runs[0]?.id });
    expect(seen.at(-1)).toEqual(['back up', 'are you there?']);
    expect(await rig.posted()).toContainEqual(
      expect.stringMatching(/^No one tapped Start within 5m/),
    );
    await rig.tap(q);
    await rig.settled();
    expect(await rig.events('manual.run')).toEqual([]);
  });

  it('says a tap starts nothing when the last attempt lost the answer to ask', async () => {
    rig = new Rig({
      chat: 'exit_after_ask: 2',
      script: script(runTask('backup', { who: 'Ann' })),
    });
    await rig.boot();
    await rig.say('back up');
    const [turn] = await rig.finished(1);
    expect(turn?.status).toBe('succeeded');
    expect(turn?.attempt).toBe(2);
    const res = rig.results().get('toolu_1');
    expect(res).toMatchObject({ isError: true });
    expect(res?.content).toMatch(/a tap on that question, if it appeared, starts nothing/);
    expect(res?.content).not.toMatch(/repeated with its ref/);
    await until(async () =>
      ((await rig?.posted()) ?? []).some((t) => t.includes('a tap on it starts nothing')),
    );
    // The question was posted once; its tap now starts nothing.
    const [q] = await rig.asks();
    if (q === undefined) {
      throw new Error('no ask');
    }
    expect(await rig.asked()).toHaveLength(1);
    await rig.tap(q);
    await rig.settled();
    expect(await rig.events('manual.run')).toEqual([]);
  });
});
