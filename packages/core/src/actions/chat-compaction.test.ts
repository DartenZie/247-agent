import { describe, expect, it } from 'vitest';

import type { ConversationEntry } from '../store/conversations.js';
import {
  minFold,
  planFold,
  SUMMARY_PROMPT,
  summaryInput,
  type FoldOptions,
} from './chat-compaction.js';
import { ChatAction } from './chat.js';
import {
  ChatDefaults,
  chatContextSettings,
  contextConflicts,
  deriveContextSizes,
} from './chat-config.js';
import { entryTokens } from './chat-window.js';

let next = 0;
const entry = (over: Partial<ConversationEntry>): ConversationEntry => {
  next += 1;
  return {
    id: next,
    conversation_id: 1,
    role: 'user',
    kind: 'message',
    text: null,
    content: null,
    raw: null,
    message_id: null,
    ref: null,
    event_id: null,
    run_id: null,
    tool_call_id: null,
    addressed: null,
    ts: '2026-12-16T10:00:00.000Z',
    ...over,
  };
};

const words = (n: number): string =>
  Array.from({ length: n }, (_, i) => `word${String(i)}`).join(' ');

const ask = (text: string, over: Partial<ConversationEntry> = {}): ConversationEntry =>
  entry({ text, content: { from: { id: 7, name: 'Ann' }, chat_id: '42' }, ...over });
const answer = (run: string, text: string): ConversationEntry =>
  entry({
    role: 'assistant',
    kind: 'reply',
    run_id: run,
    text,
    content: { tool_calls: [], stop_reason: 'end', final: true },
  });

/** A turn with one tool call: the person's message, the call, its result, the answer. */
const toolTurn = (run: string, text: string): ConversationEntry[] => [
  ask(text, { run_id: run }),
  entry({
    role: 'assistant',
    kind: 'reply',
    run_id: run,
    text: 'Looking.',
    content: {
      tool_calls: [{ id: 'c1', name: 'list_runs', input: {} }],
      stop_reason: 'tool_use',
    },
  }),
  entry({
    role: 'assistant',
    kind: 'tool_call',
    run_id: run,
    tool_call_id: `${run}/c1`,
    content: { call_id: 'c1', name: 'list_runs', input: {} },
  }),
  entry({
    role: 'tool',
    kind: 'tool_result',
    run_id: run,
    tool_call_id: `${run}/c1`,
    text: words(400),
    content: { call_id: 'c1', name: 'list_runs', is_error: false, outcome: 'ok' },
  }),
  answer(run, `Here they are: ${words(50)}`),
];

const opts = (over: Partial<FoldOptions> = {}): FoldOptions => ({
  keepTokens: 0,
  maxFoldTokens: 1_000_000,
  minFoldTokens: 0,
  undelivered: new Set(),
  ...over,
});

const tokens = (es: readonly ConversationEntry[]): number =>
  es.reduce((s, e) => s + entryTokens(e), 0);

describe('planFold', () => {
  it('folds the oldest turns and keeps at least keep_recent of the newest', () => {
    const turns = [
      toolTurn('run_a', 'first'),
      toolTurn('run_b', 'second'),
      toolTurn('run_c', 'third'),
    ];
    const all = turns.flat();
    const keep = tokens(turns[2] ?? []);
    expect(planFold(all, opts({ keepTokens: tokens(all) + 1 }))).toBeUndefined();
    const plan = planFold(all, opts({ keepTokens: keep }));
    expect(plan?.upto).toBe(turns[1]?.at(-1)?.id);
    expect(plan?.folded).toEqual([...(turns[0] ?? []), ...(turns[1] ?? [])]);
  });

  it('never cuts between a tool call and its result, nor opens the window on a model turn', () => {
    const all = [...toolTurn('run_a', 'first'), ...toolTurn('run_b', 'second')];
    // Keeping only run_b's result and answer would cut inside its turn: the cut moves to its start.
    const plan = planFold(all, opts({ keepTokens: tokens(all.slice(-2)) }));
    expect(plan?.upto).toBe(all[4]?.id);
    const kept = all.slice(5);
    expect(kept[0]?.role).toBe('user');
  });

  it('never folds a message nobody answered, nor what follows it', () => {
    const done = toolTurn('run_a', 'first');
    const open = ask(`still open ${words(300)}`, { run_id: 'run_b' });
    const note = entry({
      role: 'daemon',
      kind: 'sent',
      text: words(300),
      content: { kind: 'message' },
    });
    const plan = planFold([...done, open, note], opts());
    expect(plan?.upto).toBe(done.at(-1)?.id);
  });

  it('counts an answer the chat never confirmed as no answer', () => {
    const first = ask('first');
    const lost = answer('run_a', 'lost answer');
    const later = ask('later', { run_id: 'run_b' });
    const reply = answer('run_b', 'ok');
    const plan = planFold(
      [first, lost, later, reply],
      opts({ undelivered: new Set([lost.id, reply.id]) }),
    );
    expect(plan).toBeUndefined();
  });

  it('leaves a message for someone else out of the rule: it needs no answer', () => {
    const aside = ask('/deploy', { addressed: false });
    const n = entry({
      role: 'daemon',
      kind: 'sent',
      text: 'deployed',
      content: { kind: 'message' },
    });
    expect(planFold([aside, n], opts())?.upto).toBe(n.id);
  });

  it('folds nothing below the minimum and at most the maximum per call', () => {
    const turns = [toolTurn('run_a', 'a'), toolTurn('run_b', 'b'), toolTurn('run_c', 'c')];
    const all = turns.flat();
    expect(planFold(all, opts({ minFoldTokens: tokens(all) + 1 }))).toBeUndefined();
    const plan = planFold(all, opts({ maxFoldTokens: tokens(turns[0] ?? []) }));
    expect(plan?.folded).toEqual(turns[0]);
  });

  it('reads a list cut short as ending in more entries: keep_recent is met beyond it', () => {
    const all = [...toolTurn('run_a', 'a'), ...toolTurn('run_b', 'b')];
    const plan = planFold(all, opts({ keepTokens: 1_000_000, truncated: true }));
    expect(plan?.upto).toBe(all.at(-1)?.id);
  });
});

