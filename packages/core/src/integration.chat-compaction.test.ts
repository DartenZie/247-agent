/**
 * Compaction, the conversation API and chat metrics (#316) on a real daemon: a temporary
 * SQLite file, the fake provider (its `converse` scripted per request, its `complete`
 * answering the summary calls), the fake chat connector with `emit_sent`, driven through the
 * API. What is asserted is what an operator sees: the chat, the runs, the ledger, the
 * conversation routes, the metrics and what the model was sent.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createChatRunner } from './actions/chat.js';
import { compaction, SUMMARY_PROMPT } from './actions/chat-compaction.js';
import type { ChatExtension } from './actions/chat-extension.js';
import { chatMemory } from './actions/chat-memory.js';
import { ChatToolError, defineChatTool } from './actions/chat-tools.js';
import { summaryBlock } from './actions/chat-window.js';
import { ApiClient, ApiError } from './api/client.js';
import { defaultRunners } from './core.js';
import { startDaemon, type Daemon } from './daemon.js';
import { fakeConverseResponse, fakeProviderFactory, type FakeProvider } from './llm/testing.js';
import type { ConverseRequest, ConverseResponse, LlmRequest, LlmResponse } from './llm/types.js';
import { createLogger } from './log.js';
import type { RunRecord } from './store/types.js';

const FIXTURES = new URL('../test/fixtures/', import.meta.url).pathname;
const API_KEY = 'sk-ant-test-0123456789-secret';
const DEPLOY_TOKEN = 'dpl-0123456789-TOKEN';
const TERMINAL = ['succeeded', 'failed', 'cancelled'];

interface RigOptions {
  /** `defaults.chat` as YAML flow. */
  chat?: string;
  /** The assistant task's action fields beyond kind and connector, as YAML flow entries. */
  action?: string;
  converse: (req: ConverseRequest) => ConverseResponse | Promise<ConverseResponse>;
  /** Answers the summary calls; a plain summary by default. */
  summarize?: (req: LlmRequest) => LlmResponse | Promise<LlmResponse>;
  extensions?: readonly ChatExtension[];
}

/** A window of 4000: a compaction by size folds at least a quarter of it (1000). */
const CHAT =
  '{ debounce: 50ms, context: { max_tokens: 4000, compact_at: 2000, keep_recent: 1000, idle: never } }';

class Rig {
  dir = mkdtempSync(join(tmpdir(), 'oa-compact-'));
  daemon: Daemon | undefined;
  api!: ApiClient;
  model: FakeProvider;
  lines: string[] = [];
  private next = 100;

  constructor(readonly o: RigOptions) {
    writeFileSync(
      join(this.dir, 'agent.yaml'),
      `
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
  chat: ${o.chat ?? CHAT}
connectors:
  - name: chat
    exec: [node, ${FIXTURES}fake-chat.ts]
    emits: [chat.reply, chat.sent]
    ops: [send, ask, typing]
    config: { emit_sent: true, delay_ms: 10, chat_id: "42", auto_reply: false }
`,
    );
    writeFileSync(
      join(this.dir, 'tasks.yaml'),
      `
tasks:
  - name: assistant
    trigger: { kind: event, type: chat.message }
    retry: { attempts: 2, base: 0s }
    action: { kind: chat, connector: chat, system: "You are the test assistant."${o.action === undefined ? '' : `, ${o.action}`} }
  - name: deploy
    trigger: { kind: manual }
    action: { kind: shell, cmd: [echo, "\${secrets.deploy_token}"] }
  - name: question
    trigger: { kind: manual }
    action:
      kind: connector
      connector: chat
      op: ask
      args: { text: "\${event.payload.text}", ref: q1, options: [Yes, No] }
`,
    );
    writeFileSync(
      join(this.dir, 'keys.yaml'),
      `anthropic_api_key: "${API_KEY}"\ndeploy_token: "${DEPLOY_TOKEN}"\n`,
      { mode: 0o600 },
    );
    let n = 0;
    this.model = fakeProviderFactory(
      o.summarize ??
        (() => {
          n += 1;
          return summary(`Summary ${String(n)}.`);
        }),
      undefined,
      undefined,
      o.converse,
    );
  }

