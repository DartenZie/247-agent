import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { bindModelInputs, type ModelInput } from './model-inputs.js';
import { purgeStore } from './retention.js';
import { openStore, type Store } from './store.js';

let dir: string;
let store: Store;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'oa-inputs-'));
  store = openStore(join(dir, 'state.db'));
  store.events.insert({
    id: 'evt_1',
    type: 'chat.message',
    source: 'tg',
    ts: '2026-01-01T00:00:00.000Z',
    correlation_id: 'cor_1',
    parent_id: null,
    dedup_key: null,
    depth: 0,
    origin: null,
    payload: {},
  });
  for (const id of ['run_1', 'run_2']) {
    store.runs.insertQueued({
      id,
      task: id === 'run_1' ? 'assistant' : 'other',
      event_id: 'evt_1',
      correlation_id: 'cor_1',
      created_at: '2026-01-01T00:00:00.000Z',
    });
  }
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const msg = (text: string, cache = false): Record<string, unknown> => ({
  role: 'user',
  content: [{ type: 'text', text }],
  ...(cache ? { cache: true } : {}),
});

const call = (messages: Record<string, unknown>[], system = 'Be brief.'): ModelInput => ({
  kind: 'converse',
  provider: 'anthropic',
  model: 'claude-sonnet-5',
  system: [{ text: system, cache: true }],
  messages: messages as never,
  tools: [{ name: 'list_runs', description: 'runs', inputSchema: { type: 'object' } }],
  tool_choice: 'auto',
  max_tokens: 4096,
  effort: 'low',
});

const rows = (): { name: string; base: number | null; keep: number; input: string }[] =>
  store.db.prepare('SELECT name, base, keep, input FROM model_inputs ORDER BY id').all() as never;