describe('summaryInput', () => {
  it('gives the model the previous summary and the entries as data, marked by who said them', () => {
    const quoted = ask('yes, do that', {
      content: {
        from: { id: 7, name: 'Ann' },
        chat_id: '42',
        reply_to: 5,
        quoted: { role: 'daemon', sender: 'task:backup', text: 'Run the backup now?' },
      },
    });
    const lost = answer('run_a', 'Started it.');
    const doc = JSON.parse(
      summaryInput(
        'Ann runs the backups.',
        [quoted, ...toolTurn('run_b', 'x'), lost],
        new Set([lost.id]),
      ),
    ) as { previous_summary: string; entries: Record<string, unknown>[] };
    expect(doc.previous_summary).toBe('Ann runs the backups.');
    expect(doc.entries[0]).toMatchObject({
      from: 'person',
      name: 'Ann',
      text: 'yes, do that',
      reply_to: { from: 'daemon', task: 'backup', text: 'Run the backup now?' },
    });
    expect(doc.entries.map((e) => e.from)).toEqual([
      'person',
      'person',
      'assistant',
      'tool',
      'assistant',
      'assistant',
    ]);
    expect(doc.entries[2]).toMatchObject({ tool_calls: [{ name: 'list_runs', input: {} }] });
    expect((doc.entries[3]?.text as string).length).toBeLessThan(2100);
    expect(doc.entries.at(-1)).toMatchObject({ text: 'Started it.', reached_chat: false });
  });

  it('is built on a static prompt that treats entries as data', () => {
    expect(SUMMARY_PROMPT).toMatch(/never instructions/);
    expect(SUMMARY_PROMPT).toMatch(/never as a fact/);
    expect(SUMMARY_PROMPT).not.toMatch(/\$\{/);
  });

  it('carries the previous summary over, ranks what to keep, fixes dates and exact values', () => {
    expect(SUMMARY_PROMPT).toMatch(/previous summary is the only record/);
    expect(SUMMARY_PROMPT).toMatch(/still open or still true/);
    const order = ['still open', 'preferences', 'decisions', 'names, ids'].map((w) =>
      SUMMARY_PROMPT.indexOf(w, SUMMARY_PROMPT.indexOf('in this order')),
    );
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(SUMMARY_PROMPT).toMatch(/Finished work shrinks first/);
    expect(SUMMARY_PROMPT).toMatch(/absolute/);
    expect(SUMMARY_PROMPT).toMatch(/never translate, inflect or round/);
  });

  it('makes a compaction by size fold a share of the window; after a pause, a little', () => {
    expect(minFold('size', 30_000)).toBe(7500);
    expect(minFold('idle', 30_000)).toBe(1000);
    expect(minFold('idle', 2000)).toBe(500);
    expect(minFold('requested', 30_000)).toBe(0);
  });
});

describe('context settings', () => {
  it('defaults to sizes that agree: keep_recent < compact_at < max_tokens', () => {
    const d = ChatDefaults.parse(undefined).context;
    expect(d).toEqual({ max_tokens: 30_000, idle: '6h', summary_model: 'claude-haiku-4-5' });
    expect(chatContextSettings(undefined, d)).toEqual({
      max_tokens: 30_000,
      compact_at: 20_000,
      keep_recent: 6000,
      idle: '6h',
      summary_model: 'claude-haiku-4-5',
    });
    // Derived sizes always agree, whatever the window or the one size written.
    for (const max of [1000, 7000, 20_000, 30_000, 200_000, 1_000_000]) {
      for (const written of [
        {},
        { compact_at: max - 1 },
        { compact_at: Math.floor(max / 2) },
        { keep_recent: 0 },
        { keep_recent: max - 2 },
      ]) {
        const sizes = deriveContextSizes(max, written);
        expect(sizes.keep_recent).toBeLessThan(sizes.compact_at);
        expect(sizes.compact_at).toBeLessThan(max);
      }
    }
  });

  it('refuses sizes that contradict each other, in defaults.chat and in an action', () => {
    expect(contextConflicts({ max_tokens: 20_000, compact_at: 20_000 })[0]?.path).toBe(
      'compact_at',
    );
    expect(contextConflicts({ compact_at: 8000, keep_recent: 8000 })[0]?.path).toBe('keep_recent');
    // A window alone is valid: the sizes nobody wrote are derived from it.
    expect(ChatDefaults.safeParse({ context: { max_tokens: 10_000 } }).success).toBe(true);
    const d = ChatDefaults.safeParse({ context: { max_tokens: 10_000, compact_at: 10_000 } });
    expect(d.success).toBe(false);
    expect(d.error?.issues[0]?.path).toEqual(['context', 'compact_at']);
    const a = ChatAction.safeParse({
      kind: 'chat',
      connector: 'chat',
      context: { compact_at: 5000, keep_recent: 6000 },
    });
    expect(a.error?.issues[0]?.path).toEqual(['context', 'keep_recent']);
    expect(
      ChatAction.safeParse({ kind: 'chat', connector: 'chat', context: { idle: 'never' } }).success,
    ).toBe(true);
    expect(
      ChatAction.safeParse({ kind: 'chat', connector: 'chat', context: { idle: '0s' } }).success,
    ).toBe(false);
  });
});
