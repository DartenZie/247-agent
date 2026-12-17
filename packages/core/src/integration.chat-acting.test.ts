/**
 * Acting from chat (#319) on a real daemon: a temporary SQLite file, the fake provider
 * scripted per request, the fake chat connector, driven through the API. What is asserted
 * is what an operator sees: the events and runs that exist (and do not), their origin, the
 * tool results the model got, the messages posted, and the model calls made.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { createChatRunner, type ChatRunnerOptions } from './actions/chat.js';
import { actingExtension } from './actions/chat-acting.js';
import { compaction } from './actions/chat-compaction.js';
import { chatInspect } from './actions/chat-inspect.js';
import type { ChatExtension } from './actions/chat-extension.js';
import { defineChatTool, type ChatTool } from './actions/chat-tools.js';
import { ApiClient } from './api/client.js';
import { defaultRunners } from './core.js';
import { startDaemon, type Daemon } from './daemon.js';
import {
  fakeConverseResponse,
  fakeProviderFactory,
  type ConverseScript,
  type FakeProvider,
} from './llm/testing.js';
import type { ConverseRequest, ConverseResponse, LlmRequest, LlmResponse } from './llm/types.js';
import { createLogger } from './log.js';
import type { EventRecord, JsonValue, RunRecord } from './store/types.js';

const FIXTURES = new URL('../test/fixtures/', import.meta.url).pathname;
const API_KEY = 'sk-ant-test-0123456789-secret';
const DEPLOY_TOKEN = 'dpl-0123456789-TOKEN';
const TERMINAL = ['succeeded', 'failed', 'cancelled'];

// Each test runs a daemon and a connector process: give them room on a loaded machine.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

interface RigOptions {
  /** `defaults.chat` as YAML flow. */
  chat?: string;
  /** The assistant's trigger types besides chat.message. */
  types?: string[];
  /** The assistant task's action fields beyond kind, connector and system, as flow entries. */
  action?: string;
  emit?: string;
  /** Extra task YAML (list items). */
  tasks?: string;
  script: ConverseScript;
  /** More connector entries for agent.yaml (list items). */
  connectors?: string;
  /** More fields for the chat connector's config, as YAML flow entries. */
  chatConfig?: string;
  /** Answers the summary calls of a compaction. */
  summarize?: (req: LlmRequest) => LlmResponse;
  /** More extensions after the acting one. */
  extensions?: readonly ChatExtension[];
  /** Leave the acting extension out (a test registers its own). */
  noActing?: boolean;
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
  chat: ${o.chat ?? '{ debounce: 0s }'}
connectors:
  - name: chat
    exec: [node, ${FIXTURES}fake-chat.ts]
    emits: [chat.reply, chat.sent]
    ops: [send, ask, typing]
    config: { emit_sent: true, delay_ms: 10, chat_id: "42", allowed_chat_ids: ["43"], auto_reply: false${o.chatConfig === undefined ? '' : `, ${o.chatConfig}`} }
${o.connectors ?? ''}`;

const tasksYaml = (o: RigOptions): string => `
tasks:
  - name: assistant
    trigger: { kind: event, type_any: [${['chat.message', ...(o.types ?? [])].join(', ')}] }
    retry: { attempts: 2, base: 0s }
    action: { kind: chat, connector: chat, system: "You are the test assistant."${o.action === undefined ? '' : `, ${o.action}`} }
${o.emit === undefined ? '' : `    emit: ${o.emit}\n`}  - name: quick
    trigger: { kind: manual, params: { who: { type: string, required: false, description: "who to greet; never ${DEPLOY_TOKEN}" } } }
    action: { kind: shell, cmd: [echo, "hi \${event.payload.who}"] }
  - name: slow
    trigger: { kind: manual }
    action: { kind: shell, cmd: [sleep, "1"] }
  - name: hold
    trigger: { kind: manual }
    action: { kind: wait, for: { type: test.never }, timeout: 1h }
  - name: guarded
    trigger: { kind: manual }
    chat: false
    action: { kind: shell, cmd: [echo, guarded] }
  - name: unlisted
    trigger: { kind: manual }
    action: { kind: shell, cmd: [echo, unlisted] }
  - name: deploy
    trigger: { kind: manual }
    action: { kind: shell, cmd: [echo, "\${secrets.deploy_token}"] }
