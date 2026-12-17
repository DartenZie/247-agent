import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createLogger, startDaemon, type Daemon } from '@247-agent/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { main } from '../cli.js';
import type { Io } from '../io.js';

let dir: string;
let daemon: Daemon;
let out: string[];
let err: string[];
const io: Io = {
  out: (l) => out.push(l),
  err: (l) => err.push(l),
  readStdin: () => Promise.resolve(''),
};

const oa = async (...args: string[]): Promise<number> => {
  out = [];
  err = [];
  return main([...args, '--socket', daemon.config.socket], io);
};

/** A conversation as a chat turn would leave it: two messages, an answer, a summary, inputs. */
function seed(status: 'running' | 'succeeded'): void {
  const db = daemon.core.store.db;
  daemon.core.store.events.insert({
    id: 'evt_1',
    type: 'chat.message',
    source: 'chat',
    ts: '2026-12-16T10:00:00.000Z',
    correlation_id: 'cor_1',
    parent_id: null,
    dedup_key: null,
    depth: 0,
    origin: null,
    payload: { text: 'hello', chat_id: '42' },
  });
  daemon.core.store.runs.insertQueued({
    id: 'run_1',
    task: 'assistant',
    event_id: 'evt_1',
    correlation_id: 'cor_1',
    created_at: '2026-12-16T10:00:00.000Z',
  });
  daemon.core.store.runs.setStatus('run_1', status, {});
  db.prepare(
    `INSERT INTO conversations (connector, chat_id, cursor, summary, summary_upto, held_by, input_tokens, last_activity, created_at)
     VALUES ('chat', '42', 1, 'Ann asked about backups.', 1, 'run_1', 21000, '2026-12-16T10:00:02.000Z', '2026-12-16T09:00:00.000Z')`,
  ).run();
  const entry = db.prepare(
    `INSERT INTO conversation_entries (conversation_id, role, kind, text, content, run_id, ts)
     VALUES (1, ?, ?, ?, ?, 'run_1', ?)`,
  );
  entry.run(
    'user',
    'message',
    'is the backup done?',
    '{"from":{"id":7,"name":"Ann"}}',
    '2026-12-16T10:00:00.000Z',
  );
  entry.run(
    'user',
    'message',
    'hello',
    '{"from":{"id":7,"name":"Ann"}}',
    '2026-12-16T10:00:01.000Z',
  );
  entry.run('assistant', 'reply', 'Yes, at 3:00.', '{"final":true}', '2026-12-16T10:00:02.000Z');
  // The answer reached the chat: a person's message before it is answered.
  db.prepare(
    "INSERT INTO conversation_message_ids (conversation_id, message_id, entry_id) VALUES (1, '900', 3)",
  ).run();
  daemon.core.store.state.put('chat_notes_1', 'lang', 'English', '2026-12-16T10:00:02.000Z');
  daemon.core.store.modelInputs.record(
    'run_1',
    'reply:1',
    {
      kind: 'converse',
      provider: 'anthropic',
      model: 'claude-sonnet-5',
      system: [{ text: 'You help.' }],
      messages: [{ role: 'user', content: [{ type: 'text', text: '{"text":"hello"}' }] }],
      tools: [],
      max_tokens: 4096,
      effort: 'low',
    },
    '2026-12-16T10:00:01.500Z',
  );
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'oa-cli-chat-'));
  writeFileSync(
    join(dir, 'tasks.yaml'),
    'tasks:\n  - name: ok\n    trigger: { kind: manual }\n    action: { kind: shell, cmd: ["true"] }\n',
  );
  writeFileSync(join(dir, 'agent.yaml'), 'db: state.db\nsocket: core.sock\n');
  daemon = await startDaemon({
    configFile: join(dir, 'agent.yaml'),
    log: createLogger({ sink: () => undefined }),
  });
});

afterEach(async () => {
  await daemon.stop();
  rmSync(dir, { recursive: true, force: true });
});

