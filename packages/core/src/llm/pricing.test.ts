import { describe, expect, it } from 'vitest';

import type { ConverseMessage } from './types.js';
import {
  BUILTIN_PRICES,
  costUsd,
  estimateConverseUsage,
  estimateInputTokens,
  PricingError,
  TOOL_USE_SYSTEM_TOKENS,
  resolvePricing,
  startOfUtcDay,
  utcDay,
} from './pricing.js';

describe('resolvePricing', () => {
  it('starts from the built-in table and merges overrides field by field', () => {
    const t = resolvePricing({ 'claude-sonnet-5': { output: 12 } });
    expect(t.get('claude-sonnet-5')).toEqual({ ...BUILTIN_PRICES['claude-sonnet-5'], output: 12 });
    expect(t.get('claude-haiku-4-5')).toEqual(BUILTIN_PRICES['claude-haiku-4-5']);
  });

  it('needs input and output for an unknown model and defaults cache prices to input', () => {
    expect(() => resolvePricing({ 'gpt-x': { output: 2 } })).toThrow(PricingError);
    expect(resolvePricing({ 'gpt-x': { input: 0.5, output: 2 } }).get('gpt-x')).toEqual({
      input: 0.5,
      output: 2,
      cache_read: 0.5,
      cache_write: 0.5,
    });
  });

  it('knows TypeSafe Jev, input only', () => {
    const t = resolvePricing({});
    const jev = t.get('typesafe/jev-1.13');
    if (jev === undefined) {
      throw new Error('unreachable');
    }
    expect(jev).toEqual({ input: 0.042, output: 0, cache_read: 0.042, cache_write: 0.042 });
    expect(t.get('~typesafe/jev-latest')).toEqual(jev);
    expect(
      costUsd(jev, {
        input: 1000,
        output: 500,
        cacheRead: 0,
        cacheWrite: 0,
      }),
    ).toBeCloseTo(0.000042, 9);
  });
});

describe('costUsd and helpers', () => {
  it('prices each component per million tokens', () => {
    const price = { input: 1, output: 5, cache_read: 0.1, cache_write: 1.25 };
    expect(
      costUsd(price, { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 }),
    ).toBeCloseTo(1);
    expect(
      costUsd(price, { input: 1000, output: 100, cacheRead: 10_000, cacheWrite: 2000 }),
    ).toBeCloseTo(0.001 + 0.0005 + 0.001 + 0.0025);
  });

  it('estimates pessimistically and cuts days at UTC midnight', () => {
    expect(estimateInputTokens('')).toBe(0);
    expect(estimateInputTokens('abcd')).toBe(2);
    const d = new Date('2026-09-19T23:59:59.999Z');
    expect(utcDay(d)).toBe('2026-09-19');
    expect(startOfUtcDay(d)).toBe('2026-09-19T00:00:00.000Z');
  });

  it('counts a token per character outside ASCII, so CJK and emoji input is not under-counted (#79)', () => {
    expect(estimateInputTokens('数据处理')).toBe(4);
    expect(estimateInputTokens('한국어')).toBe(3);
    // An emoji is two UTF-16 code units and costs at least as many tokens.
    expect(estimateInputTokens('😀')).toBe(2);
    // ASCII keeps 3 chars per token; the rest adds one each.
    expect(estimateInputTokens('abcdef数')).toBe(3);
  });
});

describe('estimateConverseUsage', () => {
  const tools = [{ name: 't', description: 'd', inputSchema: { type: 'object' } }];
  const toolsTok = TOOL_USE_SYSTEM_TOKENS + estimateInputTokens(JSON.stringify(tools));

  it('bills everything up to the last cache mark as a cache write and the rest as input', () => {
    const u = estimateConverseUsage({
      tools,
      system: [{ text: 'a'.repeat(300) }, { text: 'b'.repeat(300), cache: true }],
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'c'.repeat(30) }], cache: true },
        { role: 'assistant', text: 'd'.repeat(30), toolCalls: [] },
        {
          role: 'user',
          content: [
            { type: 'tool_result', toolCallId: 'x', content: 'e'.repeat(30) },
            { type: 'text', text: 'ř'.repeat(5) },
          ],
        },
      ],
      maxTokens: 500,
    });
    expect(u).toEqual({
      input: 10 + 10 + 5,
      output: 500,
      cacheRead: 0,
      cacheWrite: toolsTok + 210,
    });
  });

  it('bills all input at the input price without a mark', () => {
    const u = estimateConverseUsage({
      tools: [],
      system: [{ text: 'a'.repeat(30) }],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'b'.repeat(30) }] }],
      maxTokens: 1,
    });
    expect(u).toEqual({ input: 20, output: 1, cacheRead: 0, cacheWrite: 0 });
  });

  it('counts the raw content of the turns of the loop in progress, the text of earlier ones', () => {
    const call = { id: 't1', name: 'list_runs', input: {} };
    const raw = {
      format: 'anthropic',
      content: [{ type: 'thinking', signature: 's'.repeat(3000) }],
    };
    const user = { role: 'user' as const, content: [{ type: 'text' as const, text: 'go' }] };
    const answer = {
      role: 'user' as const,
      content: [
        { type: 'tool_result' as const, toolCallId: 't1', content: 'ok' },
        { type: 'text' as const, text: 'go' },
      ],
    };
    const calling = { role: 'assistant' as const, text: 'ok', toolCalls: [call], raw };
    const done = { role: 'assistant' as const, text: 'ok', toolCalls: [], raw };
    const rawTok = estimateInputTokens(JSON.stringify(raw.content));
    const callTok = estimateInputTokens('ok' + JSON.stringify([call]));
    const usage = (messages: ConverseMessage[]): number =>
      estimateConverseUsage({ tools: [], system: [], messages, maxTokens: 0 }).input;
    // A reply after a fresh user turn ended the loop: text only.
    expect(usage([user, done, user])).toBe(3);
    // A user message with the results continues the loop: the calling turn counts raw.
    expect(usage([user, calling, answer])).toBe(1 + rawTok + 2);
    // A loop that ended before the last fresh user turn counts as text.
    expect(usage([user, calling, answer, done, user])).toBe(1 + callTok + 2 + 1 + 1);
  });
});
