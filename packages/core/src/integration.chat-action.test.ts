/**
 * The `chat` action on a real daemon (#315): a temporary SQLite file, the fake provider
 * scripted per request, the fake chat connector with `emit_sent`, driven through the API.
 * What is asserted is what an operator sees: the messages posted to the chat, the runs and
 * their results, the events, the ledger, and what the model was sent.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createChatRunner, type ChatRunnerOptions, type ChatStep } from './actions/chat.js';
import {
  callConnector,
  ChatToolError,
  defineChatTool,
  type ChatTool,
} from './actions/chat-tools.js';
import { ApiClient } from './api/client.js';
import { defaultRunners } from './core.js';
import { startDaemon, type Daemon } from './daemon.js';
import {
  fakeConverseResponse,
  fakeProviderFactory,
  type ConverseScript,
  type FakeProvider,
} from './llm/testing.js';
import type { ConverseRequest, ConverseResponse } from './llm/types.js';
import { createLogger } from './log.js';
import type { JsonValue, RunRecord } from './store/types.js';

const FIXTURES = new URL('../test/fixtures/', import.meta.url).pathname;
const API_KEY = 'sk-ant-test-0123456789-secret';
const TERMINAL = ['succeeded', 'failed', 'cancelled'];

interface RigOptions {
  /** `defaults.chat` as YAML flow. */
  chat?: string;
  /** The assistant task's action fields beyond kind and connector, as YAML flow entries. */
  action?: string;
  /** Extra task YAML (list items). */
  tasks?: string;
  emit?: string;
  retry?: string;
  /** The assistant task's `timeout`. */
  timeout?: string;
  script: ConverseScript;
  tools?: readonly ChatTool[];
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
  chat: ${o.chat ?? '{ debounce: 50ms }'}
connectors:
  - name: chat
    exec: [node, ${FIXTURES}fake-chat.ts]
    emits: [chat.reply, chat.sent]
    ops: [send, ask, typing]
    config: { emit_sent: true, delay_ms: 10, chat_id: "42", auto_reply: false }
`;

const tasksYaml = (o: RigOptions): string => `
tasks:
  - name: assistant
    trigger: { kind: event, type: chat.message }
    retry: ${o.retry ?? '{ attempts: 2, base: 0s }'}
${o.timeout === undefined ? '' : `    timeout: ${o.timeout}\n`}    action: { kind: chat, connector: chat, system: "You are the test assistant."${o.action === undefined ? '' : `, ${o.action}`} }
${o.emit === undefined ? '' : `    emit: ${o.emit}\n`}  - name: notify
    trigger: { kind: manual }
    action: { kind: connector, connector: chat, op: send, args: { text: "\${event.payload.text}" } }