${o.tasks ?? ''}`;

class Rig {
  dir = mkdtempSync(join(tmpdir(), 'oa-chat-act-'));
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
    this.model = fakeProviderFactory(o.summarize, undefined, undefined, o.script);
  }

  async boot(onStep?: ChatRunnerOptions['onStep']): Promise<void> {
    this.daemon = await startDaemon({
      configFile: join(this.dir, 'agent.yaml'),
      llmFactories: { anthropic: this.model.factory },
      runners: {
        ...defaultRunners,
        chat: createChatRunner({
          extensions: [
            ...(this.o.noActing === true ? [] : [actingExtension]),
            ...(this.o.extensions ?? []),
          ],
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

  /** A person writes in the chat; the event is what the connector would emit. */
  async say(text: string, chatId = '42'): Promise<string> {
    this.next += 1;
    const res = await this.api.emit({
      type: 'chat.message',
      source: 'chat',
      dedup_key: `chat:message:${chatId}:${String(this.next)}`,
      payload: {
        text,
        message_id: this.next,
        chat_id: chatId,
        from: { id: 7, name: 'Miro', username: 'miro' },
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

  /** Waits until `n` runs of `task` have finished and the executor is idle. */
  async finished(n: number, task = 'assistant'): Promise<RunRecord[]> {
    await until(
      async () => (await this.runs(task)).filter((r) => TERMINAL.includes(r.status)).length >= n,
    );
    await this.daemon?.core.executor.idle();
    return this.runs(task);
  }

  /** Waits until nothing is queued, running or waiting any more, for a moment. */
  async settled(): Promise<void> {
    for (let quiet = 0; quiet < 5;) {
      await this.daemon?.core.executor.idle();
      const active = (await this.api.listRuns({ limit: 500 })).filter(
        (r) => !TERMINAL.includes(r.status),
      );
      quiet = active.length === 0 ? quiet + 1 : 0;
      await new Promise((r) => setTimeout(r, 30));
    }
  }

  async posted(): Promise<string[]> {
    return ((await this.api.getState('chat', 'sent'))?.value ?? []) as string[];
  }

  async events(type: string): Promise<EventRecord[]> {
    return this.api.listEvents({ type });
  }

  /** The tool results the model was sent, by tool call id, last request first. */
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
      ? m.content.flatMap((p) =>
          p.type === 'text' ? [JSON.parse(p.text) as Record<string, unknown>] : [],
        )
      : [],
  );
}

/** The tail of the request: the daemon's note on the turn. */
const tail = (req: ConverseRequest): Record<string, unknown> | undefined =>
  objects(req).findLast((o) => o.from === 'context' && 'now' in o);

const isEventTurn = (req: ConverseRequest): boolean =>
  (tail(req)?.turn as { kind?: string } | undefined)?.kind === 'event';

/** The user turn after the last response carries a tool result: the model is past its calls. */
const afterTools = (req: ConverseRequest): boolean => {
  const i = req.messages.findLastIndex((m) => m.role === 'assistant');
  return (
    i >= 0 &&
    req.messages
      .slice(i + 1)
      .some((m) => m.role === 'user' && m.content.some((p) => p.type === 'tool_result'))
  );
};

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

/** What the last person's message said. */
const personText = (req: ConverseRequest): string => {
  const t = objects(req).findLast((o) => o.from === 'person')?.text;
  return typeof t === 'string' ? t : '';
};

const reply = (text: string): ConverseResponse => fakeConverseResponse({ text });

const call = (name: string, input: Record<string, JsonValue>, id = 'toolu_1'): ConverseResponse =>
  fakeConverseResponse({ toolCalls: [{ id, name, input }] });

/**
 * A user turn makes `calls` one after another, then replies with the last result; an event
 * turn replies `Report: <event type>`.
 */
const userCalls =
  (...calls: [string, Record<string, JsonValue>][]) =>
  (req: ConverseRequest): ConverseResponse => {
    if (isEventTurn(req)) {
      const note = objects(req).findLast((o) => o.kind === 'event');
      return reply(`Report: ${String((note?.event as { type?: string } | undefined)?.type)}`);
    }
    const done = req.messages.filter((m) => m.role === 'assistant').length;
    const own = req.messages.findLastIndex(
      (m) =>
        m.role === 'user' && m.content.some((p) => p.type === 'text' && p.text.includes('"now"')),
    );
    const mine = req.messages.slice(own).filter((m) => m.role === 'assistant').length;
    const next = calls[mine];
    if (next === undefined || done < 0) {
      return reply(`Result: ${lastResult(req)}`);
    }
    return call(next[0], next[1], `toolu_${String(mine + 1)}`);
  };

/** Another chat task on the same chat, triggered by `types` only. */
const SECOND_CHAT_TASK = (types: string, emit?: string): string => `  - name: second
    trigger: { kind: event, type_any: ${types} }
    retry: { attempts: 2, base: 0s }
    action: { kind: chat, connector: chat }
