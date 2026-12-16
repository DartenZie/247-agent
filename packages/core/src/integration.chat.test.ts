/**
 * The fake chat connector (`test/fixtures/fake-chat.ts`) with its opt-in behaviour on, on
 * a real daemon: `chat.sent` per message and per part, `ref` across a restart, `typing`,
 * `tap_only`, the `calls` log tests read, `chat_id`, `ref` semantics as on the real
 * connector, and a question nobody answers. Its default behaviour is covered by the
 * other integration tests, which leave the new keys unset.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ApiClient } from './api/client.js';
import { startDaemon, type Daemon } from './daemon.js';
import { createLogger } from './log.js';

const FIXTURES = new URL('../test/fixtures/', import.meta.url).pathname;

const agent = (config: string) => `
db: state.db
socket: core.sock
tasks: tasks.yaml
defaults: { retry: { attempts: 1 } }
connectors:
  - name: chat
    exec: [node, ${FIXTURES}fake-chat.ts]
    emits: [chat.reply, chat.sent]
    ops: [send, ask, typing]
    config: ${config}
`;
const AGENT = agent('{ emit_sent: true, split_at: 12, delay_ms: 10, chat_id: "42" }');

const TASKS = `
tasks:
  - name: say
    trigger: { kind: manual }
    action:
      kind: connector
      connector: chat
      op: send
      args: { text: "\${event.payload.text}", ref: "\${event.payload.ref}", correlation_id: "\${event.correlation_id}" }
  - name: question
    trigger: { kind: manual }
    action:
      kind: connector
      connector: chat
      op: ask
      args: { text: "Deploy?", ref: q1, tap_only: true, options: [Yes, No] }
  - name: say_to
    trigger: { kind: manual }
    action:
      kind: connector
      connector: chat
      op: send
      args: { text: "\${event.payload.text}", chat_id: "\${event.payload.chat}", ref: "\${event.payload.ref}", correlation_id: c1 }
  - name: ask_to
    trigger: { kind: manual }
    action:
      kind: connector
      connector: chat
      op: ask
      args: { text: "\${event.payload.text}", chat_id: "\${event.payload.chat}", ref: "\${event.payload.ref}", correlation_id: c1 }
  - name: busy
    trigger: { kind: manual }
    action: { kind: connector, connector: chat, op: typing, args: {} }
`;

let dir: string;
let daemon: Daemon;
let api: ApiClient;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'oa-ichat-'));
  writeFileSync(join(dir, 'agent.yaml'), AGENT);
  writeFileSync(join(dir, 'tasks.yaml'), TASKS);
  await boot();
});

afterEach(async () => {
  await daemon.stop();
  rmSync(dir, { recursive: true, force: true });
});

async function boot(): Promise<void> {
  daemon = await startDaemon({
    configFile: join(dir, 'agent.yaml'),
    log: createLogger({ level: 'error', sink: () => undefined }),
  });
  api = new ApiClient({ socketPath: daemon.config.socket });
  await until(() => daemon.core.supervisor?.status().every((s) => s.state === 'up') ?? false);
}

async function until(pred: () => Promise<boolean> | boolean, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await pred())) {
    if (Date.now() > end) {
      throw new Error('timed out waiting');
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function finished(task: string, payload: Record<string, string> = {}) {
  const { run } = await api.run(task, { payload });
  await until(async () =>
    ['succeeded', 'failed', 'cancelled'].includes((await api.getRun(run.id)).status),
  );
  await daemon.core.executor.idle();
  return api.getRun(run.id);
}

const sentEvents = async () =>
  (await api.listEvents({ type: 'chat.sent', limit: 100 })).map((e) => ({
    dedup_key: e.dedup_key,
    correlation_id: e.correlation_id,
    ...(e.payload as Record<string, unknown>),
  }));

describe('fake chat connector, opt-in behaviour', () => {
  it('splits, reports, remembers refs across a restart and logs every call', async () => {
    const first = await finished('say', { text: 'first part\n\nsecond part', ref: 'turn-1' });
    expect(first.status).toBe('succeeded');
    expect(first.result).toEqual({ message_id: 1, chat_id: '42', message_ids: [1, 2] });
    expect(await sentEvents()).toEqual([
      expect.objectContaining({
        dedup_key: 'chat:sent:42:1',
        correlation_id: first.correlation_id,
        kind: 'message',
        text: 'first part',
        ref: 'turn-1',
        part: 1,
        parts: 2,
      }),
      expect.objectContaining({ dedup_key: 'chat:sent:42:2', text: 'second part', part: 2 }),
    ]);

    await daemon.stop();
    await boot();

    const again = await finished('say', { text: 'first part\n\nsecond part', ref: 'turn-1' });
    expect(again.result).toEqual(first.result);
    const asked = await finished('question');
    expect(asked.result).toEqual({ message_id: 3, chat_id: '42', options: ['Yes', 'No'] });
    expect(await finished('busy')).toMatchObject({
      status: 'succeeded',
      result: { chat_id: '42' },
    });

    expect((await api.getState('chat', 'sent'))?.value).toEqual(['first part\n\nsecond part']);
    const sent = await sentEvents();
    expect(sent).toHaveLength(3);
    expect(sent[2]).toMatchObject({ kind: 'question', tap_only: true, options: ['Yes', 'No'] });
    await until(async () => (await api.listEvents({ type: 'chat.reply' })).length === 1);
    const calls = (await api.getState('chat', 'calls'))?.value as { op: string }[];
    expect(calls.map((c) => c.op)).toEqual(['send', 'send', 'ask', 'typing']);
  });

  it('acts on the chat_id, judges a repeated ref as the real connector does, and can stay silent', async () => {
    await daemon.stop();
    writeFileSync(
      join(dir, 'agent.yaml'),
      agent(
        '{ emit_sent: true, auto_reply: false, delay_ms: 10, chat_id: "42", allowed_chat_ids: ["7"] }',
      ),
    );
    await boot();

    const sent = await finished('say_to', { text: 'hi', chat: '7', ref: 'r1' });
    expect(sent.result).toEqual({ message_id: 1, chat_id: '7', message_ids: [1] });
    expect(await sentEvents()).toEqual([
      expect.objectContaining({ dedup_key: 'chat:sent:7:1', chat_id: '7', text: 'hi' }),
    ]);
    const refused = await finished('say_to', { text: 'hi', chat: '8', ref: 'r2' });
    expect(refused.status).toBe('failed');
    expect(refused.error).toMatch(/allowed_chat_ids/);

    // Another message under the same ref: the first result, nothing posted or emitted.
    const other = await finished('say_to', { text: 'bye', chat: '7', ref: 'r1' });
    expect(other.result).toEqual(sent.result);
    expect((await api.getState('chat', 'sent'))?.value).toEqual(['hi']);
    expect(await sentEvents()).toHaveLength(1);

    const crossed = await finished('ask_to', { text: 'hi', chat: '7', ref: 'r1' });
    expect(crossed.status).toBe('failed');
    expect(crossed.error).toMatch(/ref "r1" was used by send/);

    const asked = await finished('ask_to', { text: 'Deploy?', chat: '42', ref: 'q9' });
    expect(asked.result).toMatchObject({ message_id: 2, chat_id: '42' });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await api.listEvents({ type: 'chat.reply' })).toEqual([]);
  });
});