describe('oa chat (#316)', () => {
  it('lists conversations and shows one with its summary and notes', async () => {
    expect(await oa('chat', 'ls')).toBe(0);
    expect(out).toEqual(['no conversations']);
    seed('succeeded');
    expect(await oa('chat', 'ls')).toBe(0);
    expect(out).toEqual(['   1  chat  chat=42  2026-12-16T10:00:02.000Z  held_by=run_1']);
    expect(await oa('chat', 'ls', '--json')).toBe(0);
    expect(JSON.parse(out[0] ?? '{}')).toMatchObject({ conversations: [{ id: 1, chat_id: '42' }] });

    expect(await oa('chat', 'show', '1')).toBe(0);
    expect(out).toContain('summary     up to entry #1');
    expect(out).toContain('    Ann asked about backups.');
    expect(out).toContain('input       21000 tokens in the last call');
    expect(out).toContain('    lang: "English"');
  });

  it('prints every entry, the summarised ones too, and the model input of a run', async () => {
    seed('succeeded');
    expect(await oa('chat', 'log', '1')).toBe(0);
    expect(out).toEqual([
      '2026-12-16T10:00:00.000Z  #1  Ann',
      '    is the backup done?',
      '2026-12-16T10:00:01.000Z  #2  Ann',
      '    hello',
      '2026-12-16T10:00:02.000Z  #3  assistant  run=run_1',
      '    Yes, at 3:00.',
    ]);
    expect(await oa('chat', 'log', '1', '--after', '2', '--json')).toBe(0);
    expect(out.map((l) => (JSON.parse(l) as { id: number }).id)).toEqual([3]);
    expect(await oa('chat', 'log', '1', '--last', '2', '--json')).toBe(0);
    expect(out.map((l) => (JSON.parse(l) as { id: number }).id)).toEqual([2, 3]);
    expect(await oa('chat', 'log', '1', '--last', '2', '-n', '2')).toBe(2);

    expect(await oa('chat', 'input', 'run_1')).toBe(0);
    expect(out[0]).toBe(
      '2026-12-16T10:00:01.500Z  reply:1  anthropic/claude-sonnet-5  max_tokens=4096  effort=low  tool_choice=-',
    );
    expect(out).toContain('  tools: -');
    // A system block's text as written, under a line saying which block it is.
    expect(out.slice(1, 4)).toEqual(['  system:', '    [block 1]', '        You help.']);
    expect(await oa('chat', 'input', 'run_1', '--call', 'reply:1', '--json')).toBe(0);
    expect(JSON.parse(out[0] ?? '{}')).toMatchObject({
      run_id: 'run_1',
      inputs: [{ name: 'reply:1', input: { kind: 'converse', system: [{ text: 'You help.' }] } }],
    });
    expect(await oa('chat', 'input', 'run_1', '--call', 'summary:size')).toBe(1);
    expect(await oa('chat', 'input', 'run_none')).toBe(1);
    expect(err[0]).toMatch(/unknown run/);
  });

  it('asks for a compaction, and resets the window only when no turn holds the conversation', async () => {
    seed('running');
    expect(await oa('chat', 'compact', '1')).toBe(0);
    expect(out).toEqual(['conversation 1: compaction asked; its next turn makes it']);
    expect(await oa('chat', 'reset', '1')).toBe(1);
    expect(err[0]).toMatch(/^daemon: conversation 1 is held by run run_1/);

    daemon.core.store.runs.setStatus('run_1', 'succeeded', {
      finished_at: '2026-12-16T10:00:03.000Z',
    });
    expect(await oa('chat', 'reset', '1', '--json')).toBe(0);
    expect(JSON.parse(out[0] ?? '{}')).toMatchObject({
      conversation: {
        summary: null,
        summary_upto: 3,
        input_tokens: null,
        compact_requested_at: null,
      },
    });
    expect(await oa('chat', 'log', '1', '--json')).toBe(0);
    expect(out).toHaveLength(3);
  });

  it('follows the exit-code conventions on bad input', async () => {
    expect(await oa('chat', 'show', 'x')).toBe(2);
    expect(await oa('chat', 'show', '9')).toBe(1);
    expect(err[0]).toMatch(/unknown conversation "9"/);
    expect(await oa('chat', 'nope')).toBe(2);
    expect(await oa('chat', 'log', '1', '--after', '-1')).toBe(2);
    expect(await main(['chat', '--help'], io)).toBe(0);
  });
});