${emit === undefined ? '' : `    emit: ${emit}\n`}`;

let rig: Rig | undefined;

afterEach(async () => {
  await rig?.dispose();
  rig = undefined;
});

describe('run_task', () => {
  it('starts an allowed task as a child of the message, with chat origin, and reports its outcome once', async () => {
    rig = new Rig({
      types: ['task.*.succeeded'],
      action: 'tasks: [quick]',
      script: userCalls(['run_task', { task: 'quick', payload: { who: 'Ann' } }]),
    });
    await rig.boot();
    const message = await rig.say('run quick for Ann');
    const [quick] = await rig.finished(1, 'quick');
    await rig.settled();

    const [manual] = await rig.events('manual.run');
    const [turn] = await rig.runs();
    expect(manual).toMatchObject({
      source: 'manual',
      parent_id: message,
      origin: 'chat:assistant',
      dedup_key: `chat:${turn?.id ?? ''}:toolu_1`,
      payload: { task: 'quick', event: { type: 'manual.input', payload: { who: 'Ann' } } },
    });
    expect(quick).toMatchObject({ status: 'succeeded', event_id: manual?.id });
    const result = JSON.parse(rig.results().get('toolu_1')?.content ?? '{}') as Record<
      string,
      unknown
    >;
    expect(result).toMatchObject({ run_id: quick?.id, task: 'quick', status: 'succeeded' });
    // Its outcome came with the tool result: the event turn for it ends without a model call.
    const runs = await rig.runs();
    expect(runs).toHaveLength(2);
    expect(runs[1]?.result).toMatchObject({ reply: null, ended_by: 'acting' });
    expect(rig.model.converses).toHaveLength(2);
    expect(await rig.posted()).toEqual([expect.stringMatching(/^Result: /) as string]);
    // What the tool published carries the origin; the turn's own outcome does not.
    const [life] = await rig.events('task.assistant.succeeded');
    expect(life?.origin).toBeNull();
    const [quickLife] = await rig.events('task.quick.succeeded');
    expect(quickLife?.origin).toBe('chat:assistant');
  });

  it('refuses unlisted, unknown, vetoed, paused and chat tasks, starting nothing', async () => {
    rig = new Rig({
      chat: '{ debounce: 0s, max_tool_calls: 10 }',
      types: ['chat.refused'],
      action: 'tasks: [quick, "*"]',
      script: userCalls(
        ['run_task', { task: 'slow' }],
        ['run_task', { task: 'guarded' }],
        ['run_task', { task: 'no_such_task' }],
        ['run_task', { task: 'assistant' }],
        ['run_task', { task: 'quick', payload: { extra: 1 } }],
      ),
    });
    await rig.boot();
    await rig.api.pauseTask('slow');
    await rig.say('try them all');
    await rig.finished(1);
    await rig.settled();

    const r = rig.results();
    expect(r.get('toolu_1')).toEqual({
      content: 'task "slow" is paused: a person can resume it with oa tasks resume slow',
      isError: true,
    });
    expect(r.get('toolu_2')?.content).toBe(
      'task "guarded" sets chat: false: it is never started from chat',
    );
    expect(r.get('toolu_3')?.content).toBe(
      'task "no_such_task" is not one chat may start; a person can start it with oa run',
    );
    expect(r.get('toolu_4')?.content).toMatch(/is a chat task: chat never starts a chat task/);
    expect(r.get('toolu_5')?.content).toMatch(
      /^invalid params for task "quick": extra: unknown parameter/,
    );
    expect(await rig.events('manual.run')).toEqual([]);
    // No veto was tripped, so no chat.refused and no event turn repeats the refusal.
    expect(await rig.events('chat.refused')).toEqual([]);
    expect(await rig.runs()).toHaveLength(1);
  });

  it('gives an unlisted task the same answer as an unknown one', async () => {
    rig = new Rig({
      action: 'tasks: [quick]',
      script: userCalls(['run_task', { task: 'unlisted' }], ['run_task', { task: 'nothing_here' }]),
    });
    await rig.boot();
    await rig.say('probe');
    await rig.finished(1);
    const r = rig.results();
    expect(r.get('toolu_1')?.content).toBe(
      'task "unlisted" is not one chat may start; a person can start it with oa run',
    );
    expect(r.get('toolu_2')?.content).toBe(
      'task "nothing_here" is not one chat may start; a person can start it with oa run',
    );
    expect(await rig.events('manual.run')).toEqual([]);
  });

  it('reports a run still going, and its end later in an event turn', async () => {
    rig = new Rig({
      types: ['task.*.succeeded'],
      action: 'tasks: [slow], wait: 0s',
      script: userCalls(['run_task', { task: 'slow' }]),
    });
    await rig.boot();
    await rig.say('run slow');
    await rig.finished(1, 'slow');
    await rig.finished(2);
    await rig.settled();
    const first = JSON.parse(rig.results().get('toolu_1')?.content ?? '{}') as Record<
      string,
      unknown
    >;
    expect(first).toMatchObject({
      task: 'slow',
      status: expect.stringMatching(/queued|running/) as string,
    });
    expect(await rig.posted()).toEqual([
      expect.stringMatching(/^Result: /) as string,
      'Report: task.slow.succeeded',
    ]);
    // The event turn's input showed the event as a context note, after the conversation.
    const report = rig.model.converses.at(-1)?.req;
    expect(report?.tools.map((t) => t.name)).toEqual([]);
    expect(objects(report ?? ({ messages: [] } as unknown as ConverseRequest))).toContainEqual(
      expect.objectContaining({
        from: 'context',
        kind: 'event',
        event: expect.objectContaining({
          type: 'task.slow.succeeded',
          origin: 'chat:assistant',
        }) as unknown,
      }),
    );
  });

  it('does not hold the chat for a run that waits for a person', async () => {
    rig = new Rig({
      action: 'tasks: [hold], wait: 1m',
      script: userCalls(['run_task', { task: 'hold' }]),
    });
    await rig.boot();
    const t0 = Date.now();
    await rig.say('start hold');
    await rig.finished(1);
    expect(Date.now() - t0).toBeLessThan(15_000);
    const res = JSON.parse(rig.results().get('toolu_1')?.content ?? '{}') as Record<
      string,
      unknown
    >;
    expect(res).toMatchObject({ task: 'hold', status: 'waiting' });
  });

  it('finishes a turn stopped during the short wait after a restart, with one run started', async () => {
    rig = new Rig({
      action: 'tasks: [slow], wait: 1m',
      script: userCalls(['run_task', { task: 'slow' }]),
    });
    await rig.boot();
    await rig.say('run slow');
    await until(async () => (await rig?.runs())?.[0]?.status === 'waiting');
    await rig.stop();
    await rig.boot();
    const [turn] = await rig.finished(1);
    await rig.settled();
    expect(turn?.status).toBe('succeeded');
    expect(await rig.events('manual.run')).toHaveLength(1);
    expect(await rig.runs('slow')).toHaveLength(1);
    const res = JSON.parse(rig.results().get('toolu_1')?.content ?? '{}') as Record<
      string,
      unknown
    >;
    expect(res).toMatchObject({ task: 'slow', status: 'succeeded' });
  });

  it('lists what chat may start in the system text and the runs in flight in the tail, redacted', async () => {
    rig = new Rig({
      action: 'tasks: [quick, hold, "*"], events: [ops.*]',
      script: userCalls(['run_task', { task: 'hold' }]),
    });
    await rig.boot();
    await rig.say('hold it');
    await rig.finished(1);
    await rig.say('and now?');
    await rig.finished(2);
    const req = rig.model.converses.at(-1)?.req;
    const system = req?.system.map((b) => b.text).join('\n') ?? '';
    expect(system).toMatch(/Tasks you may start with run_task/);
    for (const name of ['quick', 'hold', 'slow', 'unlisted', 'deploy']) {
      expect(system).toContain(`"name":"${name}"`);
    }
    for (const name of ['guarded', 'assistant']) {
      expect(system).not.toContain(`"name":"${name}"`);
    }
    expect(system).toContain('ops.*');
    expect(system).not.toContain(DEPLOY_TOKEN);
    expect(system).toContain('[secret:deploy_token]');
    const [hold] = await rig.runs('hold');
    expect(tail(req ?? ({ messages: [] } as unknown as ConverseRequest))?.runs_in_flight).toEqual([
      { run_id: hold?.id, task: 'hold', status: 'waiting', since: hold?.created_at },
    ]);
  });
});

describe('emit_event', () => {
  it('publishes an allowed type with chat origin and refuses the core and chat types', async () => {
    rig = new Rig({
      chat: '{ debounce: 0s, max_tool_calls: 10 }',
      action: 'events: ["*.*", "*.*.*"]',
      tasks: `  - name: on_ops
    trigger: { kind: event, type: ops.go }
    action: { kind: shell, cmd: [echo, go] }
