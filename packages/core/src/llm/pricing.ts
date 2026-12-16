import type { PricingConfig } from './config.js';
import { toolLoopStart } from './conversation.js';
import type { ConverseCall, ConverseMessage, LlmCall, LlmUsage } from './types.js';

/** USD per million tokens, every component known. */
export interface ModelPrice {
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
}

/** OpenAI bills cache writes at the plain input price; only reads are discounted. */
function openai(input: number, cache_read: number, output: number): ModelPrice {
  return { input, output, cache_read, cache_write: input };
}

/**
 * Published prices, USD per Mtok. Anthropic (platform.claude.com/docs/en/about-claude/
 * pricing): cache write 1.25x and cache read 0.1x the input price. OpenAI (developers.
 * openai.com/api/docs/pricing, checked 2026-09-20): the standard tier; the long-context
 * surcharge above 272K input tokens is not modelled. TypeSafe's Jev (openrouter.ai/typesafe,
 * checked 2026-09-21): input only, output free; listed so the worst-case check before a
 * `decide` call has a number, the reported cost still wins after it. Extend or override with
 * `pricing:` in agent.yaml. Other OpenRouter models need no entry: the provider reports each
 * call's cost.
 */
export const BUILTIN_PRICES: Readonly<Record<string, ModelPrice>> = {
  'typesafe/jev-1.13': { input: 0.042, output: 0, cache_read: 0.042, cache_write: 0.042 },
  '~typesafe/jev-latest': { input: 0.042, output: 0, cache_read: 0.042, cache_write: 0.042 },
  'claude-haiku-4-5': { input: 1, output: 5, cache_read: 0.1, cache_write: 1.25 },
  'claude-sonnet-5': { input: 2, output: 10, cache_read: 0.2, cache_write: 2.5 },
  'claude-opus-5': { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 },
  'gpt-6-astra': openai(10, 1, 50),
  'gpt-5.6-terra': openai(2, 0.2, 12),
  'gpt-5.6-luna': openai(0.2, 0.02, 1.2),
  'gpt-5.5': openai(5, 0.5, 30),
  'gpt-5.4': openai(2.5, 0.25, 15),
  'gpt-5.4-mini': openai(0.75, 0.075, 4.5),
  'gpt-5.4-nano': openai(0.2, 0.02, 1.25),
  'gpt-5': openai(1.25, 0.125, 10),
  'gpt-5-mini': openai(0.25, 0.025, 2),
  'gpt-5-nano': openai(0.05, 0.005, 0.4),
};

export type PricingTable = ReadonlyMap<string, ModelPrice>;

export class PricingError extends Error {
  constructor(
    readonly model: string,
    message: string,
  ) {
    super(message);
    this.name = 'PricingError';
  }
}

/**
 * Merges `pricing:` overrides field by field over the built-in table. A model the table
 * does not know needs `input` and `output`; a missing cache price falls back to `input`.
 */
export function resolvePricing(overrides: PricingConfig): PricingTable {
  const out = new Map<string, ModelPrice>(Object.entries(BUILTIN_PRICES));
  for (const [model, partial] of Object.entries(overrides)) {
    const base = out.get(model);
    const input = partial.input ?? base?.input;
    const output = partial.output ?? base?.output;
    if (input === undefined || output === undefined) {
      throw new PricingError(
        model,
        `pricing.${model}: "input" and "output" are required for a model the built-in table does not know`,
      );
    }
    out.set(model, {
      input,
      output,
      cache_read: partial.cache_read ?? base?.cache_read ?? input,
      cache_write: partial.cache_write ?? base?.cache_write ?? input,
    });
  }
  return out;
}

/** Message Batches bill every token at half the listed price (cache prices included). */
export const BATCH_PRICE_FACTOR = 0.5;

/** `price` with every component at the batch rate. */
export function batchPrice(price: ModelPrice): ModelPrice {
  return {
    input: price.input * BATCH_PRICE_FACTOR,
    output: price.output * BATCH_PRICE_FACTOR,
    cache_read: price.cache_read * BATCH_PRICE_FACTOR,
    cache_write: price.cache_write * BATCH_PRICE_FACTOR,
  };
}

