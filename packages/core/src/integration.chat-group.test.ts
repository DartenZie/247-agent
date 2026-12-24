/**
 * `connector: chat` as the chat group, on a real daemon with several fake chat processes:
 * a message reaches every chat, or those `chat.connectors` lists, a question takes one
 * answer, and a `chat` task answers in the chat it was asked in.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { ApiClient } from './api/client.js';
import { startDaemon, type Daemon } from './daemon.js';
import { fakeConverseResponse, fakeProviderFactory } from './llm/testing.js';
import { createLogger } from './log.js';
import type { JsonValue, RunRecord } from './store/types.js';

const FIXTURES = new URL('../test/fixtures/', import.meta.url).pathname;

interface Options {
  connectors?: string[];
  /** `chat.connectors`. */
  chosen?: string[];
  /** More of one fake chat's config, by connector. */
  config?: Record<string, Record<string, JsonValue>>;
}

const agentYaml = (o: Options): string =>
  JSON.stringify({
    db: 'state.db',
    socket: 'core.sock',
    secrets: { backend: 'file', path: 'keys.yaml' },
    tasks: 'tasks.yaml',
    shutdown: { grace: '0s' },
    ...(o.chosen === undefined ? {} : { chat: { connectors: o.chosen } }),
    providers: { anthropic: { type: 'anthropic', api_key: '${secrets.anthropic_api_key}' } },
    defaults: {
      retry: { attempts: 1 },
      llm: { provider: 'anthropic' },
      chat: { debounce: '50ms' },
    },
    connectors: (o.connectors ?? ['telegram', 'slack']).map((name, i) => ({
      name,
      exec: ['node', `${FIXTURES}fake-chat.ts`],
      emits: ['chat.message', 'chat.reply', 'chat.sent'],
      config: {
        emit_sent: true,
        auto_reply: false,
        chat_id: String(100 * (i + 1)),
        first_message_id: 1000 * (i + 1),
        ...o.config?.[name],
      },
    })),
  });

const TASKS = `
tasks:
  - name: assistant
    trigger: { kind: event, type: [chat.message, news.arrived] }
    retry: { attempts: 2, base: 0s }
    action: { kind: chat, connector: chat, system: "You are the test assistant." }
  - name: notify
    trigger: { kind: manual }
    retry: { attempts: 2, base: 0s }
    action: { kind: connector, connector: chat, op: send, args: { text: "\${event.payload.text}" } }
  - name: gate
    trigger: { kind: manual }
    action:
      kind: sequence
      steps:
        - { kind: connector, connector: chat, op: ask, args: { text: "Deploy?", options: ["Yes", "No"], correlation_id: "\${event.correlation_id}" } }
        - { kind: wait, for: { type: chat.reply, filter: "correlation_id == '\${event.correlation_id}'" }, timeout: 20s }
  - name: echo
    trigger: { kind: event, type: chat.message, filter: "payload.text == 'echo'" }
    action: { kind: connector, connector: chat, op: send, args: { text: pong, chat_id: "\${event.payload.chat_id}" } }
`;

let dir = '';
let daemon: Daemon | undefined;
let api: ApiClient;

async function boot(o: Options = {}): Promise<void> {
  dir = mkdtempSync(join(tmpdir(), 'oa-group-'));
  writeFileSync(join(dir, 'agent.yaml'), agentYaml(o));
  writeFileSync(join(dir, 'tasks.yaml'), TASKS);
  writeFileSync(join(dir, 'keys.yaml'), 'anthropic_api_key: sk-ant-test\n', { mode: 0o600 });
  const model = fakeProviderFactory(undefined, undefined, undefined, () =>
    fakeConverseResponse({ text: 'the answer' }),
  );
  daemon = await startDaemon({
    configFile: join(dir, 'agent.yaml'),
    llmFactories: { anthropic: model.factory },
    log: createLogger({ level: 'error', sink: () => undefined }),
  });
  api = new ApiClient({ socketPath: daemon.config.socket });
  await up();
}