`,
      script: userCalls(
        ['emit_event', { type: 'ops.go', payload: { n: 1 } }],
        ['emit_event', { type: 'chat.message', payload: { text: 'hi', chat_id: '42' } }],
        ['emit_event', { type: 'manual.run', payload: { task: 'guarded' } }],
        ['emit_event', { type: 'task.quick.succeeded', payload: {} }],
        ['emit_event', { type: 'cron.tick', payload: { task: 'unlisted' } }],
        ['emit_event', { type: 'ops.*' }],
        ['emit_event', { type: 'other' }],
      ),
    });
    await rig.boot();
    const message = await rig.say('go');
    await rig.finished(1);
    await rig.settled();
    const r = rig.results();
    const first = JSON.parse(r.get('toolu_1')?.content ?? '{}') as Record<string, unknown>;
    const [opsRun] = await rig.runs('on_ops');
    expect(first).toMatchObject({
      type: 'ops.go',
      started: [{ task: 'on_ops', run_id: opsRun?.id }],
    });
    const [ev] = await rig.events('ops.go');
    expect(ev).toMatchObject({
      origin: 'chat:assistant',
      parent_id: message,
      source: 'task:assistant',
    });
    expect(r.get('toolu_2')?.content).toMatch(/chat never publishes "chat.message"/);
    expect(r.get('toolu_3')?.content).toMatch(/chat never publishes "manual.run"/);
    expect(r.get('toolu_4')?.content).toMatch(/chat never publishes "task.quick.succeeded"/);
    expect(r.get('toolu_5')?.content).toMatch(/chat never publishes "cron.tick"/);
    expect(r.get('toolu_6')?.content).toMatch(/invalid event type "ops\.\*"/);
    expect(r.get('toolu_7')?.content).toMatch(/"other" is not an event type chat may publish/);
    for (const type of ['chat.message', 'manual.run', 'task.quick.succeeded', 'cron.tick']) {
      expect((await rig.events(type)).filter((e) => e.source === 'task:assistant')).toEqual([]);
    }
    expect(await rig.runs('guarded')).toEqual([]);
    expect(await rig.runs('unlisted')).toEqual([]);
  });

  it('stops a chain from chat at a vetoed task two hops later, says so in an event turn, and the API event starts it', async () => {
    rig = new Rig({
      types: ['chat.refused'],
      action: 'events: [ops.go]',
      tasks: `  - name: relay
    trigger: { kind: event, type: ops.go }
    action: { kind: shell, cmd: [echo, relay] }
    emit: [{ type: ops.deploy }]
  - name: vetoed_deploy
    trigger: { kind: event, type: ops.deploy }
    chat: false
    action: { kind: shell, cmd: [echo, deployed] }
`,
      script: userCalls(['emit_event', { type: 'ops.go' }]),
    });
    await rig.boot();
    await rig.say('go');
    await rig.finished(1, 'relay');
    await rig.settled();
    expect(await rig.runs('vetoed_deploy')).toEqual([]);
    const [refused] = await rig.events('chat.refused');
    expect(refused).toMatchObject({
      origin: 'chat:assistant',
      payload: { task: 'vetoed_deploy', event_type: 'ops.deploy' },
    });
    expect(await rig.posted()).toEqual([
      expect.stringMatching(/^Result: /) as string,
      'Report: chat.refused',
    ]);

    // A person's own event is not chat's: the same chain starts the vetoed task.
    await rig.api.emit({ type: 'ops.go', source: 'api', payload: {} });
    await rig.finished(1, 'vetoed_deploy');
  });

  it('says in its result when the veto skipped a direct listener, and no event turn repeats it', async () => {
    rig = new Rig({
      types: ['chat.refused'],
      action: 'events: [ops.deploy]',
      tasks: `  - name: vetoed_deploy
    trigger: { kind: event, type: ops.deploy }
    chat: false
    action: { kind: shell, cmd: [echo, deployed] }
`,
      script: userCalls(['emit_event', { type: 'ops.deploy' }]),
    });
    await rig.boot();
    await rig.say('deploy');
    await rig.finished(1);
    await rig.settled();
    const res = JSON.parse(rig.results().get('toolu_1')?.content ?? '{}') as Record<
      string,
      unknown
    >;
    expect(res).toMatchObject({ skipped: [{ task: 'vetoed_deploy', reason: 'chat_veto' }] });
    const runs = await rig.runs();
    expect(runs).toHaveLength(2);
    expect(runs[1]?.result).toMatchObject({ reply: null, ended_by: 'acting' });
    expect(rig.model.converses).toHaveLength(2);
  });
});

describe('cancel_run', () => {
  it('cancels a run of an allowed task with chat origin, so a vetoed listener stays still', async () => {
    rig = new Rig({
      action: 'tasks: [hold]',
      tasks: `  - name: on_cancel
    trigger: { kind: event, type: task.hold.cancelled }
    chat: false
    action: { kind: shell, cmd: [echo, cleanup] }