export function costUsd(price: ModelPrice, usage: LlmUsage): number {
  return (
    (usage.input * price.input +
      usage.output * price.output +
      usage.cacheRead * price.cache_read +
      usage.cacheWrite * price.cache_write) /
    1e6
  );
}

/**
 * A pessimistic token count for the worst-case budget check: 3 ASCII characters per
 * token, and one token per UTF-16 code unit outside ASCII, because CJK text and emoji
 * cost close to one token per character (#79). It is an estimate, not a bound: rare
 * characters and dense ASCII (hex, base64) can cost more, and the post-call check
 * catches that.
 */
export function estimateInputTokens(text: string): number {
  let ascii = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) < 0x80) {
      ascii += 1;
    }
  }
  return Math.ceil(ascii / 3) + (text.length - ascii);
}

/**
 * The worst-case usage of one completion: the system prompt is sent as a cacheable block,
 * so on a cache miss it is billed at the cache-write price; the input and the output
 * schema (billed as input) at the input price; `maxTokens` of output.
 */
export function estimateCallUsage(
  req: Pick<LlmCall, 'system' | 'input' | 'outputSchema' | 'maxTokens'>,
): LlmUsage {
  const schema = req.outputSchema === undefined ? '' : JSON.stringify(req.outputSchema);
  return {
    input: estimateInputTokens(req.input) + estimateInputTokens(schema),
    output: req.maxTokens,
    cacheRead: 0,
    cacheWrite: estimateInputTokens(req.system ?? ''),
  };
}

/**
 * The system prompt a provider adds when a request has tools, in tokens: Anthropic lists
 * 286 to 675 for its current models with tool choice `auto` or `none` (Haiku 4.5: 496,
 * Sonnet 5: 354, Opus 5: 286; platform.claude.com/docs/en/about-claude/pricing, checked
 * 2026-12-16). The margin also covers the short results an adapter adds for tool calls
 * that were never answered.
 */
export const TOOL_USE_SYSTEM_TOKENS = 700;

/**
 * The worst-case usage of one call of a tool-use conversation: a cache miss. Everything is
 * counted in the order it is sent (the tool-use system prompt and the tools, the system
 * blocks, the messages); what lies up to the last cache mark is billed at the cache-write
 * price, the rest at the input price, plus `maxTokens` of output. A turn of the tool loop in
 * progress (`toolLoopStart`) counts with its raw content, because its thinking goes back to
 * the provider; an earlier one with its text and tool calls. The provider may evict the
 * cache at any time, so a call can cost this much however warm the conversation was.
 */
export function estimateConverseUsage(
  req: Pick<ConverseCall, 'system' | 'messages' | 'tools' | 'maxTokens'>,
): LlmUsage {
  let prefix = 0;
  let total =
    req.tools.length === 0
      ? 0
      : TOOL_USE_SYSTEM_TOKENS + estimateInputTokens(JSON.stringify(req.tools));
  const add = (tokens: number, cache: boolean | undefined): void => {
    total += tokens;
    if (cache === true) {
      prefix = total;
    }
  };
  for (const b of req.system) {
    add(estimateInputTokens(b.text), b.cache);
  }
  const loopStart = toolLoopStart(req.messages);
  req.messages.forEach((m, i) => {
    add(estimateInputTokens(messageText(m, i > loopStart)), m.cache);
  });
  return { input: total - prefix, output: req.maxTokens, cacheRead: 0, cacheWrite: prefix };
}

/** What a message puts on the wire, as text to estimate. */
function messageText(m: ConverseMessage, inLoop: boolean): string {
  if (m.role === 'user') {
    return m.content.map((p) => (p.type === 'text' ? p.text : p.content)).join('');
  }
  if (inLoop && m.raw !== undefined) {
    return JSON.stringify(m.raw.content);
  }
  return m.text + (m.toolCalls.length === 0 ? '' : JSON.stringify(m.toolCalls));
}

/** `YYYY-MM-DD` of the UTC day; the daily budget window (docs/internal/model-actions.md). */
export function utcDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** ISO timestamp of the UTC midnight starting `d`'s day. */
export function startOfUtcDay(d: Date): string {
  return `${utcDay(d)}T00:00:00.000Z`;
}