  async boot(): Promise<void> {
    this.daemon = await startDaemon({
      configFile: join(this.dir, 'agent.yaml'),
      llmFactories: { anthropic: this.model.factory },
      runners: {
        ...defaultRunners,
        chat: createChatRunner({ extensions: [compaction, ...(this.o.extensions ?? [])] }),
      },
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

  async say(text: string): Promise<void> {
    this.next += 1;
    await this.api.emit({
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
  }

  async runs(): Promise<RunRecord[]> {
    return (await this.api.listRuns({ task: 'assistant', limit: 100 })).sort((a, b) =>
      a.created_at.localeCompare(b.created_at),
    );
  }

  /** Says `text` and waits until its run (the `n`-th) has finished. */
  async turn(text: string, n: number): Promise<RunRecord> {
    await this.say(text);
    await until(
      async () => (await this.runs()).filter((r) => TERMINAL.includes(r.status)).length >= n,
    );
    await this.daemon?.core.executor.idle();
    const run = (await this.runs())[n - 1];
    if (run === undefined) {
      throw new Error(`no run ${String(n)}`);
    }
    return run;
  }

  async posted(): Promise<string[]> {
    return ((await this.api.getState('chat', 'sent'))?.value ?? []) as string[];
  }

  logged(msg: string): Record<string, unknown>[] {
    return this.lines
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((l) => l.msg === msg);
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

const summary = (text: string): LlmResponse => ({
  output: null,
  text,
  usage: { input: 900, output: 60, cacheRead: 0, cacheWrite: 0 },
  stopReason: 'end',
});

/** A reply whose call reports `input` tokens: past `compact_at` (2000) by default. */
const reply = (text: string, input = 3000): ConverseResponse =>
  fakeConverseResponse({ text, usage: { input, output: 10, cacheRead: 0, cacheWrite: 0 } });

/** A message long enough to be worth folding (about 1400 estimated tokens). */
const long = (label: string): string => `${label} ${'filler '.repeat(600)}`;

/** What the people said, as the model was sent it. */
const said = (req: ConverseRequest): string[] =>
  req.messages.flatMap((m) =>
    m.role === 'user'
      ? m.content.flatMap((p) => {
          if (p.type !== 'text') {
            return [];
          }
          const o = JSON.parse(p.text) as Record<string, unknown>;
          return o.from === 'person' ? [String(o.text).split(' ')[0] ?? ''] : [];
        })
      : [],
  );

const systemText = (req: ConverseRequest): string => req.system.map((b) => b.text).join('\n');

const plain = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

let rig: Rig | undefined;

afterEach(async () => {
  await rig?.dispose();
  rig = undefined;
});

describe('compaction', () => {
  it('folds the old entries once the input passed compact_at; later inputs carry the summary, the transcript keeps all', async () => {
    rig = new Rig({ converse: (req) => reply(`seen ${said(req).join(',')}`) });
    await rig.boot();
    await rig.turn(long('alpha'), 1);
    // alpha and its answer are all the conversation holds: nothing can go while keep_recent stays.
    expect(rig.model.requests).toHaveLength(0);
    expect(rig.logged('chat.compaction_skipped')[0]).toMatchObject({ reason: 'size' });
    // The last input passed compact_at: the next turn compacts before its call, on its own budget.
    const second = await rig.turn(long('bravo'), 2);
    expect(rig.model.requests).toHaveLength(1);
    await rig.turn('charlie', 3);

    expect((await rig.runs()).map((r) => r.status)).toEqual([
      'succeeded',
      'succeeded',
      'succeeded',
    ]);
    expect(await rig.posted()).toEqual(['seen alpha', 'seen bravo', 'seen bravo,charlie']);
    const later = rig.model.converses[1]?.req;
    expect(later?.system.at(-1)?.text).toBe(summaryBlock('Summary 1.'));
    // The first call after it was still past compact_at: worth a warning, not a second call.
    expect(rig.logged('chat.compaction_insufficient')[0]).toMatchObject({
      input_tokens: 3000,
      compact_at: 2000,
      keep_recent: 1000,
      max_tokens: 4000,
    });

    // The summary call: the built-in prompt, the folded entries as data, the summary model.
    const call = rig.model.requests[0]?.req;
    expect(call?.model).toBe('claude-haiku-4-5');
    expect(call?.system).toBe(SUMMARY_PROMPT);
    expect(call?.effort).toBeUndefined(); // Haiku 4.5 takes no effort
    const doc = JSON.parse(call?.input ?? '{}') as {
      previous_summary: unknown;
      entries: { from: string; text: string }[];
    };
    expect(doc.previous_summary).toBeNull();
    expect(doc.entries.map((e) => [e.from, e.text.split(' ')[0]])).toEqual([
      ['person', 'alpha'],
      ['assistant', 'seen'],
    ]);

    // In the ledger under the chat task and the turn that made it.
    const ledger = await rig.api.getRunLedger(second.id);
    expect(ledger.entries.map((e) => [e.task, e.model])).toEqual([
      ['assistant', 'claude-haiku-4-5'],
      ['assistant', 'claude-sonnet-5'],
    ]);

    // The routes: the conversation with its summary, and every entry, the folded ones too.
    const [conv] = await rig.api.listConversations();
    expect(conv).toMatchObject({ connector: 'chat', chat_id: '42', summary: 'Summary 1.' });
    const shown = await rig.api.getConversation(conv?.id ?? 0);
    expect(shown.conversation.summary_upto).toBeGreaterThan(0);
    expect(shown.notes_namespace).toBe(`chat_notes_${String(conv?.id)}`);
    const { entries } = await rig.api.getConversationEntries(conv?.id ?? 0);
    expect(entries.filter((e) => e.role === 'user').map((e) => e.text?.split(' ')[0])).toEqual([
      'alpha',
      'bravo',
      'charlie',
    ]);
    expect(rig.logged('chat.compacted')).toHaveLength(1);
    expect(await rig.api.metrics()).toContain(
      'oa_chat_compactions_total{task="assistant",outcome="ok"} 1',
    );
  });

  it('never fails the turn when the summary call fails, and tries again on the next turn only', async () => {
    let calls = 0;
    rig = new Rig({
      converse: (req) => reply(`seen ${said(req).join(',')}`),
      summarize: () => {
        calls += 1;
        if (calls === 1) {
          throw new Error('the summary model is down');
        }
        return summary('Alpha came first.');
      },
    });
    await rig.boot();
    await rig.turn(long('alpha'), 1);
    const failed = await rig.turn(long('bravo'), 2);
    expect(failed.status).toBe('succeeded');
    expect(await rig.posted()).toEqual(['seen alpha', 'seen alpha,bravo']);
    expect((await rig.api.listConversations())[0]?.summary).toBeNull();
    // One summary call per turn: the reply's own size check did not pay for it again.
    expect(calls).toBe(1);
    expect(rig.logged('chat.compaction_failed')).toHaveLength(1);
    expect(rig.logged('chat.compaction_failed')[0]).toMatchObject({
      reason: 'size',
      outcome: 'failed',
    });

    await rig.turn('charlie', 3);
    expect(calls).toBe(2);
    expect((await rig.api.listConversations())[0]?.summary).toBe('Alpha came first.');
    const metrics = await rig.api.metrics();
    expect(metrics).toContain('oa_chat_compactions_total{task="assistant",outcome="failed"} 1');
    expect(metrics).toContain('oa_chat_compactions_total{task="assistant",outcome="ok"} 1');
  });

  it('counts a budget refusal of the summary as a failed compaction; the next turn retries it on its own budget', async () => {
    // A reply costs $0.545 of the turn's $0.55: after it, the summary's worst case does not fit.
    rig = new Rig({
      converse: (req) => reply(long(`seen-${said(req).join(',')}`), 272_500),
      action: 'budget: { max_usd: 0.55 }',
    });
    await rig.boot();
    await rig.turn(long('alpha'), 1);
    // Before the reply nothing is worth folding (bravo is short); after it, alpha can go.
    const second = await rig.turn('bravo', 2);
    expect(second.status).toBe('succeeded');
    expect(await rig.posted()).toHaveLength(2);
    expect(rig.model.requests).toHaveLength(0);
    expect(rig.logged('chat.compaction_failed')[0]).toMatchObject({
      reason: 'size',
      outcome: 'budget',
    });
    expect(await rig.api.metrics()).toContain(
      'oa_chat_compactions_total{task="assistant",outcome="budget"} 1',
    );
    // Refused before it was sent: not shown as a call the model received.
    expect((await rig.api.getRunInputs(second.id)).inputs.map((i) => i.name)).toEqual(['reply:1']);

    const third = await rig.turn('charlie', 3);
    expect(third.status).toBe('succeeded');
    expect(rig.model.requests).toHaveLength(1);
    expect(rig.logged('chat.compacted')[0]).toMatchObject({ reason: 'size' });
    expect((await rig.api.getRunInputs(third.id)).inputs.map((i) => i.name)).toEqual([
      'summary:size',
      'reply:1',
    ]);
  });

  it('compacts at the start of a turn that follows a pause longer than idle', async () => {
    rig = new Rig({
      chat: '{ debounce: 50ms, context: { max_tokens: 500000, compact_at: 200000, keep_recent: 0, idle: 300ms } }',
      converse: (req) => reply(`seen ${said(req).join(',')}`, 100),
    });
    await rig.boot();
    await rig.turn(long('alpha'), 1);
    await new Promise((r) => setTimeout(r, 400));
    await rig.turn('bravo', 2);
    // The summary came before the turn's model call, which no longer reads alpha.
    expect(rig.model.requests).toHaveLength(1);
    const second = rig.model.converses[1]?.req;
    expect(second === undefined ? [] : said(second)).toEqual(['bravo']);
    expect(second === undefined ? '' : systemText(second)).toContain('Summary 1.');
    expect(rig.logged('chat.compacted')[0]).toMatchObject({ reason: 'idle' });
  });
});

describe('open questions', () => {
  it('stays in the tail after a compaction folded the question', async () => {
    rig = new Rig({ converse: (req) => reply(`seen ${said(req).join(',')}`) });
    await rig.boot();
    await rig.turn(long('alpha'), 1);
    await rig.api.run('question', { payload: { text: long('Deploy?') } });
    await until(
      async () =>
        (await rig?.api.listRuns({ task: 'question' }))?.every((r) => r.status === 'succeeded') ===
        true,
    );
    await rig.turn(long('bravo'), 2);
    expect(rig.logged('chat.compacted')).toHaveLength(1);
    const id = (await rig.api.listConversations())[0]?.id ?? 0;
    const { entries } = await rig.api.getConversationEntries(id);
    const question = entries.find((e) => e.role === 'daemon' && e.kind === 'sent');
    const upto = (await rig.api.getConversation(id)).conversation.summary_upto ?? 0;
    expect(question?.id).toBeLessThanOrEqual(upto);

    await rig.turn('charlie', 3);
    const last = rig.model.converses.at(-1)?.req;
    const tail = last?.messages
      .flatMap((m) => (m.role === 'user' ? m.content : []))
      .flatMap((p) => (p.type === 'text' ? [JSON.parse(p.text) as Record<string, unknown>] : []))
      .find((o) => o.from === 'context');
    const open = tail?.open_questions as { text: string; options: string[] }[] | undefined;
    expect(open).toHaveLength(1);
    expect(open?.[0]?.text.startsWith('Deploy?')).toBe(true);
    expect(open?.[0]?.options).toEqual(['Yes', 'No']);
    // Its text is not in the window: only the tail and the summary speak of it.
    expect(said(last ?? ({ messages: [] } as unknown as ConverseRequest))).not.toContain('Deploy?');
  });
});

describe('with the memory tools', () => {
  /** The text of every tool result the model was sent in `req`. */
  const results = (req: ConverseRequest | undefined): string[] =>
    (req?.messages ?? []).flatMap((m) =>
      m.role === 'user'
        ? m.content.flatMap((p) => (p.type === 'tool_result' ? [p.content] : []))
        : [],
    );

  it('search_history finds a message a compaction folded out of the window', async () => {
    let n = 0;
    rig = new Rig({
      converse: (req) => {
        n += 1;
        if (n === 3) {
          return fakeConverseResponse({
            toolCalls: [{ id: 's1', name: 'search_history', input: { query: 'alpha' } }],
          });
        }
        return reply(`seen ${said(req).join(',')}`, n === 4 ? 100 : 3000);
      },
      extensions: [chatMemory],
    });
    await rig.boot();
    await rig.turn(long('alpha'), 1);
    await rig.turn(long('bravo'), 2);
    expect(rig.logged('chat.compacted')).toHaveLength(1);
    const id = (await rig.api.listConversations())[0]?.id ?? 0;
    const { entries } = await rig.api.getConversationEntries(id);
    const alpha = entries.find((e) => e.text?.startsWith('alpha'));
    const upto = (await rig.api.getConversation(id)).conversation.summary_upto ?? 0;
    expect(alpha?.id).toBeLessThanOrEqual(upto);

    await rig.turn('where was alpha?', 3);
    const [asked, answered] = rig.model.converses.slice(-2).map((c) => c.req);
    // alpha is no longer in what the model reads, but the search reaches it.
    expect(said(asked ?? ({ messages: [] } as unknown as ConverseRequest))).not.toContain('alpha');
    const found = results(answered).join('\n');
    expect(found).toContain('alpha filler');
    expect(found).toContain('"from":"person"');
  });

  it('keeps the notes in the input after a compaction folded the turn that wrote them', async () => {
    let n = 0;
    rig = new Rig({
      converse: (req) => {
        n += 1;
        return n === 1
          ? fakeConverseResponse({
              toolCalls: [
                { id: 'r1', name: 'remember', input: { key: 'lang', note: 'Answer in Czech.' } },
              ],
            })
          : reply(`seen ${said(req).join(',')}`);
      },
      extensions: [chatMemory],
    });
    await rig.boot();
    await rig.turn(long('remember-czech'), 1);
    await rig.turn(long('bravo'), 2);
    expect(rig.logged('chat.compacted')).toHaveLength(1);
    await rig.turn('charlie', 3);
    const last = rig.model.converses.at(-1)?.req;
    // The turn that wrote the note is folded; the note and the summary are both shown.
    expect(said(last ?? ({ messages: [] } as unknown as ConverseRequest))).not.toContain(
      'remember-czech',
    );
    const system = last === undefined ? '' : systemText(last);
    expect(system).toContain('{"from":"notes","notes":{"lang":"Answer in Czech."}}');
    expect(last?.system.at(-1)?.text).toBe(summaryBlock('Summary 1.'));
  });
});

describe('the conversation API', () => {
  it('forces a compaction at the start of the next turn', async () => {
    rig = new Rig({
      chat: '{ debounce: 50ms, context: { max_tokens: 500000, compact_at: 200000, keep_recent: 0, idle: never } }',
      converse: (req) => reply(`seen ${said(req).join(',')}`, 100),
    });
    await rig.boot();
    await rig.turn('alpha', 1);
    const id = (await rig.api.listConversations())[0]?.id ?? 0;
    const asked = await rig.api.compactConversation(id);
    expect(asked.applies).toBe('next_turn');
    expect(asked.conversation.compact_requested_at).not.toBeNull();
    expect(rig.model.requests).toHaveLength(0);

    await rig.turn('bravo', 2);
    expect(rig.model.requests).toHaveLength(1);
    const second = rig.model.converses[1]?.req;
    expect(second === undefined ? [] : said(second)).toEqual(['bravo']);
    expect((await rig.api.getConversation(id)).conversation).toMatchObject({
      summary: 'Summary 1.',
      compact_requested_at: null,
    });
    await expect(rig.api.compactConversation(999)).rejects.toMatchObject({ status: 404 });
  });

  it('pays once for a failing requested compaction, and keeps a request made while one runs', async () => {
    let calls = 0;
    let release: (() => void) | undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let entered: (() => void) | undefined;
    const inCall = new Promise<void>((r) => {
      entered = r;
    });
    rig = new Rig({
      chat: '{ debounce: 50ms, context: { max_tokens: 500000, compact_at: 200000, keep_recent: 0, idle: never } }',
      converse: (req) => reply(`seen ${said(req).join(',')}`, 100),
      summarize: async () => {
        calls += 1;
        if (calls === 1) {
          throw new Error('the summary model is down');
        }
        entered?.();
        await gate;
        return summary('Alpha and bravo.');
      },
    });
    await rig.boot();
    await rig.turn('alpha', 1);
    const id = (await rig.api.listConversations())[0]?.id ?? 0;
    await rig.api.compactConversation(id);
    await rig.turn('bravo', 2);
    // It failed before the reply, and the reply did not try it again: one call, still asked.
    expect(calls).toBe(1);
    expect((await rig.api.getConversation(id)).conversation.compact_requested_at).not.toBeNull();

    // The next turn makes it; a request made while the summary call runs is not cleared by it.
    await rig.say('charlie');
    await inCall;
    await new Promise((r) => setTimeout(r, 5));
    const again = await rig.api.compactConversation(id);
    release?.();
    await until(async () => (await rig?.runs())?.[2]?.status === 'succeeded');
    await rig.daemon?.core.executor.idle();
    const conv = (await rig.api.getConversation(id)).conversation;
    expect(conv.summary).toBe('Alpha and bravo.');
    expect(conv.compact_requested_at).toBe(again.conversation.compact_requested_at);
  });

  it('refuses a reset while a turn holds the conversation; then starts the window afresh', async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let n = 0;
    rig = new Rig({
      converse: async (req) => {
        n += 1;
        if (n === 2) {
          await gate;
        }
        return reply(`seen ${said(req).join(',')}`, 100);
      },
    });
    await rig.boot();
    await rig.turn('alpha', 1);
    const id = (await rig.api.listConversations())[0]?.id ?? 0;
    await rig.say('bravo');
    await until(() => rig?.model.converses.length === 2);
    const refused = await rig.api.resetConversation(id).catch((err: unknown) => err);
    expect(refused).toBeInstanceOf(ApiError);
    expect(refused).toMatchObject({ status: 409 });
    release?.();
    await until(
      async () => (await rig?.runs())?.every((r) => TERMINAL.includes(r.status)) === true,
    );
    await rig.daemon?.core.executor.idle();

    const reset = await rig.api.resetConversation(id);
    expect(reset.conversation).toMatchObject({ summary: null, input_tokens: null });
    await rig.turn('charlie', 3);
    const third = rig.model.converses[2]?.req;
    expect(third === undefined ? [] : said(third)).toEqual(['charlie']);
    const { entries } = await rig.api.getConversationEntries(id);
    expect(entries.filter((e) => e.role === 'user').map((e) => e.text)).toEqual([
      'alpha',
      'bravo',
      'charlie',
    ]);
  });

  it('returns the exact input of every model call of a turn, kept after the entries go', async () => {
    const lookup = defineChatTool({
      name: 'lookup',
      description: 'Looks something up.',
      input: z.object({ q: z.string() }),
      execute: () => Promise.resolve(`found it: ${API_KEY}`),
    });
    const secretBlock: ChatExtension = {
      name: 'secret_block',
      system: () => [`The deploy token is ${DEPLOY_TOKEN}.`],
    };
    rig = new Rig({
      chat: '{ debounce: 50ms, context: { max_tokens: 4000, compact_at: 2000, keep_recent: 0, idle: never } }',
      converse: (req) => {
        const afterTool = req.messages.some(
          (m) => m.role === 'user' && m.content.some((p) => p.type === 'tool_result'),
        );
        return afterTool
          ? reply('done')
          : fakeConverseResponse({ toolCalls: [{ id: 'c1', name: 'lookup', input: { q: 'x' } }] });
      },
      extensions: [{ name: 'tools', tools: () => [lookup] }, secretBlock],
    });
    await rig.boot();
    const run = await rig.turn(long('alpha'), 1);
    const { inputs } = await rig.api.getRunInputs(run.id);
    expect(inputs.map((i) => i.name)).toEqual(['reply:1', 'reply:2', 'summary:size']);

    const sent = rig.model.converses.map((c) => c.req);
    const hide = (v: unknown): unknown =>
      JSON.parse(JSON.stringify(v).replaceAll(DEPLOY_TOKEN, '[secret:deploy_token]'));
    for (const [i, req] of sent.entries()) {
      const input = inputs[i]?.input;
      expect(input?.kind).toBe('converse');
      if (input?.kind !== 'converse') {
        continue;
      }
      expect(input.messages).toEqual(plain(req.messages));
      expect(input.system).toEqual(hide(plain(req.system)));
      expect(input.tools).toEqual(plain(req.tools));
      expect([input.model, input.max_tokens, input.tool_choice]).toEqual([
        req.model,
        req.maxTokens,
        req.toolChoice,
      ]);
    }
    const summaryCall = inputs[2]?.input;
    expect(summaryCall).toMatchObject({
      kind: 'call',
      model: 'claude-haiku-4-5',
      system: rig.model.requests[0]?.req.system,
      input: rig.model.requests[0]?.req.input,
    });
    expect(summaryCall).not.toHaveProperty('effort');
    // No secret is kept: the tool result was redacted in the entry, the block when stored.
    const stored = JSON.stringify(inputs);
    expect(stored).not.toContain(API_KEY);
    expect(stored).not.toContain(DEPLOY_TOKEN);

    // retention.conversations deletes the entries first; the inputs are the run's own.
    const store = rig.daemon?.core.store;
    store?.conversations.deleteEntriesBefore('2999-01-01T00:00:00.000Z', 5000);
    expect((await rig.api.getConversationEntries(1)).entries).toEqual([]);
    expect((await rig.api.getRunInputs(run.id)).inputs).toEqual(inputs);
    await expect(rig.api.getRunInputs('run_none')).rejects.toMatchObject({ status: 404 });
    // One call by name, picked on the daemon's side.
    expect((await rig.api.getRunInputs(run.id, { name: 'reply:2' })).inputs).toEqual([inputs[1]]);
    expect((await rig.api.getRunInputs(run.id, { name: 'reply:9' })).inputs).toEqual([]);
  });
});

describe('chat metrics', () => {
  it('counts turns by kind, tool calls by tool and outcome, refusals by reason, no ids', async () => {
    const refuse = defineChatTool({
      name: 'refuse',
      description: 'Always refuses.',
      input: z.object({}),
      execute: () => {
        throw new ChatToolError('not allowed here');
      },
    });
    let n = 0;
    rig = new Rig({
      converse: () => {
        n += 1;
        return n === 1
          ? fakeConverseResponse({
              toolCalls: [
                { id: 'c1', name: 'invented_tool_name_12345', input: {} },
                { id: 'c2', name: 'refuse', input: {} },
              ],
            })
          : reply('done', 100);
      },
      extensions: [{ name: 'tools', tools: () => [refuse] }],
    });
    await rig.boot();
    await rig.turn('hello', 1);
    const metrics = await rig.api.metrics();
    expect(metrics).toContain('oa_chat_turns_total{task="assistant",kind="user"} 1');
    expect(metrics).toContain(
      'oa_chat_tool_calls_total{task="assistant",tool="other",outcome="unknown"} 1',
    );
    expect(metrics).not.toContain('invented_tool_name_12345');
    expect(metrics).toContain(
      'oa_chat_tool_calls_total{task="assistant",tool="refuse",outcome="refused"} 1',
    );
    expect(metrics).toContain('oa_chat_refusals_total{task="assistant",reason="tool"} 1');
    const conv = (await rig.api.listConversations())[0];
    expect(metrics).not.toContain(`conversation="${String(conv?.id)}"`);
    expect(metrics).not.toContain('chat_id');
  });

  it('labels a name the turn does not offer as other, also when refused past max_tool_calls', async () => {
    const ok = defineChatTool({
      name: 'ok',
      description: 'Answers.',
      input: z.object({}),
      execute: () => Promise.resolve('ok'),
    });
    let n = 0;
    rig = new Rig({
      action: 'max_tool_calls: 1',
      converse: () => {
        n += 1;
        return n === 1
          ? fakeConverseResponse({
              toolCalls: [
                { id: 'c1', name: 'ok', input: {} },
                { id: 'c2', name: 'attacker_chosen_label_value_1', input: {} },
                { id: 'c3', name: 'ok', input: {} },
              ],
            })
          : reply('done', 100);
      },
      extensions: [{ name: 'tools', tools: () => [ok] }],
    });
    await rig.boot();
    await rig.turn('hello', 1);
    const metrics = await rig.api.metrics();
    expect(metrics).not.toContain('attacker_chosen_label_value_1');
    expect(metrics).toContain(
      'oa_chat_tool_calls_total{task="assistant",tool="other",outcome="refused"} 1',
    );
    expect(metrics).toContain(
      'oa_chat_tool_calls_total{task="assistant",tool="ok",outcome="refused"} 1',
    );
    expect(metrics).toContain(
      'oa_chat_tool_calls_total{task="assistant",tool="ok",outcome="ok"} 1',
    );
    expect(metrics).toContain('oa_chat_refusals_total{task="assistant",reason="limit"} 2');
  });
});