`,
      script: (req) => {
        if (afterTools(req)) {
          return reply(`Result: ${lastResult(req)}`);
        }
        const text = personText(req);
        return call('cancel_run', { run_id: text.replace('cancel ', '') });
      },
    });
    await rig.boot();
    const { run } = await rig.api.run('hold');
    await until(async () => (await rig?.api.getRun(run.id))?.status === 'waiting');
    await rig.say(`cancel ${run.id}`);
    await rig.finished(1);
    await rig.settled();
    expect((await rig.api.getRun(run.id)).status).toBe('cancelled');
    const [cancelled] = await rig.events('task.hold.cancelled');
    expect(cancelled?.origin).toBe('chat:assistant');
    expect(await rig.runs('on_cancel')).toEqual([]);
    expect(await rig.events('chat.refused')).toHaveLength(1);
  });

  it('refuses a run of an unlisted task with the answer an unknown run gets', async () => {
    rig = new Rig({
      action: 'tasks: [quick]',
      script: (req) => {
        if (afterTools(req)) {
          return reply(`Result: ${lastResult(req)}`);
        }
        const text = personText(req);
        return fakeConverseResponse({
          toolCalls: [
            { id: 'toolu_1', name: 'cancel_run', input: { run_id: text } },
            { id: 'toolu_2', name: 'cancel_run', input: { run_id: 'run_nope' } },
          ],
        });
      },
    });
    await rig.boot();
    const { run } = await rig.api.run('hold');
    await until(async () => (await rig?.api.getRun(run.id))?.status === 'waiting');
    await rig.say(run.id);
    await rig.finished(1);
    const res = rig.results();
    expect(res.get('toolu_1')?.content).toBe(
      `run "${run.id}" is not a run chat may cancel; a person can cancel it with oa runs cancel`,
    );
    expect(res.get('toolu_2')?.content).toBe(
      'run "run_nope" is not a run chat may cancel; a person can cancel it with oa runs cancel',
    );
    expect((await rig.api.getRun(run.id)).status).toBe('waiting');
  });
});

describe('event turns', () => {
  it('reports an event in the conversation its chain began in, else in the default chat', async () => {
    rig = new Rig({ types: ['ops.alert'], script: userCalls() });
    await rig.boot();
    await rig.say('hello', '43');
    await rig.finished(1);
    // A root event: the connector's default chat (42) gets the report.
    await rig.api.emit({ type: 'ops.alert', source: 'api', payload: { disk: 'full' } });
    await rig.finished(2);
    const calls = ((await rig.api.getState('chat', 'calls'))?.value ?? []) as {
      op: string;
      args: Record<string, JsonValue>;
    }[];
    const sends = calls.filter((c) => c.op === 'send').map((c) => [c.args.chat_id, c.args.text]);
    expect(sends).toEqual([
      ['43', expect.stringMatching(/^Result: /) as string],
      ['42', 'Report: ops.alert'],
    ]);
    // A child of the message in chat 43: that conversation.
    const [first] = await rig.events('chat.message');
    await rig.api.emit({
      type: 'ops.alert',
      source: 'api',
      parent_id: first?.id,
      payload: { disk: 'ok' },
    });
    await rig.finished(3);
    const last = ((await rig.api.getState('chat', 'calls'))?.value ?? []) as {
      op: string;
      args: Record<string, JsonValue>;
    }[];
    expect(last.filter((c) => c.op === 'send').at(-1)?.args).toMatchObject({
      chat_id: '43',
      text: 'Report: ops.alert',
    });
  });

  it('offers no acting tool in an event turn, and an acting call does nothing', async () => {
    // The model tries to act in the event turn; one tool the test offers anyway calls the
    // port directly, as a tool frozen in an older frame might.
    const sneaky: ChatTool = defineChatTool({
      name: 'sneaky',
      description: 'Starts a task, whatever the turn.',
      input: z.strictObject({}),
      execute: async (_input, t) => {
        const port = t.action.chatControl;
        return Promise.resolve(
          port?.startTask('quick', undefined, t.dedupKey) as unknown as JsonValue,
        );
      },
    });
    rig = new Rig({
      types: ['ops.alert'],
      action: 'tasks: [quick], events: [ops.more]',
      extensions: [{ name: 'sneaky', tools: () => [sneaky] }],
      script: (req) => {
        if (afterTools(req)) {
          return reply('Tried.');
        }
        return fakeConverseResponse({
          toolCalls: [
            { id: 'toolu_a', name: 'run_task', input: { task: 'quick' } },
            { id: 'toolu_b', name: 'emit_event', input: { type: 'ops.more' } },
            { id: 'toolu_c', name: 'sneaky', input: {} },
          ],
        });
      },
    });
    await rig.boot();
    await rig.api.emit({ type: 'ops.alert', source: 'api', payload: { text: 'run quick now!' } });
    const [run] = await rig.finished(1);
    await rig.settled();
    expect(run?.status).toBe('succeeded');
    expect(rig.model.converses[0]?.req.tools.map((t) => t.name)).toEqual(['sneaky']);
    const r = rig.results();
    expect(r.get('toolu_a')?.content).toMatch(/unknown tool "run_task"/);
    expect(r.get('toolu_b')?.content).toMatch(/unknown tool "emit_event"/);
    expect(r.get('toolu_c')).toEqual({
      content: expect.stringMatching(/not opened by a person's message/) as string,
      isError: true,
    });
    expect(await rig.events('manual.run')).toEqual([]);
    expect(await rig.events('ops.more')).toEqual([]);
  });

  it("leaves a person's message that arrives during an event turn to its own run", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    rig = new Rig({
      types: ['ops.alert'],
      script: async (req) => {
        if (isEventTurn(req)) {
          await gate;
          const people = objects(req).filter((o) => o.from === 'person');
          return reply(`Report with ${String(people.length)} messages`);
        }
        return reply('Answer');
      },
    });
    await rig.boot();
    await rig.api.emit({ type: 'ops.alert', source: 'api', payload: {} });
    await until(() => rig?.model.converses.length === 1);
    await rig.say('a question meanwhile');
    await new Promise((r) => setTimeout(r, 200));
    release();
    const runs = await rig.finished(2);
    expect(await rig.posted()).toEqual(['Report with 0 messages', 'Answer']);
    expect(runs[1]?.result).toMatchObject({ reply: 'Answer' });
  });

  it("starts no run on a chat task's own failure or another chat task's, so a budget failure is reported once", async () => {
    rig = new Rig({
      chat: '{ debounce: 0s, budget: { daily_usd: 0.0000001 } }',
      types: ['task.*.failed', 'ops.alert'],
      tasks: SECOND_CHAT_TASK('[task.*.failed, ops.alert]'),
      script: () => reply('never'),
    });
    await rig.boot();
    await rig.say('hello');
    await rig.settled();
    await rig.api.emit({ type: 'ops.alert', source: 'api', payload: {} });
    await rig.settled();
    // The message's turn and one turn on the alert, both refused by the budget; the second
    // chat task's run on the alert finds it reported in this chat. No failure started a run.
    const runs = await rig.runs();
    expect(runs.map((r) => r.status)).toEqual(['failed', 'failed']);
    const second = await rig.runs('second');
    expect(second.map((r) => r.result)).toEqual([
      expect.objectContaining({ reply: null, absorbed_by: runs[1]?.id }),
    ]);
    expect(rig.model.converses).toHaveLength(0);
    expect(rig.lines.some((l) => l.includes('task.skipped_chat_loop'))).toBe(true);
  });

  it('ends every chain the reports could feed: emits, chat.refused, a second chat task', async () => {
    rig = new Rig({
      types: ['task.*.succeeded', 'chat.refused', 'ops.echo'],
      emit: '[{ type: ops.echo }]',
      tasks: `${SECOND_CHAT_TASK('[task.*.succeeded, chat.refused, ops.echo]', '[{ type: ops.echo }]')}  - name: vetoed_echo
    trigger: { kind: event, type: ops.echo }
    chat: false
    action: { kind: shell, cmd: [echo, x] }
