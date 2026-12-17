/**
 * Answering open questions in words (#321) on a real daemon: a temporary SQLite file, the
 * fake provider scripted per request, the fake chat connector keeping its questions as the
 * real one does, driven through the API. What is asserted is what an operator sees: the
 * `chat.reply` events (one, or none), whom they name, the runs they resume and what those
 * publish, the tool results the model got, and the open questions it was shown.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createChatRunner, type ChatRunnerOptions, type ChatStep } from './actions/chat.js';
import { CHAT_EXTENSIONS } from './actions/chat-registry.js';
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
import type { EventRecord, JsonValue, RunRecord } from './store/types.js';

const FIXTURES = new URL('../test/fixtures/', import.meta.url).pathname;
const API_KEY = 'sk-ant-test-0123456789-secret';
const TERMINAL = ['succeeded', 'failed', 'cancelled'];
const ALL_OPS = '[send, ask, typing, questions, answer, tap]';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

interface RigOptions {
  script: ConverseScript;
  /** More fields for the chat connector's config, as YAML flow entries. */
  chatConfig?: string;
  /** `emit_sent` of the chat connector; on unless false. */
  emitSent?: boolean;
  /** The chat connector's `ops`. */
  ops?: string;
  /** The assistant's trigger types besides chat.message. */
  types?: string[];
  /** The assistant task's action fields beyond kind, connector and system, as flow entries. */
  action?: string;
  /** More connector entries for agent.yaml (list items). */
  connectors?: string;
  /** More tasks, as list items of tasks.yaml. */
  tasks?: string;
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
  chat: { debounce: 0s }
connectors:
  - name: chat
    exec: [node, ${FIXTURES}fake-chat.ts]
    emits: [chat.reply, chat.sent]
    ops: ${o.ops ?? ALL_OPS}
    config: { emit_sent: ${o.emitSent === false ? 'false' : 'true'}, chat_id: "42", allowed_chat_ids: ["43"], auto_reply: false${o.chatConfig === undefined ? '' : `, ${o.chatConfig}`} }
${o.connectors ?? ''}`;

/** A task that asks `text` in `chat` and waits for the answer, then emits `site.go`. */
const asker = (name: string, opts: { chat?: string; tapOnly?: boolean; veto?: boolean } = {}) => `
  - name: ${name}
    trigger: { kind: manual }
${opts.veto === true ? '    chat: false\n' : ''}    action:
      kind: sequence
      steps:
        - kind: connector
          connector: chat
          op: ask
          args: { text: "${name}: publish the site?", correlation_id: "\${event.correlation_id}", options: [Publish, Hold]${opts.chat === undefined ? '' : `, chat_id: "${opts.chat}"`}${opts.tapOnly === true ? ', tap_only: true' : ''} }
        - kind: wait
          for: { type: chat.reply, filter: "payload.correlation_id == '\${event.correlation_id}'" }
          timeout: 1h
    emit:
      - type: site.go
        payload: { by: "${name}" }`;

const tasksYaml = (o: RigOptions): string => `
tasks:
  - name: assistant
    trigger: { kind: event, type_any: [${['chat.message', ...(o.types ?? [])].join(', ')}] }
    retry: { attempts: 2, base: 0s }
    action: { kind: chat, connector: chat, system: "You are the test assistant."${o.action === undefined ? '' : `, ${o.action}`} }
${asker('approve')}
${asker('side', { chat: '43' })}
${asker('tapper', { tapOnly: true })}
${asker('guarded', { veto: true })}
  - name: deploy_guarded
    trigger: { kind: event, type: site.go }
    chat: false
    action: { kind: shell, cmd: [echo, "guarded \${event.payload.by}"] }
  - name: deploy_open
    trigger: { kind: event, type: site.go }
    action: { kind: shell, cmd: [echo, "open \${event.payload.by}"] }
