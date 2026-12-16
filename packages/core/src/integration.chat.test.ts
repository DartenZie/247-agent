/**
 * The fake chat connector (`test/fixtures/fake-chat.ts`) with its opt-in behaviour on, on
 * a real daemon: `chat.sent` per message and per part, `ref` across a restart, `typing`,
 * `tap_only`, and the `calls` log tests read. Its default behaviour is covered by the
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

const AGENT = `
db: state.db
socket: core.sock
tasks: tasks.yaml
defaults: { retry: { attempts: 1 } }
connectors:
  - name: chat
    exec: [node, ${FIXTURES}fake-chat.ts]
    emits: [chat.reply, chat.sent]
    ops: [send, ask, typing]
    config: { emit_sent: true, split_at: 12, delay_ms: 10, chat_id: "42" }
`;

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
});