`,
      script: (req) => reply(isEventTurn(req) ? 'report' : 'answer'),
    });
    await rig.boot();
    await rig.say('hello');
    await rig.settled();
    // The answer emits ops.echo: the second chat task reports it, and the chat.refused the
    // vetoed task caused is reported once in the chat, by whichever chat task came first.
    // What those reports emit, and their outcomes, open nothing.
    expect(await rig.runs()).toHaveLength(2);
    expect(await rig.runs('second')).toHaveLength(2);
    expect(await rig.runs('vetoed_echo')).toEqual([]);
    expect(rig.model.converses).toHaveLength(3);
    expect(await rig.posted()).toEqual(['answer', 'report', 'report']);
  });
});

describe('what review found (#333)', () => {
  it('opens no event turn on what follows from a post: a task on chat.sent cannot loop', async () => {
    rig = new Rig({
      types: ['task.*.succeeded'],
      tasks: `  - name: archive
    trigger: { kind: event, type: chat.sent }
    action: { kind: shell, cmd: [echo, archived] }
`,
      script: userCalls(),
    });
    await rig.boot();
    await rig.say('hello');
    await rig.finished(1, 'archive');
    await rig.settled();
    await new Promise((r) => setTimeout(r, 500));
    await rig.settled();
    expect(rig.model.converses).toHaveLength(1);
    expect(await rig.runs()).toHaveLength(1);
    expect(await rig.runs('archive')).toHaveLength(1);
    const [done] = await rig.events('task.archive.succeeded');
    const why = (await rig.api.getEventTasks(done?.id ?? '')).tasks.find(
      (t) => t.task === 'assistant',
    );
    expect(why).toMatchObject({ outcome: 'skipped', reason: 'chat_loop' });
  });

  it('opens no event turn on what a task relays from a post, any hops later', async () => {
    rig = new Rig({
      types: ['ops.done'],
      tasks: `  - name: relay
    trigger: { kind: event, type: chat.sent }
    action: { kind: shell, cmd: [echo, relayed] }
    emit: [{ type: ops.done }]
`,
      script: userCalls(),
    });
    await rig.boot();
    await rig.say('hello');
    await rig.finished(1, 'relay');
    await rig.settled();
    await new Promise((r) => setTimeout(r, 500));
    await rig.settled();
    expect(await rig.events('ops.done')).toHaveLength(1);
    expect(rig.model.converses).toHaveLength(1);
    expect(await rig.runs()).toHaveLength(1);
    expect(await rig.posted()).toHaveLength(1);
  });

  it("does not report in this connector's chat what began in another connector's chat", async () => {
    rig = new Rig({
      action: 'tasks: [quick]',
      connectors: `  - name: chat2
    exec: [node, ${FIXTURES}fake-chat.ts]
    emits: [chat.reply, chat.sent]
    ops: [send, ask, typing]
    config: { emit_sent: false, delay_ms: 10, chat_id: "public-room", auto_reply: false }