${o.tasks ?? ''}`;

class Rig {
  dir = mkdtempSync(join(tmpdir(), 'oa-chat-answer-'));
  daemon: Daemon | undefined;
  api!: ApiClient;
  model: FakeProvider;
  lines: string[] = [];
  private next = 500;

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
        chat: createChatRunner({ extensions: CHAT_EXTENSIONS, onStep }),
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
  async say(
    text: string,
    opts: {
      from?: { id: number | null; name: string };
      source?: string;
      chat?: string;
      forwarded?: boolean;
    } = {},
  ): Promise<EventRecord> {
    this.next += 1;
    const chatId = opts.chat ?? '42';
    const res = await this.api.emit({
      type: 'chat.message',
      source: opts.source ?? 'chat',
      dedup_key: `chat:message:${chatId}:${String(this.next)}`,
      payload: {
        text,
        message_id: this.next,
        chat_id: chatId,
        from: { username: null, ...(opts.from ?? { id: 7, name: 'Miro' }) },
        date: new Date().toISOString(),
        reply_to: null,
        reply_to_question: null,
        ...(opts.forwarded === undefined ? {} : { forwarded: opts.forwarded }),
      },
    });
    if (res.status !== 'inserted') {
      throw new Error('duplicate message');
    }
    return res.event;
  }

  /** Starts an asking task and waits until its question is out and it waits for the answer. */
  async ask(task: string): Promise<{ run: RunRecord; message_id: number }> {
    const { run } = await this.api.run(task);
    await until(async () => (await this.api.getRun(run.id)).status === 'waiting');
    const calls = await this.calls('ask');
    const asked = calls.findLast(
      (c) => typeof c.args.text === 'string' && c.args.text.startsWith(`${task}:`),
    );
    return { run: await this.api.getRun(run.id), message_id: Number(asked?.result.message_id) };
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
        (r) => !TERMINAL.includes(r.status) && r.task === 'assistant',
      );
      quiet = active.length === 0 ? quiet + 1 : 0;
      await new Promise((r) => setTimeout(r, 30));
    }
  }

  async events(type: string): Promise<EventRecord[]> {
    return this.api.listEvents({ type });
  }

  async calls(
    op: string,
    connector = 'chat',
  ): Promise<
    {
      op: string;
      args: Record<string, JsonValue>;
      result: Record<string, JsonValue>;
      repeat?: boolean;
    }[]
  > {
    const all = ((await this.api.getState(connector, 'calls'))?.value ?? []) as {
      op: string;
      args: Record<string, JsonValue>;
      result: Record<string, JsonValue>;
      repeat?: boolean;
    }[];
    return all.filter((c) => c.op === op);
  }

  async state(key: string, connector = 'chat'): Promise<JsonValue | undefined> {
    return (await this.api.getState(connector, key))?.value;
  }

  /** The tool results the model was sent, by call id, in the order they first appeared. */
  results(): { id: string; content: string; isError: boolean }[] {
    const out = new Map<string, { id: string; content: string; isError: boolean }>();
    for (const c of this.model.converses) {
      for (const m of c.req.messages) {
        for (const p of m.role === 'user' ? m.content : []) {
          if (p.type === 'tool_result' && !out.has(p.toolCallId)) {
            out.set(p.toolCallId, {
              id: p.toolCallId,
              content: p.content,
              isError: p.isError === true,
            });
          }
        }
      }
    }
    return [...out.values()];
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

const openQuestions = (req: ConverseRequest): Record<string, unknown>[] =>
  (tail(req)?.open_questions ?? []) as Record<string, unknown>[];

const personText = (req: ConverseRequest): string => {
  const t = objects(req).findLast((o) => o.from === 'person')?.text;
  return typeof t === 'string' ? t : '';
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

const reply = (text: string): ConverseResponse => fakeConverseResponse({ text });

/**
 * A person's message `answer <message_id> <option>` makes one `answer_question` call with
 * them (`answer first <option>`: the first open question in the tail); the reply after it is
 * `Result: <the tool result>`. Any other message gets `ok`.
 */
const answering: ConverseScript = (req) => {
  const last = req.messages.at(-1);
  const done = last?.role === 'user' && last.content.some((p) => p.type === 'tool_result');
  if (done) {
    return reply(`Result: ${lastResult(req)}`);
  }
  const m = /^answer (\S+) (.+)$/.exec(personText(req));
  if (m === null) {
    return reply('ok');
  }
  const first = openQuestions(req)[0]?.message_id;
  const id = m[1] === 'first' ? first : /^\d+$/.test(m[1] ?? '') ? Number(m[1]) : m[1];
  return fakeConverseResponse({
    toolCalls: [
      {
        id: `toolu_${String(req.messages.length)}`,
        name: 'answer_question',
        input: { message_id: (id ?? 0) as JsonValue, option: m[2] ?? '' },
      },
    ],
  });
};

/** The last tool result the model got, parsed when it is JSON. */
function lastToolResult(r: Rig): {
  content: string;
  isError: boolean;
  json?: Record<string, unknown>;
} {
  const last = r.results().at(-1);
  if (last === undefined) {
    throw new Error('no tool result');
  }
  try {
    return { ...last, json: JSON.parse(last.content) as Record<string, unknown> };
  } catch {
    return last;
  }
}

let rig: Rig | undefined;

afterEach(async () => {
  await rig?.dispose();
  rig = undefined;
});

describe('answer_question', () => {
  it("answers an open question once for the person who wrote, and the resumed run's chain keeps chat's origin", async () => {
    rig = new Rig({ script: answering });
    await rig.boot();
    const { run, message_id } = await rig.ask('approve');
    const msg = await rig.say(`answer ${String(message_id)} Publish`);
    const [turn] = await rig.finished(1);
    expect(turn?.status).toBe('succeeded');

    // The model saw the question in the tail, from the connector's list.
    const first = rig.model.converses[0]?.req;
    expect(first === undefined ? [] : openQuestions(first)).toEqual([
      {
        message_id,
        text: 'approve: publish the site?',
        options: ['Publish', 'Hold'],
        tap_only: false,
        asked_at: expect.any(String) as string,
      },
    ]);
    // One chat.reply, for Miro, naming the message whose words were the answer.
    const replies = await rig.events('chat.reply');
    expect(replies.map((e) => e.payload)).toEqual([
      expect.objectContaining({
        choice: 'Publish',
        approved: true,
        from: { id: 7, name: 'Miro', username: null },
        answer_message_id: (msg.payload as { message_id: number }).message_id,
        correlation_id: run.correlation_id,
      }),
    ]);
    expect(lastToolResult(rig)).toMatchObject({
      isError: false,
      json: { answered: true, choice: 'Publish', answered_for: 'Miro' },
    });
    expect(await rig.state('recorded')).toEqual(["Recorded Miro (id 7)'s answer: Publish"]);

    // The asking run went on, and what it published carries chat's origin: the vetoed
    // listener stays still, the other one runs.
    await until(async () => (await rig?.api.getRun(run.id))?.status === 'succeeded');
    await rig.settled();
    const [go] = await rig.events('site.go');
    expect(go?.origin).toBe('chat:assistant');
    expect(await rig.runs('deploy_guarded')).toEqual([]);
    expect(await rig.runs('deploy_open')).toHaveLength(1);
    // The chat.reply carries chat's origin, and names the call that caused it.
    expect(replies[0]?.origin).toBe('chat:assistant');
    expect((replies[0]?.payload as { ref?: string }).ref).toMatch(/^chat:run_\w+:toolu_\d+$/);
    // The question is closed.
    expect(await rig.calls('questions')).not.toHaveLength(0);
    const open = (await rig.daemon?.core.supervisor?.call(
      'chat',
      'questions',
      {},
      {
        signal: new AbortController().signal,
      },
    )) as { questions: unknown[] };
    expect(open.questions).toEqual([]);
  });

  it('refuses each case it must, answering nothing, and explains why', async () => {
    rig = new Rig({
      script: answering,
      chatConfig: 'approvers: [7, 8]',
    });
    await rig.boot();
    const approve = await rig.ask('approve');
    const side = await rig.ask('side');
    const tapper = await rig.ask('tapper');
    const guarded = await rig.ask('guarded');
    // One the person's tap answered already, with Hold.
    const tapped = await rig.ask('approve');
    await rig.daemon?.core.supervisor?.call(
      'chat',
      'tap',
      { message_id: tapped.message_id, option: 'Hold' },
      { signal: new AbortController().signal },
    );
    await until(async () => (await rig?.api.getRun(tapped.run.id))?.status === 'succeeded');
    const repliesBefore = (await rig.events('chat.reply')).length;

    const cases: [string, RegExp][] = [
      [`answer ${String(tapper.message_id)} Publish`, /tap-only/],
      ['answer 9999 Publish', /not open in this chat/],
      [`answer ${String(side.message_id)} Publish`, /not open in this chat/], // another chat
      [`answer ${String(tapped.message_id)} Publish`, /not open in this chat/], // tapped
      [`answer ${String(approve.message_id)} publish`, /not one of the options/],
      [`answer ${String(approve.message_id)} Publish!`, /not one of the options/],
      [`answer ${String(approve.message_id)} Publish now`, /not one of the options/],
      [`answer ${String(guarded.message_id)} Publish`, /chat: false/],
    ];
    for (const [i, [text, why]] of cases.entries()) {
      await rig.say(text);
      await rig.finished(i + 1);
      expect(lastToolResult(rig), text).toMatchObject({ isError: true });
      expect(lastToolResult(rig).content, text).toMatch(why);
    }
    expect(await rig.events('chat.reply')).toHaveLength(repliesBefore);
    for (const r of [approve, side, tapper, guarded]) {
      expect((await rig.api.getRun(r.run.id)).status).toBe('waiting');
    }
    // Each refusal is logged with its reason.
    const reasons = rig.lines
      .filter((l) => l.includes('"chat.act_refused"'))
      .map((l) => (JSON.parse(l) as { reason: string }).reason);
    expect(reasons).toEqual([
      'tap_only',
      'unknown_question',
      'unknown_question',
      'unknown_question',
      'invalid_option',
      'invalid_option',
      'invalid_option',
      'vetoed',
    ]);
  });

  it('refuses a person outside approvers, and the tap that comes later resumes the run without chat origin', async () => {
    rig = new Rig({ script: answering, chatConfig: 'approvers: [8]' });
    await rig.boot();
    const { run, message_id } = await rig.ask('approve');
    await rig.say(`answer ${String(message_id)} Publish`); // Miro, id 7
    await rig.finished(1);
    expect(lastToolResult(rig)).toMatchObject({ isError: true });
    expect(lastToolResult(rig).content).toMatch(/may not answer.*approvers/);
    expect(await rig.events('chat.reply')).toEqual([]);
    expect((await rig.api.getRun(run.id)).status).toBe('waiting');

    // The approver taps: nothing chat did resumed the run, so its chain has no origin.
    await rig.daemon?.core.supervisor?.call(
      'chat',
      'tap',
      { message_id, option: 'Publish', from: { id: 8, name: 'Eve', username: null } },
      { signal: new AbortController().signal },
    );
    await until(async () => (await rig?.api.getRun(run.id))?.status === 'succeeded');
    await rig.settled();
    const [go] = await rig.events('site.go');
    expect(go?.origin).toBeNull();
    expect(await rig.runs('deploy_guarded')).toHaveLength(1);
  });

  it('refuses when two people wrote in the turn, and a message published with oa emit', async () => {
    // Both messages land in one turn.
    rig = new Rig({ script: answering, action: 'debounce: 1s' });
    await rig.boot();
    const { run, message_id } = await rig.ask('approve');
    // Eve's message is in the same turn as Miro's: nobody gains from the other's.
    await rig.say('hold on', { from: { id: 8, name: 'Eve' } });
    await rig.say(`answer ${String(message_id)} Publish`);
    await rig.settled();
    const results = rig.results().filter((r) => r.isError);
    expect(results.at(-1)?.content).toMatch(/2 people wrote.*repeat.*tap/);
    expect(await rig.events('chat.reply')).toEqual([]);

    // A message with Miro's id that was published, not written in the chat.
    await rig.say(`answer ${String(message_id)} Publish`, { source: 'manual' });
    await rig.settled();
    expect(lastToolResult(rig).content).toMatch(/oa emit or the API/);
    expect(await rig.events('chat.reply')).toEqual([]);
    expect((await rig.api.getRun(run.id)).status).toBe('waiting');
  });

  it("lists the connector's open questions, not the window's, and none of another connector", async () => {
    rig = new Rig({
      script: answering,
      // No chat.sent: the window holds no question at all.
      emitSent: false,
      connectors: `  - name: chat2
    exec: [node, ${FIXTURES}fake-chat.ts]
    emits: [chat.reply]
    ops: ${ALL_OPS}
    config: { chat_id: "42", auto_reply: false, first_message_id: 1000 }`,
    });
    await rig.boot();
    const { message_id } = await rig.ask('approve');
    const other = await rig.daemon?.core.supervisor?.call(
      'chat2',
      'ask',
      { text: 'Another bot asks', options: ['Publish', 'Hold'] },
      { signal: new AbortController().signal },
    );
    const otherId = (other as { message_id: number }).message_id;
    await rig.say(`answer ${String(otherId)} Publish`);
    await rig.finished(1);
    const req = rig.model.converses[0]?.req;
    expect((req === undefined ? [] : openQuestions(req)).map((q) => q.message_id)).toEqual([
      message_id,
    ]);
    expect(lastToolResult(rig).content).toMatch(/not open in this chat/);
    expect(await rig.events('chat.reply')).toEqual([]);
  });

  it('keeps the turn with an older connector: the window lists the questions, the tool refuses', async () => {
    for (const variant of ['no ops in the connector', 'no ops in the manifest']) {
      const r = new Rig({
        script: answering,
        ...(variant === 'no ops in the connector'
          ? { chatConfig: 'answer_ops: false' }
          : { ops: '[send, ask, typing, tap]' }),
      });
      rig = r;
      await r.boot();
      // The conversation exists before the question, so its window reads the chat.sent.
      await r.say('hello');
      await r.finished(1);
      const { message_id } = await r.ask('approve');
      await r.say(`answer ${String(message_id)} Publish`);
      const turns = await r.finished(2);
      expect(
        turns.map((t) => t.status),
        variant,
      ).toEqual(['succeeded', 'succeeded']);
      const req = r.model.converses.find((c) => personText(c.req).startsWith('answer'))?.req;
      // The window's own list: the question's chat.sent is in the conversation.
      expect(req === undefined ? [] : openQuestions(req), variant).toEqual([
        expect.objectContaining({ message_id, options: ['Publish', 'Hold'], tap_only: false }),
      ]);
      expect(lastToolResult(r).content, variant).toMatch(/cannot answer questions in words/);
      expect(await r.events('chat.reply'), variant).toEqual([]);
      // Logged once per connector and process, not on each of the two turns: the first
      // variant logs it, the second, with a connector of the same name, does not again.
      expect(
        r.lines.filter((l) => l.includes('"chat.questions_unavailable"')),
        variant,
      ).toHaveLength(variant === 'no ops in the connector' ? 1 : 0);
      await r.dispose();
      rig = undefined;
    }
  });

  it('records an answer to a question nobody waits for any more, and says so', async () => {
    rig = new Rig({ script: answering });
    await rig.boot();
    const { run, message_id } = await rig.ask('approve');
    await rig.api.cancelRun(run.id); // the wait is over: as if it had timed out
    await rig.say(`answer ${String(message_id)} Hold`);
    await rig.finished(1);
    expect(lastToolResult(rig)).toMatchObject({ isError: false, json: { choice: 'Hold' } });
    expect(lastToolResult(rig).content).toMatch(/no task was waiting/);
    expect(await rig.events('chat.reply')).toHaveLength(1);
  });

  it('refuses a question of a run whose pinned task has chat: false, or whose current one does', async () => {
    rig = new Rig({ script: answering });
    await rig.boot();
    const pinned = await rig.ask('guarded'); // started with chat: false
    const current = await rig.ask('approve'); // started without it
    // The reload drops the veto from guarded and gives it to approve.
    const dir = rig.dir;
    const yaml = tasksYaml(rig.o)
      .replace(
        '  - name: guarded\n    trigger: { kind: manual }\n    chat: false\n',
        '  - name: guarded\n    trigger: { kind: manual }\n',
      )
      .replace(
        '  - name: approve\n    trigger: { kind: manual }\n',
        '  - name: approve\n    trigger: { kind: manual }\n    chat: false\n',
      );
    expect(yaml).not.toBe(tasksYaml(rig.o));
    writeFileSync(join(dir, 'tasks.yaml'), yaml);
    await rig.api.reload();
    for (const [i, q] of [pinned, current].entries()) {
      await rig.say(`answer ${String(q.message_id)} Publish`);
      await rig.finished(i + 1);
      expect(lastToolResult(rig).content).toMatch(/chat: false/);
    }
    expect(await rig.events('chat.reply')).toEqual([]);
    expect(await rig.calls('answer')).toEqual([]);
  });

  it('refuses before answering when the chat.reply would start a task with chat: false', async () => {
    rig = new Rig({
      script: answering,
      tasks: `
  - name: on_reply_guarded
    trigger: { kind: event, type: chat.reply }
    chat: false
    action: { kind: shell, cmd: [echo, "reply guarded"] }`,
    });
    await rig.boot();
    const { run, message_id } = await rig.ask('approve');
    await rig.say(`answer ${String(message_id)} Publish`);
    await rig.finished(1);
    expect(lastToolResult(rig)).toMatchObject({ isError: true });
    expect(lastToolResult(rig).content).toMatch(/"on_reply_guarded".*chat: false.*tap/);
    expect(await rig.calls('answer')).toEqual([]);
    expect(await rig.events('chat.reply')).toEqual([]);
    expect((await rig.api.getRun(run.id)).status).toBe('waiting');
  });

  it('refuses a question a chat: false run waits for under another correlation id', async () => {
    rig = new Rig({
      script: answering,
      tasks: `
  - name: fixedcor
    trigger: { kind: manual }
    chat: false
    action:
      kind: sequence
      steps:
        - kind: connector
          connector: chat
          op: ask
          args: { text: "fixedcor: publish the site?", correlation_id: "fixed-x", options: [Publish, Hold] }
        - kind: wait
          for: { type: chat.reply, filter: "payload.correlation_id == 'fixed-x'" }
          timeout: 1h`,
    });
    await rig.boot();
    const { run, message_id } = await rig.ask('fixedcor');
    await rig.say(`answer ${String(message_id)} Publish`);
    await rig.finished(1);
    expect(lastToolResult(rig).content).toMatch(/"fixedcor".*chat: false/);
    expect(await rig.events('chat.reply')).toEqual([]);
    expect((await rig.api.getRun(run.id)).status).toBe('waiting');
  });

  it('leaves a run of the same chain that does not wait for the answer unmarked', async () => {
    rig = new Rig({
      script: answering,
      tasks: `
  - name: busy
    trigger: { kind: manual }
    action: { kind: shell, cmd: [sleep, "1"] }
    emit:
      - type: busy.done
  - name: busy_guarded
    trigger: { kind: event, type: busy.done }
    chat: false
    action: { kind: shell, cmd: [echo, "busy guarded"] }`,
    });
    await rig.boot();
    const { run, message_id } = await rig.ask('approve');
    const busy = await rig.api.run('busy', { correlation_id: run.correlation_id });
    await rig.say(`answer ${String(message_id)} Publish`);
    await rig.finished(1);
    expect(lastToolResult(rig)).toMatchObject({ isError: false });
    await until(async () => (await rig?.api.getRun(busy.run.id))?.status === 'succeeded');
    await rig.settled();
    const [done] = await rig.events('busy.done');
    expect(done?.origin).toBeNull();
    expect(await rig.runs('busy_guarded')).toHaveLength(1);
  });

  it("gives a connector's chat.reply chat's origin only for a chat run's ref from that run's connector", async () => {
    const r = new Rig({ script: answering });
    rig = r;
    await r.boot();
    await r.say('hello');
    const [turn] = await r.finished(1);
    const guarded = await r.ask('guarded');
    const reply = async (source: string, ref: string, n: number): Promise<EventRecord> => {
      const res = await r.api.emit({
        type: 'chat.reply',
        source,
        dedup_key: `test:reply:${String(n)}`,
        correlation_id: guarded.run.correlation_id,
        payload: {
          correlation_id: guarded.run.correlation_id,
          approved: true,
          choice: 'Publish',
          text: 'Publish',
          from: { id: 7, name: 'Miro', username: null },
          message_id: guarded.message_id,
          chat_id: '42',
          answer_message_id: null,
          ref,
        },
      });
      if (res.status !== 'inserted') {
        throw new Error('duplicate');
      }
      return res.event;
    };
    const own = await reply('chat', `chat:${turn?.id ?? ''}:toolu_9`, 1);
    expect(own.origin).toBe('chat:assistant');
    // The dispatcher's veto does the rest: the chat: false run keeps waiting.
    await rig.settled();
    expect((await rig.api.getRun(guarded.run.id)).status).toBe('waiting');
    expect((await rig.events('chat.refused')).map((e) => e.payload)).toEqual([
      expect.objectContaining({ task: 'guarded', run_id: guarded.run.id }),
    ]);
    // Another source, an unknown run, a run that is no chat run: no origin.
    expect((await reply('api', `chat:${turn?.id ?? ''}:toolu_9`, 2)).origin).toBeNull();
    expect((await reply('chat', 'chat:run_01NOPE:toolu_1', 3)).origin).toBeNull();
    expect((await reply('chat', `chat:${guarded.run.id}:toolu_1`, 4)).origin).toBeNull();
  });

  it('refuses a forwarded message as the answer', async () => {
    rig = new Rig({ script: answering });
    await rig.boot();
    const { message_id } = await rig.ask('approve');
    await rig.say(`answer ${String(message_id)} Publish`, { forwarded: true });
    await rig.finished(1);
    expect(lastToolResult(rig).content).toMatch(/forwarded/);
    expect(await rig.events('chat.reply')).toEqual([]);
    // The model is told the message was forwarded.
    const req = rig.model.converses[0]?.req;
    expect(
      (req === undefined ? [] : objects(req)).find((o) => o.from === 'person')?.forwarded,
    ).toBe(true);
  });

  it('offers no answer_question in an event turn', async () => {
    rig = new Rig({ script: answering, types: ['ops.alert'] });
    await rig.boot();
    await rig.ask('approve');
    await rig.api.emit({ type: 'ops.alert', source: 'api', payload: { what: 'disk' } });
    await rig.finished(1);
    const req = rig.model.converses[0]?.req;
    expect(req?.tools.map((t) => t.name)).not.toContain('answer_question');
    expect(req === undefined ? [] : openQuestions(req)).toHaveLength(1);
  });
});

describe('answer_question and the confirmation tap', () => {
  /** A chat.reply as the connector emits it, under `ref`, from `source`. */
  const replyFor = async (
    r: Rig,
    q: { message_id: number; correlation_id: string; choice: string },
    ref: string | null,
    n: number,
  ): Promise<EventRecord> => {
    const res = await r.api.emit({
      type: 'chat.reply',
      source: 'chat',
      correlation_id: q.correlation_id,
      dedup_key: `test:confirm-reply:${String(n)}`,
      payload: {
        correlation_id: q.correlation_id,
        approved: q.choice === 'Start' || q.choice === 'Publish',
        choice: q.choice,
        text: q.choice,
        from: { id: 7, name: 'Miro', username: null },
        message_id: q.message_id,
        chat_id: '42',
        answer_message_id: null,
        ref,
      },
    });
    if (res.status !== 'inserted') {
      throw new Error('duplicate reply');
    }
    return res.event;
  };

  it('refuses an answer whose chat.reply would start a task under confirm, and the dispatcher holds it too', async () => {
    const r = new Rig({
      script: answering,
      action: 'tasks: [ship], confirm: [ship]',
      tasks: `
  - name: ship
    trigger: { kind: event, type: chat.reply, filter: "payload.choice == 'Publish'" }
    action: { kind: shell, cmd: [echo, ship] }`,
    });
    rig = r;
    await r.boot();
    const { run, message_id } = await r.ask('approve');
    await r.say(`answer ${String(message_id)} Publish`);
    const [turn] = await r.finished(1);
    expect(lastToolResult(r).content).toMatch(/"ship".*confirm.*tap/);
    expect(await r.calls('answer')).toEqual([]);
    expect(await r.events('chat.reply')).toEqual([]);
    expect((await r.api.getRun(run.id)).status).toBe('waiting');

    // A chat.reply that chat caused (the assistant run's ref) starts no task under its
    // confirm; the same reply from a tap (no ref) does.
    const q = { message_id: 9001, correlation_id: 'cor_other', choice: 'Publish' };
    const caused = await replyFor(r, q, `chat:${turn?.id ?? ''}:toolu_9`, 1);
    expect(caused.origin).toBe('chat:assistant');
    await r.settled();
    expect(await r.runs('ship')).toEqual([]);
    const tapped = await replyFor(r, q, null, 2);
    expect(tapped.origin).toBeNull();
    await until(async () => (await r.runs('ship')).length === 1);
  });

  it("never takes an answer with chat's origin as the tap, and shows the open confirmation as tap_only", async () => {
    const script: ConverseScript = (req) => {
      const last = req.messages.at(-1);
      const done = last?.role === 'user' && last.content.some((p) => p.type === 'tool_result');
      if (!done && personText(req) === 'start ship2') {
        return fakeConverseResponse({
          toolCalls: [{ id: 'toolu_start', name: 'run_task', input: { task: 'ship2' } }],
        });
      }
      return answering(req);
    };
    const r = new Rig({
      script,
      action: 'tasks: [ship2], confirm: [ship2], confirm_timeout: 10s',
      tasks: `
  - name: ship2
    trigger: { kind: manual }
    action: { kind: shell, cmd: [echo, ship2] }`,
    });
    rig = r;
    await r.boot();
    await r.say('start ship2');
    await until(async () => (await r.calls('ask')).some((c) => c.args.tap_only === true));
    const asked = (await r.calls('ask')).find((c) => c.args.tap_only === true);
    const q = {
      message_id: Number(asked?.result.message_id),
      correlation_id: asked?.args.correlation_id as string,
      choice: 'Start',
    };
    const [held] = await r.runs();
    await until(async () => (await r.api.getRun(held?.id ?? '')).status === 'waiting');

    // A Start that chat caused: chat's origin, so it is not the tap.
    const caused = await replyFor(r, q, `chat:${held?.id ?? ''}:toolu_9`, 1);
    expect(caused.origin).toBe('chat:assistant');
    await new Promise((done) => setTimeout(done, 300));
    await r.daemon?.core.executor.idle();
    const wait = await r.api.getRun(held?.id ?? '');
    expect(wait.status).toBe('waiting');
    expect(await r.runs('ship2')).toEqual([]);

    // Nobody tapped: the turn ends, the question stays open in the chat.
    await r.finished(1);
    expect(await r.runs('ship2')).toEqual([]);
    await r.say('answer first Start');
    await r.finished(2);
    const req = r.model.converses.findLast((c) => personText(c.req) === 'answer first Start')?.req;
    expect(req === undefined ? [] : openQuestions(req)).toEqual([
      expect.objectContaining({ message_id: q.message_id, tap_only: true }),
    ]);
    expect(lastToolResult(r).content).toMatch(/tap-only/);
    expect(await r.calls('answer')).toEqual([]);
    expect(await r.runs('ship2')).toEqual([]);
    // The model is told that only a person's tap answers it.
    expect(JSON.stringify(req?.system)).toMatch(/"tap_only\\": true only a person's tap answers/);
    expect(req?.tools.find((t) => t.name === 'answer_question')?.description).toMatch(
      /tap_only question, which only a person's tap on its button answers/,
    );
  });
});

describe('answer_question across a restart', () => {
  it('reports the first outcome when the daemon stops between the answer and its recorded result', async () => {
    const r = new Rig({ script: answering });
    rig = r;
    const stop = stopAt(r, 'tool_done', 1);
    await r.boot(stop.onStep);
    const { run, message_id } = await r.ask('approve');
    await r.say(`answer ${String(message_id)} Publish`);
    await stop.stopped();
    await r.boot();
    const [turn] = await r.finished(1);
    expect(turn?.status).toBe('succeeded');
    expect(await r.events('chat.reply')).toHaveLength(1);
    const answers = await r.calls('answer');
    expect(answers.map((c) => [c.args.ref, c.repeat === true])).toEqual([
      [answers[0]?.args.ref, false],
      [answers[0]?.args.ref, true],
    ]);
    expect(lastToolResult(r)).toMatchObject({
      isError: false,
      json: { answered: true, choice: 'Publish' },
    });
    expect(await r.state('recorded')).toEqual(["Recorded Miro (id 7)'s answer: Publish"]);
    await until(async () => (await r.api.getRun(run.id)).status === 'succeeded');
  });
});

/** Stops the daemon right after the `n`th `step`, as a crash between two steps would. */
function stopAt(
  r: Rig,
  step: ChatStep,
  n: number,
): { onStep: ChatRunnerOptions['onStep']; stopped: () => Promise<void> } {
  let armed = true;
  const seen = new Map<ChatStep, number>();
  let stopping: Promise<void> | undefined;
  return {
    onStep: async (s, ctx) => {
      const k = (seen.get(s) ?? 0) + 1;
      seen.set(s, k);
      if (armed && s === step && k === n) {
        armed = false;
        stopping = r.daemon?.stop();
        await new Promise((_, reject) => {
          ctx.signal.addEventListener('abort', () => {
            reject(ctx.signal.reason as Error);
          });
        });
      }
    },
    stopped: async () => {
      await until(() => stopping !== undefined);
      await stopping;
      r.daemon = undefined;
    },
  };
}