describe('model inputs', () => {
  it('rebuilds each call whole while storing only what the call before it lacks', () => {
    const history = Array.from({ length: 50 }, (_, i) =>
      msg(`message ${String(i)} ${'x'.repeat(200)}`),
    );
    const first = call([...history, msg('tail', true)]);
    const second = call([...history, msg('tail'), msg('tool result', true)]);
    const third = call(
      [...history, msg('tail'), msg('tool result'), msg('more', true)],
      'Changed.',
    );
    const at = '2026-01-01T00:00:01.000Z';
    store.modelInputs.record('run_1', 'reply:1', first, at);
    store.modelInputs.record('run_1', 'reply:2', second, at);
    store.modelInputs.record(
      'run_1',
      'summary:size',
      {
        kind: 'call',
        provider: 'anthropic',
        model: 'claude-haiku-4-5',
        system: 'Sum.',
        input: '{}',
        max_tokens: 2048,
      },
      at,
    );
    store.modelInputs.record('run_1', 'reply:3', third, at);

    expect(store.modelInputs.forRun('run_1').map((r) => [r.name, r.input])).toEqual([
      ['reply:1', first],
      ['reply:2', second],
      ['summary:size', expect.objectContaining({ kind: 'call', input: '{}' })],
      ['reply:3', third],
    ]);
    const stored = rows();
    // The second keeps the 50 messages of the first and stores the moved cache mark and the new one.
    expect(stored[1]).toMatchObject({ base: 1, keep: 50 });
    expect(JSON.parse(stored[1]?.input ?? '{}')).toMatchObject({ system: null, tools: null });
    expect((JSON.parse(stored[1]?.input ?? '{}') as { messages: unknown[] }).messages).toHaveLength(
      2,
    );
    // The third extends the second (the summary call is no base), with its own system.
    expect(stored[3]).toMatchObject({ base: 2, keep: 51 });
    expect(JSON.parse(stored[3]?.input ?? '{}')).toMatchObject({ system: [{ text: 'Changed.' }] });
    const total = stored.reduce((s, r) => s + r.input.length, 0);
    expect(total).toBeLessThan(JSON.stringify(first).length * 1.2);
    expect(store.modelInputs.forRun('run_2')).toEqual([]);
  });

  it('replaces a call recorded again, and keeps a later call that extended it whole', () => {
    const at = '2026-01-01T00:00:01.000Z';
    store.modelInputs.record('run_1', 'reply:1', call([msg('a'), msg('b')]), at);
    store.modelInputs.record('run_1', 'reply:2', call([msg('a'), msg('b'), msg('c')]), at);
    store.modelInputs.record('run_1', 'reply:1', call([msg('a'), msg('B')]), at);
    expect(store.modelInputs.forRun('run_1').map((r) => r.input)).toEqual([
      call([msg('a'), msg('B')]),
      call([msg('a'), msg('b'), msg('c')]),
    ]);
  });

  it('forgets a call refused before it was sent, keeping a later call whole; reads one by name', () => {
    const at = '2026-01-01T00:00:01.000Z';
    store.modelInputs.record('run_1', 'reply:1', call([msg('a'), msg('b')]), at);
    store.modelInputs.record('run_1', 'reply:2', call([msg('a'), msg('b'), msg('c')]), at);
    store.modelInputs.record('run_2', 'reply:1', call([msg('x')]), at);
    store.modelInputs.discard('run_1', 'reply:1');
    store.modelInputs.discard('run_1', 'reply:9');
    expect(store.modelInputs.forRun('run_1').map((r) => [r.name, r.input])).toEqual([
      ['reply:2', call([msg('a'), msg('b'), msg('c')])],
    ]);
    expect(store.modelInputs.forRun('run_2', 'reply:1').map((r) => r.input)).toEqual([
      call([msg('x')]),
    ]);
    expect(store.modelInputs.forRun('run_2', 'reply:2')).toEqual([]);
    // Dependents are found by run and base, on the (run_id, name) index: no table scan.
    const plan = store.db
      .prepare('EXPLAIN QUERY PLAN SELECT * FROM model_inputs WHERE run_id = ? AND base = ?')
      .all('run_1', 1) as { detail: string }[];
    expect(plan.map((p) => p.detail).join(' ')).toMatch(/USING INDEX/);
  });

  it("goes on the shorter clock: retention.conversations takes a kept run's inputs", async () => {
    const at = '2026-01-01T00:00:01.000Z';
    store.modelInputs.record('run_1', 'reply:1', call([msg('a')]), at);
    store.modelInputs.record('run_2', 'reply:1', call([msg('b')]), at);
    store.runs.setStatus('run_1', 'succeeded', { finished_at: '2026-01-01T00:00:02.000Z' });
    // run_2 is still active: its inputs stay whatever their age.
    await purgeStore(store, new Date('2026-06-01T00:00:00.000Z'), {
      eventsMs: undefined,
      runsMs: undefined,
      ledgerMs: undefined,
      workspacesMs: undefined,
      conversationsMs: 86_400_000,
      intervalMs: 3_600_000,
    });
    expect(store.modelInputs.forRun('run_1')).toEqual([]);
    expect(store.runs.getById('run_1')).toBeDefined();
    expect(store.modelInputs.forRun('run_2')).toHaveLength(1);
  });

  it('redacts secrets before it stores, never throws, and goes with its run', async () => {
    const errors: unknown[] = [];
    const port = bindModelInputs(store.modelInputs, 'run_1', {
      hide: () => [['tok-secret-123', '[secret:token]']],
      now: () => '2026-01-01T00:00:01.000Z',
      onError: (err) => errors.push(err),
    });
    port.record('reply:1', call([msg('the token is tok-secret-123')]));
    port.discard('reply:7'); // nothing to forget: no error
    expect(JSON.stringify(store.modelInputs.forRun('run_1'))).not.toContain('tok-secret-123');
    expect(JSON.stringify(store.modelInputs.forRun('run_1'))).toContain('[secret:token]');
    bindModelInputs(store.modelInputs, 'run_missing', {
      hide: () => [],
      now: () => 'x',
      onError: (err) => errors.push(err),
    }).record('reply:1', call([]));
    expect(errors).toHaveLength(1);

    store.runs.setStatus('run_1', 'succeeded', { finished_at: '2026-01-01T00:00:02.000Z' });
    await purgeStore(store, new Date('2026-06-01T00:00:00.000Z'), {
      eventsMs: undefined,
      runsMs: 86_400_000,
      ledgerMs: 86_400_000,
      workspacesMs: undefined,
      conversationsMs: undefined,
      intervalMs: 3_600_000,
    });
    expect(store.modelInputs.forRun('run_1')).toEqual([]);
    expect(store.runs.getById('run_1')).toBeUndefined();
  });
});