${o.tasks ?? ''}`;

class Rig {
  dir = mkdtempSync(join(tmpdir(), 'oa-chat-'));
  daemon: Daemon | undefined;
  api!: ApiClient;
  model: FakeProvider;
  lines: string[] = [];
  private next = 100;

  constructor(readonly o: RigOptions) {
    writeFileSync(join(this.dir, 'agent.yaml'), agentYaml(o));
    writeFileSync(join(this.dir, 'tasks.yaml'), tasksYaml(o));
    writeFileSync(join(this.dir, 'keys.yaml'), `anthropic_api_key: "${API_KEY}"\n`, {
      mode: 0o600,
    });
    this.model = fakeProviderFactory(undefined, undefined, undefined, o.script);
  }

  async boot(onStep?: ChatRunnerOptions['onStep']): Promise<void> {
    this.daemon = await startDaemon({
      configFile: join(this.dir, 'agent.yaml'),
      llmFactories: { anthropic: this.model.factory },
      runners: {
        ...defaultRunners,
        chat: createChatRunner({ tools: () => this.o.tools ?? [], onStep }),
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
  async say(text: string): Promise<string> {
    this.next += 1;
    const res = await this.api.emit({
      type: 'chat.message',
      source: 'chat',
      dedup_key: `chat:message:42:${String(this.next)}`,
      payload: {
        text,
        message_id: this.next,
        chat_id: '42',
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

  async runs(): Promise<RunRecord[]> {
    return (await this.api.listRuns({ task: 'assistant', limit: 100 })).sort((a, b) =>
      a.created_at.localeCompare(b.created_at),
    );
  }

  /** Waits until `n` assistant runs have finished and the executor is idle. */
  async finished(n: number): Promise<RunRecord[]> {
    await until(
      async () => (await this.runs()).filter((r) => TERMINAL.includes(r.status)).length >= n,
    );
    await this.daemon?.core.executor.idle();
    return this.runs();
  }

  /** What was posted to the chat, in order, each message once. */
  async posted(): Promise<string[]> {
    return ((await this.api.getState('chat', 'sent'))?.value ?? []) as string[];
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

/** The JSON objects of the user turns the model was sent: people, the daemon, the context. */
function objects(req: ConverseRequest): Record<string, unknown>[] {
  return req.messages.flatMap((m) =>
    m.role === 'user'
      ? m.content.flatMap((p) =>
          p.type === 'text' ? [JSON.parse(p.text) as Record<string, unknown>] : [],
        )
      : [],
  );
}

const said = (req: ConverseRequest): unknown[] =>
  objects(req)
    .filter((o) => o.from === 'person')
    .map((o) => o.text);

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

const reply = (text: string): ConverseResponse => fakeConverseResponse({ text });

let rig: Rig | undefined;

afterEach(async () => {
  await rig?.dispose();
  rig = undefined;
});

describe('chat action: conversation', () => {
  it('answers the second message with the first in the model input', async () => {
    rig = new Rig({ script: (req) => reply(`seen ${String(said(req).length)}`) });
    await rig.boot();
    await rig.say('hello');
    await rig.finished(1);
    await rig.say('and now?');
    const runs = await rig.finished(2);

    expect(runs.map((r) => r.status)).toEqual(['succeeded', 'succeeded']);
    expect(rig.model.converses).toHaveLength(2);
    const second = rig.model.converses[1]?.req;
    expect(second === undefined ? [] : said(second)).toEqual(['hello', 'and now?']);
    // The first reply is the assistant's own turn in between.
    expect(second?.messages.filter((m) => m.role === 'assistant').map((m) => m.text)).toEqual([
      'seen 1',
    ]);
    expect(await rig.posted()).toEqual(['seen 1', 'seen 2']);
    expect(runs[1]?.result).toMatchObject({
      reply: 'seen 2',
      tool_calls: [],
      conversation: { connector: 'chat', chat_id: '42' },
      usage: { calls: 1 },
    });
  });

  it('answers three quick messages with one model call; the other runs name the one that read them', async () => {
    rig = new Rig({ chat: '{ debounce: 400ms }', script: () => reply('one answer') });
    await rig.boot();
    await rig.say('one');
    await rig.say('two');
    await rig.say('three');
    const runs = await rig.finished(3);

    expect(rig.model.converses).toHaveLength(1);
    const req = rig.model.converses[0]?.req;
    expect(req === undefined ? [] : said(req)).toEqual(['one', 'two', 'three']);
    expect(await rig.posted()).toEqual(['one answer']);
    expect(runs.map((r) => r.status)).toEqual(['succeeded', 'succeeded', 'succeeded']);
    const [first, ...rest] = runs;
    for (const r of rest) {
      expect(r.result).toMatchObject({ reply: null, absorbed_by: first?.id, usage: { calls: 0 } });
    }
  });

  it('puts what another task posted to the chat in the next input, marked as the daemon', async () => {
    rig = new Rig({ script: () => reply('It failed because of the disk.') });
    await rig.boot();
    // A conversation reads the chat from its first message on.
    await rig.say('hi');
    await rig.finished(1);
    const { run } = await rig.api.run('notify', { payload: { text: 'Deploy failed' } });
    await until(async () => (await rig?.api.getRun(run.id))?.status === 'succeeded');
    await rig.say('why did that fail?');
    await rig.finished(2);

    const req = rig.model.converses[1]?.req;
    const objs = req === undefined ? [] : objects(req);
    expect(objs).toContainEqual(
      expect.objectContaining({ from: 'daemon', kind: 'message', text: 'Deploy failed' }),
    );
    expect(objs).toContainEqual(
      expect.objectContaining({ from: 'person', name: 'Miro', text: 'why did that fail?' }),
    );
    // The context note comes last before the turn: the time and no open questions.
    expect(objs.at(-1)).toMatchObject({ from: 'context', open_questions: [] });
    expect(req?.system[0]?.text).toMatch(/"from" field is set by the daemon/);
    expect(req?.system.at(-1)).toMatchObject({ text: 'You are the test assistant.', cache: true });
  });

  it('marks its emits with chat origin, its lifecycle events with none', async () => {
    rig = new Rig({
      script: () => reply('done'),
      emit: '[{ type: assistant.replied, payload: { text: "${result.reply}" } }]',
    });
    await rig.boot();
    await rig.say('hi');
    await rig.finished(1);
    const [emitted] = await rig.api.listEvents({ type: 'assistant.replied' });
    expect(emitted).toMatchObject({ origin: 'chat:assistant', payload: { text: 'done' } });
    const [life] = await rig.api.listEvents({ type: 'task.assistant.succeeded' });
    expect(life?.origin).toBeNull();
  });
});

/** A test-only tool whose effect is a message in the chat, sent under the call's dedup key. */
const effectTool = defineChatTool({
  name: 'effect',
  description: 'Does the one thing.',
  input: z.strictObject({ n: z.number() }),
  async execute(input, ctx) {
    const clients = ctx.action.connectors;
    if (clients === undefined) {
      throw new Error('no connectors');
    }
    await callConnector(
      clients,
      'chat',
      'send',
      { text: `effect ${String(input.n)}`, chat_id: '42', ref: ctx.dedupKey },
      { signal: ctx.action.signal },
    );
    return { ok: true, repeat: ctx.repeat };
  },
});

/** One tool call, then the final reply: the same answer to the same request, however often asked. */
const toolScript = (req: ConverseRequest): ConverseResponse =>
  afterTools(req)
    ? reply('All done.')
    : fakeConverseResponse({
        text: 'Looking into it.',
        toolCalls: [{ id: 'toolu_1', name: 'effect', input: { n: 1 } }],
      });

describe('chat action: tool loop', () => {
  it('sends the text before a tool call at once, runs the tool, then the final reply', async () => {
    rig = new Rig({ script: toolScript, tools: [effectTool] });
    await rig.boot();
    await rig.say('do it');
    const [run] = await rig.finished(1);

    expect(await rig.posted()).toEqual(['Looking into it.', 'effect 1', 'All done.']);
    expect(run?.result).toMatchObject({
      reply: 'All done.',
      tool_calls: [{ id: 'toolu_1', name: 'effect', error: false }],
      usage: { calls: 2 },
    });
    const [first, second] = rig.model.converses.map((c) => c.req);
    expect(first?.tools.map((t) => t.name)).toEqual(['effect']);
    expect(second?.tools).toEqual(first?.tools);
    const ledger = await rig.api.getRunLedger(run?.id ?? '');
    expect(ledger.entries.map((e) => e.task)).toEqual(['assistant', 'assistant']);
  });

  it('returns a refused or invalid call to the model as an error and goes on', async () => {
    const refuses = defineChatTool({
      name: 'refuses',
      description: 'Always says no.',
      input: z.strictObject({}),
      execute: () => Promise.reject(new ChatToolError('not allowed here')),
    });
    rig = new Rig({
      tools: [refuses, effectTool],
      script: (req) =>
        afterTools(req)
          ? reply('Could not.')
          : fakeConverseResponse({
              toolCalls: [
                { id: 'toolu_a', name: 'refuses', input: {} },
                { id: 'toolu_b', name: 'effect', input: { n: 'x' } },
                { id: 'toolu_c', name: 'nope', input: {} },
              ],
            }),
    });
    await rig.boot();
    await rig.say('try');
    const [run] = await rig.finished(1);
    expect(run?.status).toBe('succeeded');
    const results = rig.model.converses[1]?.req.messages.flatMap((m) =>
      m.role === 'user' ? m.content.filter((p) => p.type === 'tool_result') : [],
    );
    expect(results).toEqual([
      { type: 'tool_result', toolCallId: 'toolu_a', content: 'not allowed here', isError: true },
      expect.objectContaining({
        toolCallId: 'toolu_b',
        isError: true,
        content: expect.stringMatching(/^invalid input: n:/) as string,
      }),
      { type: 'tool_result', toolCallId: 'toolu_c', content: 'unknown tool "nope"', isError: true },
    ]);
    expect(await rig.posted()).toEqual(['Could not.']);
  });

  it('ends the loop at max_tool_calls: the rest is not run and the closing call has no tools', async () => {
    rig = new Rig({
      action: 'max_tool_calls: 1',
      tools: [effectTool],
      script: (req) =>
        req.toolChoice === 'none'
          ? reply('Stopping here.')
          : fakeConverseResponse({
              toolCalls: [
                { id: 'toolu_1', name: 'effect', input: { n: 1 } },
                { id: 'toolu_2', name: 'effect', input: { n: 2 } },
              ],
            }),
    });
    await rig.boot();
    await rig.say('do two');
    const [run] = await rig.finished(1);
    expect(await rig.posted()).toEqual(['effect 1', 'Stopping here.']);
    const closing = rig.model.converses[1]?.req;
    expect(closing?.toolChoice).toBe('none');
    expect(closing?.tools.map((t) => t.name)).toEqual(['effect']);
    expect(closing === undefined ? [] : objects(closing).at(-1)).toMatchObject({
      from: 'context',
      note: expect.stringMatching(/limit of 1 tool calls/) as string,
    });
    expect(run?.result).toMatchObject({ tool_calls: [{ id: 'toolu_1', error: false }] });
  });

  it('parks through a tool, keeps the conversation, and reads a message sent meanwhile in the same turn', async () => {
    const waitTool = defineChatTool({
      name: 'wait_go',
      description: 'Waits for go.',
      input: z.strictObject({}),
      execute: (_input, ctx) => {
        if (ctx.resumed !== undefined) {
          return Promise.resolve({ outcome: ctx.resumed.outcome, data: ctx.resumed.data });
        }
        return ctx.park(
          { type: 'test.go', timeoutMs: 60_000, on_timeout: 'fail' },
          { phase: 'go' },
        );
      },
    });
    rig = new Rig({
      tools: [waitTool],
      script: (req) =>
        afterTools(req) || said(req).length > 1
          ? reply(`Heard: ${said(req).join(' + ')}`)
          : fakeConverseResponse({ toolCalls: [{ id: 'toolu_w', name: 'wait_go', input: {} }] }),
    });
    await rig.boot();
    await rig.say('start');
    await until(async () => (await rig?.runs())?.[0]?.status === 'waiting');
    await rig.say('also this');
    // The second run finds the conversation held and parks behind the first.
    await until(async () => (await rig?.runs())?.[1]?.status === 'waiting');
    await rig.api.emit({ type: 'test.go', source: 'api', payload: {} });
    const runs = await rig.finished(2);

    expect(rig.model.converses).toHaveLength(2);
    const second = rig.model.converses[1]?.req;
    expect(second === undefined ? [] : said(second)).toEqual(['start', 'also this']);
    expect(await rig.posted()).toEqual(['Heard: start + also this']);
    expect(runs[0]?.result).toMatchObject({ tool_calls: [{ name: 'wait_go', error: false }] });
    expect(runs[1]?.result).toMatchObject({ absorbed_by: runs[0]?.id });
  });
});

describe('chat action: fixed messages', () => {
  it('sends the budget message without a model call when the very first call is refused', async () => {
    rig = new Rig({
      action: 'budget: { max_usd: 0.000001 }, messages: { budget: "Rozpočet je vyčerpán." }',
      script: () => reply('never'),
    });
    await rig.boot();
    await rig.say('hello');
    const [run] = await rig.finished(1);
    expect(rig.model.converses).toHaveLength(0);
    expect(await rig.posted()).toEqual(['Rozpočet je vyčerpán.']);
    expect(run?.status).toBe('failed');
    expect(run?.error).toMatch(/budget/);
    expect((await rig.api.getRunLedger(run?.id ?? '')).entries).toEqual([]);
    // The conversation is free: the next message gets its own turn (and the same message).
    await rig.say('again');
    const runs = await rig.finished(2);
    expect(runs[1]?.status).toBe('failed');
    expect(await rig.posted()).toEqual(['Rozpočet je vyčerpán.', 'Rozpočet je vyčerpán.']);
  });

  it("refuses the call over the task's daily budget the same way", async () => {
    rig = new Rig({
      chat: '{ debounce: 0s, budget: { daily_usd: 0.000001 } }',
      script: () => reply('never'),
    });
    await rig.boot();
    await rig.say('hello');
    const [run] = await rig.finished(1);
    expect(rig.model.converses).toHaveLength(0);
    expect(await rig.posted()).toEqual([
      'I cannot answer right now: the budget for the assistant is used up.',
    ]);
    expect(run?.error).toMatch(/daily/);
  });

  it('sends the failure message once, after the last attempt', async () => {
    rig = new Rig({
      script: () => {
        throw new Error('upstream is down');
      },
    });
    await rig.boot();
    await rig.say('hello');
    const [run] = await rig.finished(1);
    expect(run).toMatchObject({ status: 'failed', attempt: 2 });
    expect(rig.model.converses).toHaveLength(2);
    expect(await rig.posted()).toEqual([
      'Sorry, something went wrong and I could not answer. Please try again later.',
    ]);
  });

  it('sends the failure message when the last attempt times out', async () => {
    rig = new Rig({
      timeout: '500ms',
      // A provider that answers too late; like the real adapter, it stops when the run's signal does.
      script: (req) =>
        new Promise((resolve, reject) => {
          const t = setTimeout(() => {
            resolve(reply('too late'));
          }, 3000);
          req.signal.addEventListener('abort', () => {
            clearTimeout(t);
            reject(req.signal.reason as Error);
          });
        }),
    });
    await rig.boot();
    await rig.say('hello');
    const [run] = await rig.finished(1);
    expect(run).toMatchObject({ status: 'failed', attempt: 2 });
    expect(run?.error).toMatch(/timed out/);
    expect(await rig.posted()).toEqual([
      'Sorry, something went wrong and I could not answer. Please try again later.',
    ]);
    // The conversation is free again.
    const conv = rig.daemon?.core.store.conversations.find({ connector: 'chat', chat_id: '42' });
    expect(conv?.held_by).toBeNull();
  });

  it('sends the refusal message when the model refuses, and the run succeeds', async () => {
    rig = new Rig({
      script: () => fakeConverseResponse({ text: '', stopReason: 'refusal' }),
      action: 'messages: { refusal: "No." }',
    });
    await rig.boot();
    await rig.say('something bad');
    const [run] = await rig.finished(1);
    expect(run).toMatchObject({ status: 'succeeded', result: { reply: 'No.' } });
    expect(await rig.posted()).toEqual(['No.']);
  });
});

describe('chat action: configuration', () => {
  it('applies a reloaded defaults.chat to the next turn and keeps it on an invalid reload', async () => {
    rig = new Rig({ script: () => reply('ok') });
    await rig.boot();
    await rig.say('one');
    await rig.finished(1);
    const agent = join(rig.dir, 'agent.yaml');
    writeFileSync(
      agent,
      readFileSync(agent, 'utf8').replace(
        'chat: { debounce: 50ms }',
        'chat: { debounce: 50ms, model: claude-opus-5, effort: high }',
      ),
    );
    expect((await rig.api.reload()).ok).toBe(true);
    await rig.say('two');
    await rig.finished(2);
    writeFileSync(join(rig.dir, 'tasks.yaml'), tasksYaml({ ...rig.o, retry: '{ attempts: 1 }' }));
    const refused = await rig.api.reload();
    expect(refused.ok).toBe(false);
    expect(JSON.stringify(refused.files)).toMatch(/retry.attempts of at least 2/);
    await rig.say('three');
    await rig.finished(3);
    expect(rig.model.converses.map((c) => [c.req.model, c.req.effort])).toEqual([
      ['claude-sonnet-5', 'low'],
      ['claude-opus-5', 'high'],
      ['claude-opus-5', 'high'],
    ]);
  });

  it('keeps the api key out of entries, events and logs', async () => {
    rig = new Rig({ script: toolScript, tools: [effectTool] });
    await rig.boot();
    await rig.say('hello');
    await rig.finished(1);
    const store = rig.daemon?.core.store;
    const conv = store?.conversations.find({ connector: 'chat', chat_id: '42' });
    const entries = conv === undefined ? [] : (store?.conversations.entries(conv.id) ?? []);
    expect(entries.length).toBeGreaterThan(4);
    const events = await rig.api.listEvents({ limit: 1000 });
    for (const blob of [JSON.stringify(entries), JSON.stringify(events), rig.lines.join('\n')]) {
      expect(blob).not.toContain(API_KEY);
    }
  });
});

/**
 * Stopping the daemon after each step of a turn and starting it again finishes the turn
 * with every effect once: each message in the chat once, the tool's effect once. The steps
 * are those a full turn goes through, recorded first, so a new step is covered without
 * touching this test.
 */
describe('chat action: a stop after every step', () => {
  const recordSteps = async (): Promise<[ChatStep, number][]> => {
    const steps: [ChatStep, number][] = [];
    const seen = new Map<ChatStep, number>();
    rig = new Rig({ script: toolScript, tools: [effectTool] });
    await rig.boot((step) => {
      const n = (seen.get(step) ?? 0) + 1;
      seen.set(step, n);
      steps.push([step, n]);
    });
    await rig.say('do it');
    await rig.finished(1);
    expect(await rig.posted()).toEqual(['Looking into it.', 'effect 1', 'All done.']);
    await rig.dispose();
    rig = undefined;
    return steps;
  };

  it('covers every step of a turn with a tool call', async () => {
    const steps = await recordSteps();
    expect(steps.map(([s]) => s)).toEqual(
      expect.arrayContaining([...new Set(steps.map(([s]) => s))]),
    );
    expect(new Set(steps.map(([s]) => s))).toEqual(
      new Set([
        'acquired',
        'debounced',
        'caught_up',
        'framed',
        'responded',
        'recorded',
        'sent',
        'tool_started',
        'tool_done',
        'tool_recorded',
      ]),
    );
    for (const [step, n] of steps) {
      const r = new Rig({ script: toolScript, tools: [effectTool] });
      rig = r;
      let armed = true;
      const seen = new Map<ChatStep, number>();
      let stopping: Promise<void> | undefined;
      await r.boot(async (s, ctx) => {
        const k = (seen.get(s) ?? 0) + 1;
        seen.set(s, k);
        if (armed && s === step && k === n) {
          armed = false;
          stopping = r.daemon?.stop();
          // What a stop does to a runner in flight: its signal aborts.
          await new Promise((_, reject) => {
            ctx.signal.addEventListener('abort', () => {
              reject(ctx.signal.reason as Error);
            });
          });
        }
      });
      const id = await r.say('do it');
      await until(() => stopping !== undefined);
      await stopping;
      r.daemon = undefined;
      await r.boot();
      const [run] = await r.finished(1);
      const where = `stopped after ${step} #${String(n)}`;
      expect([run?.status, run?.error], where).toEqual(['succeeded', null]);
      expect(run?.event_id, where).toBe(id);
      expect(await r.posted(), where).toEqual(['Looking into it.', 'effect 1', 'All done.']);
      expect(run?.result, where).toMatchObject({
        reply: 'All done.',
        tool_calls: [{ id: 'toolu_1', name: 'effect', error: false }],
      });
      await r.dispose();
      rig = undefined;
    }
  }, 240_000);
});

// Keeps the type import used when the file is trimmed.
export type { JsonValue };