const up = (): Promise<void> =>
  until(() => daemon?.core.supervisor?.status().every((s) => s.state === 'up') ?? false);

async function until(pred: () => Promise<boolean> | boolean, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await pred())) {
    if (Date.now() > end) {
      throw new Error('timed out waiting');
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function finished(task: string, n = 1): Promise<RunRecord[]> {
  const list = (): Promise<RunRecord[]> => api.listRuns({ task, limit: 50 });
  await until(
    async () =>
      (await list()).filter((r) => ['succeeded', 'failed', 'cancelled'].includes(r.status))
        .length >= n,
  );
  return list();
}

const texts = async (connector: string): Promise<string[]> =>
  ((await api.getState(connector, 'sent'))?.value ?? []) as string[];

interface Call {
  op: string;
  args: Record<string, JsonValue>;
  result: JsonValue;
}
const calls = async (connector: string, op: string): Promise<Call[]> =>
  (((await api.getState(connector, 'calls'))?.value ?? []) as unknown as Call[]).filter(
    (c) => c.op === op,
  );

const say = (source: string, chatId: string, text: string): Promise<unknown> =>
  api.emit({
    type: 'chat.message',
    source,
    payload: {
      text,
      message_id: 1,
      chat_id: chatId,
      from: { id: 7, name: 'Ada', username: null },
      date: new Date().toISOString(),
      reply_to: null,
      reply_to_question: null,
    },
  });

const tap = (connector: string, messageId: JsonValue, option: string): Promise<JsonValue> => {
  const s = daemon?.core.supervisor;
  if (s === undefined) {
    throw new Error('no supervisor');
  }
  return s.call(
    connector,
    'tap',
    { message_id: messageId, option },
    { signal: AbortSignal.timeout(5000) },
  );
};

afterEach(async () => {
  await daemon?.stop();
  daemon = undefined;
  rmSync(dir, { recursive: true, force: true });
});

describe('connector: chat, without a connector of that name', () => {
  it('sends to every chat connector', async () => {
    await boot();
    await api.run('notify', { payload: { text: 'hello' } });
    const [run] = await finished('notify');
    expect(run?.result).toMatchObject({
      delivered: [
        { connector: 'telegram', chat_id: '100' },
        { connector: 'slack', chat_id: '200' },
      ],
      failed: [],
    });
    expect(await texts('telegram')).toEqual(['hello']);
    expect(await texts('slack')).toEqual(['hello']);
  });

  it('sends only to chat.connectors, and follows a reload', async () => {
    await boot({ chosen: ['slack'] });
    await api.run('notify', { payload: { text: 'one' } });
    await finished('notify');
    expect([await texts('telegram'), await texts('slack')]).toEqual([[], ['one']]);

    writeFileSync(join(dir, 'agent.yaml'), agentYaml({ chosen: ['telegram'] }));
    expect(await daemon?.reload()).toMatchObject({ ok: true });
    await api.run('notify', { payload: { text: 'two' } });
    await finished('notify', 2);
    expect([await texts('telegram'), await texts('slack')]).toEqual([['two'], ['one']]);
  });

  it.each([
    [true, 2],
    [false, 1],
  ])(
    'a chat that failed (transient: %s) ends in failed after %i attempts',
    async (transient, n) => {
      await boot({
        config: { slack: { fail_send_containing: ['hello'], fail_send_transient: transient } },
      });
      await api.run('notify', { payload: { text: 'hello' } });
      const [run] = await finished('notify');
      expect(run).toMatchObject({
        status: 'succeeded',
        attempt: n,
        result: { delivered: [{ connector: 'telegram' }], failed: [{ connector: 'slack' }] },
      });
      // The repeat found its ref: one message, however many attempts.
      expect(await texts('telegram')).toEqual(['hello']);
      expect(await calls('slack', 'send')).toHaveLength(n);
    },
  );

  it('takes the first answer to a question and closes it in the other chat', async () => {
    await boot();
    await api.run('gate');
    await until(async () => (await calls('slack', 'ask')).length === 1);
    await until(async () => (await calls('telegram', 'ask')).length === 1);
    const [asked] = await calls('slack', 'ask');
    const id = (asked?.result as { message_id: number }).message_id;
    expect(await tap('slack', id, 'Yes')).toMatchObject({ answered: true });

    const [run] = await finished('gate');
    expect(run?.status).toBe('succeeded');
    await until(async () => (await calls('telegram', 'close')).length === 1);
    expect((await calls('telegram', 'close'))[0]).toMatchObject({
      args: { text: 'Answered in slack: Yes' },
      result: { closed: 1 },
    });
    expect(await calls('slack', 'close')).toEqual([]);
  });

  it('keeps one chat.reply when both chats answer at once', async () => {
    await boot();
    await api.run('gate');
    await until(async () => (await calls('slack', 'ask')).length === 1);
    await until(async () => (await calls('telegram', 'ask')).length === 1);
    const idIn = async (c: string): Promise<number> =>
      ((await calls(c, 'ask'))[0]?.result as { message_id: number }).message_id;
    const [t, s] = [await idIn('telegram'), await idIn('slack')];
    await Promise.all([tap('telegram', t, 'Yes'), tap('slack', s, 'No')]);
    await finished('gate');
    expect(await api.listEvents({ type: 'chat.reply' })).toHaveLength(1);
  });

  it('sends a chat_id only to the chat the event came from', async () => {
    await boot();
    await say('slack', '200', 'echo');
    const [run] = await finished('echo');
    expect(run?.status).toBe('succeeded');
    expect(await calls('telegram', 'send')).toEqual([]);
    expect(await texts('slack')).toContain('pong');
  });
});

describe('a chat task on the group', () => {
  it('answers in the chat it was asked in', async () => {
    await boot();
    await say('slack', '200', 'hi');
    const [run] = await finished('assistant');
    expect(run?.result).toMatchObject({
      reply: 'the answer',
      conversation: { connector: 'slack', chat_id: '200' },
    });
    expect(await texts('slack')).toEqual(['the answer']);
    expect(await texts('telegram')).toEqual([]);
  });

  it('answers a replay where its conversation is, and fails one it cannot place', async () => {
    await boot();
    await say('slack', '200', 'hi');
    await finished('assistant');
    const replay = (chat_id: string): Promise<unknown> =>
      api.emit({ type: 'chat.message', source: 'manual', payload: { text: 'again', chat_id } });
    await replay('200');
    await finished('assistant', 2);
    expect(await texts('slack')).toEqual(['the answer', 'the answer']);
    await replay('999');
    const runs = await finished('assistant', 3);
    const failed = runs.filter((r) => r.status === 'failed');
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ attempt: 1 });
    expect(JSON.stringify(failed[0]?.error)).toContain('cannot tell where to answer');
    expect(await texts('telegram')).toEqual([]);
  });

  it('reports an event that began in no chat to every chat', async () => {
    await boot();
    await api.emit({ type: 'news.arrived', source: 'test', payload: {} });
    const [run] = await finished('assistant');
    expect(run?.result).toMatchObject({ conversation: { connector: 'telegram' } });
    expect(await texts('telegram')).toEqual(['the answer']);
    expect(await texts('slack')).toEqual(['the answer']);
  });

  it('opens no turn for a chat that is not chosen', async () => {
    await boot({ chosen: ['telegram'] });
    await say('slack', '200', 'hi');
    const [run] = await finished('assistant');
    expect(run?.result).toMatchObject({ reply: null });
    expect([await texts('telegram'), await texts('slack')]).toEqual([[], []]);
  });
});

describe('a connector named chat', () => {
  it('takes the name: nothing goes to the others', async () => {
    await boot({ connectors: ['chat', 'slack'] });
    await api.run('notify', { payload: { text: 'hello' } });
    const [run] = await finished('notify');
    expect(run?.result).toMatchObject({ chat_id: '100' });
    expect(await texts('chat')).toEqual(['hello']);
    expect(await texts('slack')).toEqual([]);
  });
});