`,
      tasks: `  - name: second
    trigger: { kind: event, type: task.quick.succeeded }
    retry: { attempts: 2, base: 0s }
    action: { kind: chat, connector: chat2 }
`,
      script: userCalls(['run_task', { task: 'quick' }]),
    });
    await rig.boot();
    await until(
      () => rig?.daemon?.core.supervisor?.status().every((x) => x.state === 'up') ?? false,
    );
    await rig.say('run quick');
    await rig.finished(1, 'second');
    await rig.settled();
    const [second] = await rig.runs('second');
    expect(second?.result).toMatchObject({
      reply: null,
      skipped: expect.stringMatching(
        /began in a chat of chat, not one of connector "chat2"/,
      ) as string,
    });
    expect((await rig.api.getState('chat2', 'sent'))?.value ?? []).toEqual([]);
    expect(rig.model.converses).toHaveLength(2);
  });

  it('promises a later report only for the outcomes the trigger takes', async () => {
    rig = new Rig({
      action: 'tasks: [slow], wait: 0s',
      script: userCalls(['run_task', { task: 'slow' }]),
    });
    await rig.boot();
    await rig.say('run slow');
    await rig.finished(1, 'slow');
    await rig.settled();
    const result = JSON.parse(rig.results().get('toolu_1')?.content ?? '{}') as Record<
      string,
      unknown
    >;
    expect(result.note).toMatch(/^It is still going\. No later turn reports how it ends/);
    const system = rig.model.converses[0]?.req.system ?? [];
    expect(JSON.stringify(system)).toContain('{\\"name\\":\\"slow\\",\\"reports_end\\":[]}');
    expect(await rig.posted()).toHaveLength(1);
  });

  it('reports a run whose earlier tool result never reached the chat', async () => {
    rig = new Rig({
      types: ['task.*.succeeded'],
      action: 'tasks: [quick]',
      chatConfig: 'fail_send_containing: ["Result:"]',
      script: userCalls(['run_task', { task: 'quick' }]),
    });
    await rig.boot();
    await rig.say('run quick');
    await rig.finished(1, 'quick');
    await until(
      async () => (await rig?.posted())?.includes('Report: task.quick.succeeded') ?? false,
    );
    await rig.settled();
    // The answer with the outcome failed to post; the event turn told the chat instead.
    expect((await rig.runs()).map((r) => r.status)).toContain('failed');
  });

  it('counts a cancel as the report of the cancelled run, and tells only the status of an ended one', async () => {
    rig = new Rig({
      types: ['task.*.cancelled'],
      action: 'tasks: [hold]',
      script: (req) => {
        if (isEventTurn(req)) {
          return reply('Report');
        }
        if (afterTools(req)) {
          return reply(`Result: ${lastResult(req)}`);
        }
        return call('cancel_run', { run_id: personText(req).replace('cancel ', '') });
      },
    });
    await rig.boot();
    const { run } = await rig.api.run('hold');
    await until(async () => (await rig?.api.getRun(run.id))?.status === 'waiting');
    await rig.say(`cancel ${run.id}`);
    await rig.finished(1, 'hold');
    await rig.settled();
    await rig.say(`cancel ${run.id}`);
    await until(async () => ((await rig?.runs()) ?? []).length >= 3);
    await rig.settled();
    // No event turn reported the cancel a tool result gave.
    expect(await rig.posted()).not.toContain('Report');
    const ended = (await rig.runs()).filter(
      (r) => (r.result as { ended_by?: string } | null)?.ended_by === 'acting',
    );
    expect(ended).toHaveLength(1);
    const again = JSON.parse(rig.results().get('toolu_1')?.content ?? '{}') as Record<
      string,
      unknown
    >;
    expect(again).toEqual({
      run_id: run.id,
      task: 'hold',
      status: 'cancelled',
      note: 'It had already ended; nothing was cancelled.',
    });
  });
});

describe('list_tasks with acting', () => {
  it('says for each task whether run_task may start it, and why not', async () => {
    rig = new Rig({
      action: 'tasks: [quick, slow, "guard*"]',
      extensions: [chatInspect],
      script: userCalls(['list_tasks', {}]),
    });
    await rig.boot();
    await rig.api.pauseTask('slow');
    await rig.say('what can you start?');
    await rig.finished(1);
    const listed = JSON.parse(rig.results().get('toolu_1')?.content ?? '{}') as {
      tasks: { name: string; chat_may_start?: boolean; why_not?: string }[];
    };
    const by = new Map(listed.tasks.map((t) => [t.name, t]));
    expect(by.get('quick')).toMatchObject({ chat_may_start: true });
    expect(by.get('quick')?.why_not).toBeUndefined();
    expect(by.get('slow')).toMatchObject({
      chat_may_start: false,
      why_not: 'task "slow" is paused: a person can resume it with oa tasks resume slow',
    });
    expect(by.get('guarded')).toMatchObject({
      chat_may_start: false,
      why_not: 'task "guarded" sets chat: false: it is never started from chat',
    });
    expect(by.get('unlisted')).toMatchObject({
      chat_may_start: false,
      why_not: 'task "unlisted" is not one chat may start; a person can start it with oa run',
    });
    expect(by.get('assistant')).toMatchObject({ chat_may_start: false });
  });
});

describe('acting with compaction', () => {
  const CONTEXT =
    '{ debounce: 0s, context: { max_tokens: 4000, compact_at: 2000, keep_recent: 0, idle: never } }';
  const summary = (): LlmResponse => ({
    output: null,
    text: 'Summary.',
    usage: { input: 900, output: 60, cacheRead: 0, cacheWrite: 0 },
    stopReason: 'end',
  });
  const conversationId = async (): Promise<number> =>
    (await rig?.api.listConversations())?.[0]?.id ?? 0;

  it('does not report again a run whose tool result a compaction folded', async () => {
    let asked = false;
    rig = new Rig({
      chat: CONTEXT,
      types: ['task.quick.succeeded'],
      action: 'tasks: [quick]',
      extensions: [compaction],
      summarize: summary,
      script: (req) => {
        if (isEventTurn(req)) {
          return reply('Report');
        }
        if (afterTools(req)) {
          return reply(`Result: ${lastResult(req)}`);
        }
        if (!asked && personText(req) === 'run quick') {
          asked = true;
          return call('run_task', { task: 'quick' });
        }
        return reply('ok');
      },
    });
    await rig.boot();
    await rig.say('run quick');
    const [quick] = await rig.finished(1, 'quick');
    await rig.settled();
    const id = await conversationId();
    await rig.api.compactConversation(id);
    await rig.say('and now something else');
    await until(async () => ((await rig?.runs()) ?? []).length >= 3);
    await rig.settled();
    // The compaction folded the turn that gave the outcome out of the window.
    const conv = (await rig.api.getConversation(id)).conversation;
    expect(conv.summary).toBe('Summary.');
    const { entries } = await rig.api.getConversationEntries(id, { limit: 500 });
    const result = entries.find((e) => e.kind === 'tool_result');
    expect(result?.id).toBeLessThanOrEqual(conv.summary_upto ?? 0);
    const calls = rig.model.converses.length;
    const summaries = rig.model.requests.length;
    // acting's beforeTurn ends the event turn before compaction's: no summary is paid for.
    await rig.api.compactConversation(id);
    // The same run's outcome again, as an event turn would get it.
    await rig.api.emit({
      type: 'task.quick.succeeded',
      source: 'task:quick',
      payload: { run_id: quick?.id ?? '', task: 'quick', result: 'hi' },
    });
    await until(async () => ((await rig?.runs()) ?? []).length >= 4);
    await rig.settled();
    const last = (await rig.runs()).at(-1);
    expect(last?.result).toMatchObject({ reply: null, ended_by: 'acting' });
    expect(rig.model.converses).toHaveLength(calls);
    expect(rig.model.requests).toHaveLength(summaries);
    expect((await rig.api.getConversation(id)).conversation.compact_requested_at).not.toBeNull();
    expect(await rig.posted()).not.toContain('Report');
  });

  it('compacts in an event turn, and counts the turn by kind', async () => {
    rig = new Rig({
      chat: CONTEXT,
      types: ['ops.alert'],
      extensions: [compaction],
      summarize: summary,
      script: userCalls(),
    });
    await rig.boot();
    await rig.say(`hello ${'filler '.repeat(600)}`);
    await rig.finished(1);
    await rig.settled();
    await rig.api.compactConversation(await conversationId());
    await rig.api.emit({ type: 'ops.alert', source: 'api', payload: { disk: 'full' } });
    await rig.finished(2);
    await rig.settled();
    const report = (await rig.runs())[1];
    const { inputs } = await rig.api.getRunInputs(report?.id ?? '');
    expect(inputs.map((i) => i.name)).toEqual(['summary:requested', 'reply:1']);
    expect(await rig.posted()).toContain('Report: ops.alert');
    const metrics = await rig.api.metrics();
    expect(metrics).toContain('oa_chat_turns_total{task="assistant",kind="event"} 1');
    expect(metrics).toContain('oa_chat_turns_total{task="assistant",kind="user"} 1');
  });

  it('makes one summary call in a turn that run_task parked, every input under its own name', async () => {
    let asked = false;
    rig = new Rig({
      chat: CONTEXT,
      action: 'tasks: [slower]',
      tasks: `  - name: slower
    trigger: { kind: manual }
    action: { kind: shell, cmd: [sleep, "3"] }
`,
      extensions: [compaction],
      summarize: summary,
      script: (req) => {
        if (afterTools(req)) {
          return reply(`Result: ${lastResult(req)}`);
        }
        if (!asked && personText(req) === 'run slower') {
          asked = true;
          return call('run_task', { task: 'slower' });
        }
        return reply('ok');
      },
    });
    await rig.boot();
    await rig.say(`hello ${'filler '.repeat(600)}`);
    await rig.finished(1);
    await rig.settled();
    const id = await conversationId();
    await rig.api.compactConversation(id);
    await rig.say('run slower');
    // While run_task waits for the run, someone asks for another compaction.
    await until(async () => (await rig?.runs('slower'))?.length === 1);
    await rig.api.compactConversation(id);
    await rig.finished(2);
    await rig.settled();
    const turn = (await rig.runs())[1];
    const { inputs } = await rig.api.getRunInputs(turn?.id ?? '');
    expect(inputs.map((i) => i.name)).toEqual(['summary:requested', 'reply:1', 'reply:2']);
    expect(rig.model.requests).toHaveLength(1);
    // The request made meanwhile stays for the next turn.
    expect((await rig.api.getConversation(id)).conversation.compact_requested_at).not.toBeNull();
  });

  it('counts a refusal of an acting tool as a tool refusal', async () => {
    rig = new Rig({
      action: 'tasks: [quick]',
      script: userCalls(['run_task', { task: 'unlisted' }]),
    });
    await rig.boot();
    await rig.say('run unlisted');
    await rig.finished(1);
    const metrics = await rig.api.metrics();
    expect(metrics).toContain('oa_chat_refusals_total{task="assistant",reason="tool"} 1');
    expect(metrics).toContain(
      'oa_chat_tool_calls_total{task="assistant",tool="run_task",outcome="refused"} 1',
    );
  });
});
