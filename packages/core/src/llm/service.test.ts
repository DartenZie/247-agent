import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { isRetryable, NonRetryableError } from '../actions/types.js';
import { createBus, type EventBus } from '../bus/bus.js';
import { testEnv, type TestEnv } from '../bus/testing.js';
import { Metrics } from '../metrics.js';
import { staticSecrets } from '../secrets/secrets.js';
import type { RunRecord } from '../store/types.js';
import { Batches, type ProviderConfigParsed } from './config.js';
import { BudgetExceededError, ProviderUnavailableError, UnpricedModelError } from './errors.js';
import { resolvePricing } from './pricing.js';
import { BUDGET_EXCEEDED, LlmService, type LlmServiceOptions } from './service.js';
import { createAnthropicProvider } from './anthropic.js';
import { createOpenRouterProvider } from './openrouter.js';
import {
  fakeConverseResponse,
  fakeProviderFactory,
  recordingFetch,
  type FakeProvider,
} from './testing.js';
import { LLM_BATCH_ENDED } from '../bus/matcher.js';
import type {
  BatchStatus,
  ConverseCall,
  DecideCall,
  DecideResponse,
  LlmCall,
  LlmResponse,
} from './types.js';

let env: TestEnv;
let bus: EventBus;
let fake: FakeProvider;
let runs = 0;

const providers: Record<string, ProviderConfigParsed> = {
  anthropic: { type: 'anthropic', api_key: '${secrets.anthropic_key}', headers: {} },
  router: {
    type: 'openrouter',
    api_key: '${secrets.router_key}',
    headers: { 'X-Title': '${env.APP}', 'X-Secret': '${secrets.router_key}' },
  },
  nokey: { type: 'anthropic', api_key: '${secrets.missing}', headers: {} },
};

function service(over: Partial<LlmServiceOptions> = {}): LlmService {
  return new LlmService({
    store: env.store,
    bus,
    clock: env.clock,
    log: env.log,
    secrets: staticSecrets({ anthropic_key: 'sk-ant', router_key: 'sk-or' }),
    env: { APP: '247' },
    configDir: env.dir,
    providers,
    pricing: resolvePricing({}),
    defaults: { max_tokens: 1024 },
    budgets: {},
    factories: { anthropic: fake.factory, openrouter: fake.factory },
    ...over,
  });
}

/** A queued run the ledger rows can reference (foreign keys are on). */
function run(task = 'classify'): RunRecord {
  runs += 1;
  const id = `run_${String(runs)}`;
  const event = bus.publish({ type: 'x.y', source: 'test' });
  if (event.status !== 'inserted') {
    throw new Error('unreachable');
  }
  env.store.runs.insertQueued({
    id,
    task,
    event_id: event.event.id,
    correlation_id: event.event.correlation_id,
    created_at: env.clock.now().toISOString(),
  });
  const r = env.store.runs.getById(id);
  if (r === undefined) {
    throw new Error('unreachable');
  }
  return r;
}

const usage = (input: number, output: number): LlmResponse => ({
  output: { kind: 'x' },
  usage: { input, output, cacheRead: 0, cacheWrite: 0 },
  stopReason: 'end',
});

function call(
  s: LlmService,
  over: Partial<LlmCall> = {},
  r: RunRecord = run(),
): ReturnType<LlmService['call']> {
  return s.call(
    {
      provider: 'anthropic',
      model: 'claude-haiku-4-5',
      input: 'classify this',
      maxTokens: 100,
      ...over,
    },
    { run: r, task: r.task, signal: new AbortController().signal, log: env.log },
  );
}

const events = (type: string) => env.store.events.listAfter(0, 100).filter((e) => e.type === type);

beforeEach(() => {
  env = testEnv();
  bus = createBus({ store: env.store, clock: env.clock, log: env.log });
  fake = fakeProviderFactory(usage(1000, 100)); // haiku: $0.001 + $0.0005
});

afterEach(() => {
  env.close();
});

describe('LlmService.call', () => {
  it('resolves the key per call, prices from the table, writes the ledger row and logs no secret', async () => {
    const s = service();
    const res = await call(s, { system: 'be brief', effort: 'low' });
    expect(res.usd).toBeCloseTo(0.0015);
    expect(res.priced_by).toBe('table');
    expect(res.output).toEqual({ kind: 'x' });
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]?.provider).toEqual({
      name: 'anthropic',
      type: 'anthropic',
      apiKey: 'sk-ant',
      baseUrl: undefined,
      headers: {},
    });
    expect(fake.requests[0]?.req).toMatchObject({
      model: 'claude-haiku-4-5',
      system: 'be brief',
      input: 'classify this',
      maxTokens: 100,
      effort: 'low',
    });
    const rows = env.store.ledger.listByRun('run_1');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      task: 'classify',
      provider: 'anthropic',
      model: 'claude-haiku-4-5',
      in_tok: 1000,
      out_tok: 100,
      usd: expect.closeTo(0.0015, 6) as number,
      priced_by: 'table',
      ts: '2026-09-19T10:00:00.000Z',
    });
    expect(JSON.stringify(rows) + JSON.stringify(env.lines)).not.toContain('sk-ant');
    expect(env.lines.find((l) => l.msg === 'llm.call')).toMatchObject({
      provider: 'anthropic',
      in_tok: 1000,
      out_tok: 100,
      stop_reason: 'end',
    });
  });

  it('logs why a billed response was unusable on its llm.call line (#162)', async () => {
    fake = fakeProviderFactory({
      output: null,
      usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0 },
      stopReason: 'end',
      error: 'anthropic: failed to parse the structured output as JSON: Unexpected token "h"',
    });
    const r = run();
    const res = await call(service(), {}, r);
    expect(res.error).toMatch(/failed to parse/);
    expect(env.store.ledger.listByRun(r.id)).toHaveLength(1);
    const line = env.lines.find((l) => l.msg === 'llm.call');
    expect(line).toMatchObject({
      error: 'anthropic: failed to parse the structured output as JSON: Unexpected token "h"',
      stop_reason: 'end',
    });
    expect(JSON.stringify(line)).not.toContain('classify this');
    expect(JSON.stringify(line)).not.toContain('sk-ant');
  });

  it('leaves error off the llm.call line of a usable response (#162)', async () => {
    await call(service());
    expect(env.lines.find((l) => l.msg === 'llm.call')).not.toHaveProperty('error');
  });

  it('renders provider headers from env and secrets', async () => {
    const s = service();
    await call(s, { provider: 'router' });
    expect(fake.requests[0]?.provider.headers).toEqual({ 'X-Title': '247', 'X-Secret': 'sk-or' });
  });

  it('fails non-retryably on an unknown provider, a missing adapter, an unpriced model or a missing secret', async () => {
    const s = service({ factories: { anthropic: fake.factory } });
    await expect(call(s, { provider: 'nope' })).rejects.toThrow(ProviderUnavailableError);
    await expect(call(s, { provider: 'router' })).rejects.toThrow(/no adapter in this build/);
    await expect(call(s, { model: 'claude-9' })).rejects.toThrow(UnpricedModelError);
    const missing = call(s, { provider: 'nokey' });
    await expect(missing).rejects.toThrow(NonRetryableError);
    await expect(missing).rejects.toThrow(/secret "missing" is not set/);
    expect(fake.requests).toHaveLength(0);
    for (const p of [call(s, { provider: 'nope' }), call(s, { model: 'claude-9' })]) {
      await p.catch((err: unknown) => {
        expect(isRetryable(err)).toBe(false);
      });
    }
  });

  it('refuses before the call when the worst case would exceed the run budget', async () => {
    const s = service();
    // 13 chars → 5 input tokens ($0.000005) + 100 output tokens ($0.0005) = worst case $0.000505.
    await expect(call(s, { maxUsd: 0.0005 })).rejects.toThrow(/worst case/);
    expect(fake.requests).toHaveLength(0);
    expect(env.store.ledger.sumSince('2000-01-01')).toBe(0);
    await expect(call(s, { maxUsd: 0.01 })).resolves.toMatchObject({ priced_by: 'table' });
  });

  it('prices the system prompt at the cache-write rate in the worst case (#79)', async () => {
    fake = fakeProviderFactory(usage(5, 100));
    const s = service();
    // 300 chars → 100 system tokens at $1.25/Mtok ($0.000125) + 5 input + 100 output tokens
    // = worst case $0.00063; at the plain input rate it would be $0.000605 and pass.
    await expect(call(s, { system: 'x'.repeat(300), maxUsd: 0.00062 })).rejects.toThrow(
      /worst case \$0\.0006/,
    );
    expect(fake.requests).toHaveLength(0);
    await expect(call(s, { system: 'x'.repeat(300), maxUsd: 0.00064 })).resolves.toBeDefined();
  });

  it('counts CJK input at a token per character in the worst case (#79)', async () => {
    const s = service();
    // 300 CJK chars → 300 input tokens ($0.0003) + 100 output ($0.0005) = $0.0008.
    await expect(call(s, { input: '数'.repeat(300), maxUsd: 0.0007 })).rejects.toThrow(
      /worst case/,
    );
    expect(fake.requests).toHaveLength(0);
  });

  it('counts the output schema as input in the worst case (#79)', async () => {
    const s = service();
    // A 600-char schema adds ~200 input tokens ($0.0002) to 5 input + 100 output ($0.000505).
    const outputSchema = { description: 'x'.repeat(600) };
    await expect(call(s, { outputSchema, maxUsd: 0.0006 })).rejects.toThrow(/worst case/);
    expect(fake.requests).toHaveLength(0);
  });

  it('fails the run when the actual cost overruns the budget, keeping the row', async () => {
    fake = fakeProviderFactory(usage(10_000, 100)); // $0.0105, the estimate was $0.0005
    const s = service();
    const r = run();
    await expect(call(s, { maxUsd: 0.005 }, r)).rejects.toThrow(BudgetExceededError);
    expect(env.store.ledger.sumForRun(r.id)).toBeCloseTo(0.0105);
    // A later call in the same run is refused before spending anything more.
    await expect(call(s, { maxUsd: 0.005 }, r)).rejects.toThrow(/already spent/);
    expect(fake.requests).toHaveLength(1);
  });

  it('trips the daily breaker once, refuses further calls and resets at UTC midnight', async () => {
    const s = service({ budgets: { daily_usd: 0.002 } });
    // First call is allowed (nothing spent yet) and crosses the cap: result returned, event emitted.
    await expect(call(s)).resolves.toMatchObject({ usd: expect.closeTo(0.0015, 6) as number });
    await expect(call(s)).resolves.toBeDefined();
    expect(events(BUDGET_EXCEEDED)).toHaveLength(1);
    expect(events(BUDGET_EXCEEDED)[0]).toMatchObject({
      source: 'core',
      dedup_key: 'budget:daily:2026-09-19',
      payload: { scope: 'daily', day: '2026-09-19', limit_usd: 0.002 },
    });
    // Now over the cap: refused without contacting the provider, no second event.
    await expect(call(s)).rejects.toThrow(/daily budget/);
    expect(fake.requests).toHaveLength(2);
    expect(events(BUDGET_EXCEEDED)).toHaveLength(1);
    expect(env.lines.filter((l) => l.msg === BUDGET_EXCEEDED)).toHaveLength(1);
    // The next UTC day starts fresh.
    env.clock.set('2026-09-20T00:00:00.000Z');
    await expect(call(s)).resolves.toBeDefined();
    expect(fake.requests).toHaveLength(3);
  });

  it('counts the worst case of calls in flight against the daily cap', async () => {
    // Each worst case is ~$0.000505 (5 input + 100 output tokens): two fit under $0.001.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    fake = fakeProviderFactory(async () => {
      await gate;
      return usage(1000, 100);
    });
    const s = service({ budgets: { daily_usd: 0.001 } });
    const calls = Array.from({ length: 8 }, () => call(s));
    release();
    const settled = await Promise.allSettled(calls);
    expect(settled.filter((r) => r.status === 'fulfilled')).toHaveLength(2);
    const refused = settled.filter((r) => r.status === 'rejected');
    expect(refused).toHaveLength(6);
    expect(refused[0]?.reason).toBeInstanceOf(BudgetExceededError);
    expect(fake.requests).toHaveLength(2);
  });

  it('releases the reservation of a call that failed', async () => {
    let fail = true;
    fake = fakeProviderFactory(() => {
      if (fail) {
        throw new Error('upstream down');
      }
      return usage(1000, 100);
    });
    // One worst case (~$0.000505) reaches this cap: a leaked hold would refuse the retry.
    const s = service({ budgets: { daily_usd: 0.0005 } });
    await expect(call(s)).rejects.toThrow(/upstream down/);
    expect(env.store.ledger.sumSince('2000-01-01')).toBe(0);
    fail = false;
    await expect(call(s)).resolves.toBeDefined();
  });

  it('uses the cost an OpenRouter-type provider reports, and fails when it reports none', async () => {
    fake = fakeProviderFactory({
      ...usage(500, 50),
      usage: { input: 500, output: 50, cacheRead: 0, cacheWrite: 0, reportedUsd: 0.042 },
    });
    const s = service();
    const res = await call(s, { provider: 'router', model: 'vendor/some-model' });
    expect(res).toMatchObject({ usd: 0.042, priced_by: 'provider' });

    fake = fakeProviderFactory(usage(500, 50));
    const s2 = service();
    const r = run();
    await expect(call(s2, { provider: 'router', model: 'vendor/other' }, r)).rejects.toThrow(
      UnpricedModelError,
    );
    expect(env.store.ledger.listByRun(r.id)[0]).toMatchObject({ usd: 0, priced_by: 'unpriced' });
  });

  it('counts a row ledgered unpriced, and only that one (#90)', async () => {
    const metrics = new Metrics();
    fake = fakeProviderFactory({
      ...usage(500, 50),
      usage: { input: 500, output: 50, cacheRead: 0, cacheWrite: 0, reportedUsd: 0.042 },
    });
    await call(service({ metrics }), { provider: 'router', model: 'vendor/some-model' });
    fake = fakeProviderFactory(usage(500, 50));
    await expect(
      call(service({ metrics }), { provider: 'router', model: 'vendor/other' }),
    ).rejects.toThrow(UnpricedModelError);
    const unpriced = (model: string) =>
      metrics.registry.value('oa_model_calls_unpriced_total', {
        provider: 'router',
        model,
        task: 'classify',
      });
    expect(unpriced('vendor/other')).toBe(1);
    expect(unpriced('vendor/some-model')).toBeUndefined();
  });

  it('ledgers a reported cost far below the table price but warns and counts it (#128)', async () => {
    const metrics = new Metrics();
    // haiku at the table: 1000 in + 100 out = $0.0015; the provider reports $0.
    fake = fakeProviderFactory({
      ...usage(1000, 100),
      usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, reportedUsd: 0 },
    });
    const r = run('triage');
    const res = await call(service({ metrics }), { provider: 'router' }, r);
    expect(res).toMatchObject({ usd: 0, priced_by: 'provider' });
    expect(env.store.ledger.listByRun(r.id)[0]).toMatchObject({ usd: 0, priced_by: 'provider' });
    expect(env.lines.find((l) => l.msg === 'llm.cost_below_table')).toMatchObject({
      level: 'warn',
      task: 'triage',
      provider: 'router',
      model: 'claude-haiku-4-5',
      reported_usd: 0,
      table_usd: expect.closeTo(0.0015, 6) as number,
    });
    const below = metrics.registry.value('oa_model_cost_below_table_total', {
      provider: 'router',
      model: 'claude-haiku-4-5',
      task: 'triage',
    });
    expect(below).toBe(1);
    expect(
      metrics.registry.value('oa_model_cost_below_table_usd_total', {
        provider: 'router',
        model: 'claude-haiku-4-5',
        task: 'triage',
      }),
    ).toBeCloseTo(0.0015);
  });

  it('stays quiet when the reported cost is near the table price or the model has no price (#128)', async () => {
    const metrics = new Metrics();
    fake = fakeProviderFactory({
      ...usage(1000, 100),
      usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, reportedUsd: 0.0012 },
    });
    await call(service({ metrics }), { provider: 'router' });
    fake = fakeProviderFactory({
      ...usage(1000, 100),
      usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, reportedUsd: 0 },
    });
    await call(service({ metrics }), { provider: 'router', model: 'vendor/some-model' });
    expect(env.lines.filter((l) => l.msg === 'llm.cost_below_table')).toHaveLength(0);
    expect(
      metrics.registry.value('oa_model_cost_below_table_total', {
        provider: 'router',
        model: 'claude-haiku-4-5',
        task: 'classify',
      }),
    ).toBeUndefined();
  });
});

/** A provider that answers only when the request's signal aborts, rejecting with its reason. */
function hanging(): FakeProvider {
  const never = (signal: AbortSignal): Promise<never> =>
    new Promise((_, reject) => {
      signal.addEventListener('abort', () => {
        reject(signal.reason as Error);
      });
    });
  return fakeProviderFactory(
    (req) => never(req.signal),
    (req) => never(req.signal),
  );
}

describe('LlmService: a call aborted in flight (#78)', () => {
  it('ledgers the worst case of an aborted call, so a retry spends from the same cap', async () => {
    fake = hanging();
    const s = service();
    const r = run();
    const ac = new AbortController();
    const pending = s.call(
      { provider: 'anthropic', model: 'claude-haiku-4-5', input: 'classify this', maxTokens: 100 },
      { run: r, task: r.task, signal: ac.signal, log: env.log },
    );
    ac.abort(new Error('timed out after 5s'));
    await expect(pending).rejects.toThrow('timed out after 5s');
    // 13 chars → 5 input tokens + 100 output tokens = worst case $0.000505.
    expect(env.store.ledger.listByRun(r.id)).toMatchObject([
      {
        provider: 'anthropic',
        model: 'claude-haiku-4-5',
        in_tok: 5,
        out_tok: 100,
        priced_by: 'estimate',
      },
    ]);
    expect(env.store.ledger.sumForRun(r.id)).toBeCloseTo(0.000505, 9);
    expect(env.lines.find((l) => l.msg === 'llm.call')).toMatchObject({
      priced_by: 'estimate',
      aborted: true,
    });
    // The retry sees the abandoned spend: two worst cases no longer fit $0.0008.
    fake = fakeProviderFactory(usage(1000, 100));
    await expect(call(service(), { maxUsd: 0.0008 }, r)).rejects.toThrow(/worst case/);
  });

  it('ledgers the system prompt of an aborted call as cache-write tokens (#79)', async () => {
    fake = hanging();
    const s = service();
    const r = run();
    const ac = new AbortController();
    const pending = s.call(
      {
        provider: 'anthropic',
        model: 'claude-haiku-4-5',
        system: 'x'.repeat(300),
        input: 'classify this',
        maxTokens: 100,
      },
      { run: r, task: r.task, signal: ac.signal, log: env.log },
    );
    ac.abort(new Error('timed out after 5s'));
    await expect(pending).rejects.toThrow('timed out after 5s');
    // 100 system tokens at $1.25/Mtok + 5 input + 100 output = $0.00063.
    expect(env.store.ledger.listByRun(r.id)).toMatchObject([
      { in_tok: 5, out_tok: 100, cache_write: 100, priced_by: 'estimate' },
    ]);
    expect(env.store.ledger.sumForRun(r.id)).toBeCloseTo(0.00063, 9);
  });

  it('ledgers an aborted decide at its input-only worst case', async () => {
    fake = hanging();
    const s = service();
    const r = run();
    const ac = new AbortController();
    const pending = s.decide(
      {
        provider: 'router',
        model: 'typesafe/jev-1.13',
        state: { a: 1 },
        questions: { urgent: { type: 'noul', instructions: 'Urgent?' } },
      },
      { run: r, task: r.task, signal: ac.signal, log: env.log },
    );
    ac.abort(new Error('stopped'));
    await expect(pending).rejects.toThrow('stopped');
    const rows = env.store.ledger.listByRun(r.id);
    expect(rows).toMatchObject([{ model: 'typesafe/jev-1.13', out_tok: 0, priced_by: 'estimate' }]);
    expect(rows[0]?.in_tok).toBeGreaterThan(0);
    expect(rows[0]?.usd).toBeGreaterThan(0);
  });

  it('ledgers an aborted call to a model without a table price at $0', async () => {
    fake = hanging();
    const s = service();
    const r = run();
    const ac = new AbortController();
    const pending = s.call(
      { provider: 'router', model: 'vendor/no-price', input: 'classify this', maxTokens: 100 },
      { run: r, task: r.task, signal: ac.signal, log: env.log },
    );
    ac.abort(new Error('stopped'));
    await expect(pending).rejects.toThrow('stopped');
    expect(env.store.ledger.listByRun(r.id)).toMatchObject([
      { in_tok: 5, out_tok: 100, usd: 0, priced_by: 'estimate' },
    ]);
  });
});

describe('LlmService.call: billed responses without a usable structured output', () => {
  const schema = { type: 'object', required: ['kind'], properties: { kind: { type: 'string' } } };

  function anthropicReply(stop: string, content: unknown[]): Record<string, unknown> {
    return {
      id: 'msg_01',
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-5',
      content,
      stop_reason: stop,
      stop_sequence: null,
      usage: { input_tokens: 50_000, output_tokens: 4096 },
    };
  }

  function overHttp(reply: unknown): LlmService {
    const { fetch } = recordingFetch(reply);
    return service({
      factories: {
        anthropic: createAnthropicProvider({ fetch }),
        openrouter: createOpenRouterProvider({ fetch }),
      },
    });
  }

  it.each([
    ['a truncated response', 'max_tokens', [{ type: 'text', text: '{"kind":"gen' }], 'max_tokens'],
    ['a refusal', 'refusal', [{ type: 'text', text: 'I cannot help with that.' }], 'refusal'],
    [
      'a context-window truncation',
      'model_context_window_exceeded',
      [{ type: 'text', text: '{"kind":"gen' }],
      'context_window',
    ],
    ['malformed JSON', 'end_turn', [{ type: 'text', text: '{oops' }], 'end'],
  ])('anthropic: ledgers %s and returns its stop reason', async (_, stop, content, want) => {
    const s = overHttp(anthropicReply(stop, content));
    const r = run();
    const res = await call(
      s,
      { model: 'claude-sonnet-5', maxTokens: 4096, outputSchema: schema },
      r,
    );
    expect(res).toMatchObject({ output: null, stopReason: want });
    const rows = env.store.ledger.listByRun(r.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ in_tok: 50_000, out_tok: 4096, priced_by: 'table' });
    expect(rows[0]?.usd).toBeGreaterThan(0);
  });

  it('openrouter: ledgers the reported cost of malformed JSON and says why it is unusable', async () => {
    const s = overHttp({
      id: 'gen-01',
      object: 'chat.completion',
      created: 0,
      model: 'acme/model',
      choices: [
        {
          index: 0,
          finish_reason: 'stop',
          logprobs: null,
          message: { role: 'assistant', content: '{oops', refusal: null },
        },
      ],
      usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, cost: 0.42 },
    });
    const r = run();
    const res = await call(s, { provider: 'router', model: 'acme/model', outputSchema: schema }, r);
    expect(res).toMatchObject({ output: null, stopReason: 'end', usd: 0.42 });
    expect(res.error).toMatch(/failed to parse the structured output/);
    expect(env.store.ledger.listByRun(r.id)).toEqual([
      expect.objectContaining({ usd: 0.42, priced_by: 'provider' }),
    ]);
  });
});

describe('LlmService.decide', () => {
  const QUESTIONS: DecideCall['questions'] = {
    kind: { type: 'choice', instructions: 'What?', criteria: { a: 'A', b: 'B' } },
    urgent: { type: 'noul', instructions: 'Urgent?' },
  };
  const decision = (reportedUsd?: number): DecideResponse => ({
    answers: {
      kind: { type: 'choice', choice: 'a', confidence: 0.9 },
      urgent: { type: 'noul', noul: 0.2 },
    },
    usage: { input: 1000, output: 0, cacheRead: 0, cacheWrite: 0, reportedUsd },
    id: 'gen-dec-1',
    provider: 'TypeSafe',
  });

  function decide(
    s: LlmService,
    over: Partial<DecideCall> = {},
    r: RunRecord = run('triage'),
  ): ReturnType<LlmService['decide']> {
    return s.decide(
      {
        provider: 'router',
        model: 'typesafe/jev-1.13',
        state: 'classify this',
        questions: QUESTIONS,
        ...over,
      },
      { run: r, task: r.task, signal: new AbortController().signal, log: env.log },
    );
  }

  it('calls the adapter, ledgers the reported cost and logs the question count, never the state', async () => {
    fake = fakeProviderFactory(usage(1, 1), decision(0.000042));
    const s = service();
    const r = run('triage');
    const res = await decide(s, {}, r);
    expect(res).toMatchObject({ usd: 0.000042, priced_by: 'provider', id: 'gen-dec-1' });
    expect(res.answers.kind).toEqual({ type: 'choice', choice: 'a', confidence: 0.9 });
    expect(fake.requests).toHaveLength(0);
    expect(fake.decides).toHaveLength(1);
    expect(fake.decides[0]?.provider).toMatchObject({ name: 'router', apiKey: 'sk-or' });
    expect(fake.decides[0]?.req).toMatchObject({
      model: 'typesafe/jev-1.13',
      state: 'classify this',
      questions: QUESTIONS,
    });
    expect(env.store.ledger.listByRun(r.id)[0]).toMatchObject({
      task: 'triage',
      provider: 'router',
      model: 'typesafe/jev-1.13',
      in_tok: 1000,
      out_tok: 0,
      usd: 0.000042,
      priced_by: 'provider',
    });
    const line = env.lines.find((l) => l.msg === 'llm.decide');
    expect(line).toMatchObject({
      provider: 'router',
      in_tok: 1000,
      questions: 2,
      upstream: 'TypeSafe',
    });
    expect(JSON.stringify(line)).not.toContain('classify this');
    expect(JSON.stringify(env.lines)).not.toContain('sk-or');
  });

  it('prices from the built-in Jev entry when no cost is reported', async () => {
    fake = fakeProviderFactory(usage(1, 1), decision());
    const res = await decide(service());
    expect(res.usd).toBeCloseTo(0.000042, 9);
    expect(res.priced_by).toBe('table');
  });

  it('refuses before the call on the worst case, the run cap and the daily cap', async () => {
    fake = fakeProviderFactory(usage(1, 1), decision(0.001));
    const s = service({ budgets: { daily_usd: 0.0015 } });
    // The body is ~150 chars → ~50 tokens at $0.042/Mtok ≈ $0.0000021.
    await expect(decide(s, { maxUsd: 0.000001 })).rejects.toThrow(/worst case/);
    expect(fake.decides).toHaveLength(0);
    const r = run('triage');
    await expect(decide(s, { maxUsd: 0.01 }, r)).resolves.toMatchObject({ usd: 0.001 });
    await expect(decide(s, { maxUsd: 0.0005 }, r)).rejects.toThrow(/already spent/);
    await expect(decide(s)).resolves.toBeDefined();
    expect(events(BUDGET_EXCEEDED)).toHaveLength(1);
    await expect(decide(s)).rejects.toThrow(/daily budget/);
    expect(fake.decides).toHaveLength(2);
  });

  it('fails non-retryably on a provider whose type has no Decisions API', async () => {
    fake = fakeProviderFactory(usage(1, 1)); // no decide method: an anthropic-style adapter
    const s = service();
    const p = decide(s, { provider: 'anthropic' });
    await expect(p).rejects.toThrow(ProviderUnavailableError);
    await expect(p).rejects.toThrow(/cannot run decide actions/);
    expect(env.store.ledger.sumSince('2000-01-01')).toBe(0);
  });

  it('fails when the model is unpriced and the provider reports no cost, keeping the row at $0', async () => {
    fake = fakeProviderFactory(usage(1, 1), decision());
    const r = run('triage');
    await expect(decide(service(), { model: 'typesafe/jev-9' }, r)).rejects.toThrow(
      UnpricedModelError,
    );
    expect(env.store.ledger.listByRun(r.id)[0]).toMatchObject({ usd: 0, priced_by: 'unpriced' });
  });
});

describe('LlmService agent turns (checkBudget + record)', () => {
  const cctx = (r: RunRecord) => ({
    run: r,
    task: r.task,
    signal: new AbortController().signal,
    log: env.log,
  });

  it('records a reported cost under the connector name, then prices tokens from the table', () => {
    const s = service();
    const r = run('agent_task');
    const first = s.record(
      {
        provider: 'claude',
        model: 'claude-sonnet-5',
        maxUsd: 1,
        usage: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, reportedUsd: 0.05 },
      },
      cctx(r),
    );
    expect(first).toMatchObject({ usd: 0.05, priced_by: 'provider' });
    const second = s.record(
      {
        provider: 'claude',
        model: 'claude-sonnet-5',
        maxUsd: 1,
        usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0 },
      },
      cctx(r),
    );
    expect(second.priced_by).toBe('table');
    expect(second.usd).toBeCloseTo(0.003); // sonnet: 1000 in at $2/M + 100 out at $10/M
    expect(env.store.ledger.listByRun(r.id)).toMatchObject([
      { provider: 'claude', model: 'claude-sonnet-5', usd: 0.05, priced_by: 'provider' },
      { provider: 'claude', model: 'claude-sonnet-5', priced_by: 'table' },
    ]);
    expect(env.lines.filter((l) => l.msg === 'agent.turn')).toHaveLength(2);
    expect(env.lines.at(-1)).toMatchObject({
      msg: 'agent.turn',
      run_usd: expect.closeTo(0.053, 4) as number,
    });
  });

  it('warns when an agent reports $0 for a turn of a priced model (#128)', () => {
    const s = service();
    const r = run('agent_task');
    const res = s.record(
      {
        provider: 'claude',
        model: 'claude-sonnet-5',
        usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, reportedUsd: 0 },
      },
      cctx(r),
    );
    expect(res).toMatchObject({ usd: 0, priced_by: 'provider' });
    expect(env.lines.find((l) => l.msg === 'llm.cost_below_table')).toMatchObject({
      level: 'warn',
      task: 'agent_task',
      provider: 'claude',
      model: 'claude-sonnet-5',
      reported_usd: 0,
      table_usd: expect.closeTo(0.003, 6) as number,
    });
  });

  it('fails an unpriced turn and an overrun, keeping the rows', () => {
    const s = service();
    const r = run();
    expect(() =>
      s.record(
        {
          provider: 'gemini',
          model: 'gemini-x',
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
        },
        cctx(r),
      ),
    ).toThrow(UnpricedModelError);
    expect(() =>
      s.record(
        {
          provider: 'claude',
          model: 'claude-sonnet-5',
          maxUsd: 0.01,
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reportedUsd: 0.02 },
        },
        cctx(r),
      ),
    ).toThrow(BudgetExceededError);
    expect(env.store.ledger.listByRun(r.id)).toMatchObject([
      { priced_by: 'unpriced', usd: 0 },
      { priced_by: 'provider', usd: 0.02 },
    ]);
  });

  it('checkBudget refuses a run that already spent its cap and a day over the daily cap', () => {
    const s = service({ budgets: { daily_usd: 0.1 } });
    const r = run();
    s.checkBudget({ maxUsd: 0.05 }, cctx(r));
    s.record(
      {
        provider: 'claude',
        model: 'claude-sonnet-5',
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reportedUsd: 0.05 },
      },
      cctx(r),
    );
    expect(() => {
      s.checkBudget({ maxUsd: 0.05 }, cctx(r));
    }).toThrow(/already spent/);
    s.checkBudget({}, cctx(r)); // no run cap: fine while the day is under its cap
    s.record(
      {
        provider: 'claude',
        model: 'claude-sonnet-5',
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reportedUsd: 0.05 },
      },
      cctx(r),
    );
    expect(events(BUDGET_EXCEEDED)).toHaveLength(1);
    expect(() => {
      s.checkBudget({}, cctx(run()));
    }).toThrow(/daily budget/);
  });

  it('overBudget measures a turn in progress against the daily cap and the run cap', () => {
    const s = service({ budgets: { daily_usd: 1 } });
    const r = run();
    s.record(
      {
        provider: 'claude',
        model: 'claude-sonnet-5',
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reportedUsd: 0.4 },
      },
      cctx(r),
    );
    expect(s.overBudget({ pendingUsd: 0.5 }, cctx(r))).toBeUndefined();
    expect(s.overBudget({ pendingUsd: 0.6 }, cctx(run()))).toMatchObject({
      scope: 'daily',
      message: expect.stringMatching(/reaching the daily budget of \$1/) as string,
    });
    expect(s.overBudget({ maxUsd: 0.5, pendingUsd: 0.1 }, cctx(r))).toBeUndefined();
    expect(s.overBudget({ maxUsd: 0.5, pendingUsd: 0.2 }, cctx(r))).toMatchObject({
      scope: 'task',
      message: expect.stringMatching(/run spent \$0.6000, over the run budget of \$0.5/) as string,
    });
    expect(s.overBudget({ maxUsd: 0.5, pendingUsd: 0.2 }, cctx(run()))).toBeUndefined();
  });
});

describe('LlmService.readSystemFile', () => {
  it('reads relative to the config dir and refuses to leave it', () => {
    mkdirSync(join(env.dir, 'prompts'));
    writeFileSync(join(env.dir, 'prompts', 'p.md'), 'system');
    const s = service();
    expect(s.readSystemFile('prompts/p.md')).toBe('system');
    expect(() => s.readSystemFile('../etc/passwd')).toThrow(NonRetryableError);
    expect(() => s.readSystemFile('prompts/nope.md')).toThrow(/cannot read system_file/);
    expect(s.providers()).toEqual(['anthropic', 'router', 'nokey']);
  });
});

describe('LlmService batches', () => {
  const ctxOf = (r: RunRecord) => ({
    run: r,
    task: r.task,
    signal: new AbortController().signal,
    log: env.log,
  });
  const req: LlmCall = {
    provider: 'anthropic',
    model: 'claude-haiku-4-5',
    input: 'classify this',
    outputSchema: { type: 'object' },
    maxTokens: 100,
  };
  let status: BatchStatus;
  const withBatches = (over: Partial<LlmServiceOptions> = {}): LlmService => {
    fake = fakeProviderFactory(usage(1000, 100), undefined, () => status);
    return service({ factories: { anthropic: fake.factory }, ...over });
  };
  const poll = (s: LlmService) => s.pollBatches(new AbortController().signal);

  it('submits once per run, keyed by the run id, and records the batch in flight', async () => {
    const s = withBatches();
    const r = run();
    await expect(
      s.submitBatch({ ...req, system: 'sys', effort: 'low' }, ctxOf(r)),
    ).resolves.toEqual({ batchId: 'msgbatch_1', reused: false });
    expect(fake.batches[0]?.req).toMatchObject({
      customId: r.id,
      system: 'sys',
      input: 'classify this',
      outputSchema: { type: 'object' },
      effort: 'low',
    });
    expect(env.store.batches.list()).toEqual([
      expect.objectContaining({
        batch_id: 'msgbatch_1',
        run_id: r.id,
        task: 'classify',
        attempt: 0,
        provider: 'anthropic',
        model: 'claude-haiku-4-5',
        structured: true,
      }),
    ]);
    // A restart before the run was parked: the same batch, nothing submitted again.
    await expect(s.submitBatch(req, ctxOf(r))).resolves.toEqual({
      batchId: 'msgbatch_1',
      reused: true,
    });
    expect(fake.batches).toHaveLength(1);
    expect(env.store.ledger.listByRun(r.id)).toEqual([]);
  });

  it('prices a batch system prompt at the batch cache-write rate (#79)', async () => {
    const s = withBatches();
    // Half of: 100 system tokens at $1.25/Mtok + 5 input + 100 output = $0.000315.
    await expect(
      s.submitBatch({ ...req, system: 'x'.repeat(300), maxUsd: 0.00031 }, ctxOf(run())),
    ).rejects.toThrow(BudgetExceededError);
    expect(fake.batches).toHaveLength(0);
  });

  it('checks the worst case at the batch price and refuses a provider without a batch API', async () => {
    const s = withBatches();
    // Haiku worst case: 100 output tokens at $5/Mtok = $0.0005, half of it in a batch.
    await expect(s.submitBatch({ ...req, maxUsd: 0.0003 }, ctxOf(run()))).resolves.toMatchObject({
      reused: false,
    });
    await expect(s.submitBatch({ ...req, maxUsd: 0.0002 }, ctxOf(run()))).rejects.toThrow(
      BudgetExceededError,
    );
    const plain = service({ factories: { anthropic: fakeProviderFactory().factory } }); // no batch methods
    await expect(plain.submitBatch(req, ctxOf(run()))).rejects.toThrow(ProviderUnavailableError);
    await expect(plain.submitBatch(req, ctxOf(run()))).rejects.toThrow(
      /needs an anthropic provider/,
    );
  });

  it('bounds batches.poll to 1s..1h', () => {
    expect(Batches.parse({}).poll).toBe('1m');
    expect(Batches.safeParse({ poll: '1s' }).success).toBe(true);
    expect(Batches.safeParse({ poll: '1h' }).success).toBe(true);
    expect(Batches.safeParse({ poll: '0s' }).success).toBe(false);
    expect(Batches.safeParse({ poll: '2h' }).success).toBe(false);
    expect(Batches.safeParse({ poll: 'soon' }).success).toBe(false);
  });

  it('reserves the worst case of batches in flight against the daily cap', async () => {
    // Each worst case is ~$0.00025 at the batch price: two fit under $0.0006, a third does not.
    const s = withBatches({ budgets: { daily_usd: 0.0006 } });
    await s.submitBatch(req, ctxOf(run()));
    await s.submitBatch(req, ctxOf(run()));
    expect(env.store.batches.reservedUsd()).toBeCloseTo(0.0005, 4);
    await expect(s.submitBatch(req, ctxOf(run()))).rejects.toThrow(/reserved by batches in flight/);
    expect(fake.batches).toHaveLength(2);
    // An unbilled end frees its reservation.
    status = { status: 'expired', error: 'expired', retryable: true };
    await poll(s);
    expect(env.store.batches.reservedUsd()).toBe(0);
    await expect(s.submitBatch(req, ctxOf(run()))).resolves.toMatchObject({ reused: false });
  });

  it('counts batches in flight against synchronous calls and against each other', async () => {
    // A batch worst case is ~$0.00025; a synchronous one ~$0.0005.
    const s = withBatches({ budgets: { daily_usd: 0.0006 } });
    const submits = await Promise.allSettled([
      s.submitBatch(req, ctxOf(run())),
      s.submitBatch(req, ctxOf(run())),
      s.submitBatch(req, ctxOf(run())),
    ]);
    expect(submits.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled', 'rejected']);
    expect(fake.batches).toHaveLength(2);
    // $0.0005 reserved by the two batches: a synchronous call would cross $0.0004.
    const tight = service({ budgets: { daily_usd: 0.0004 } });
    await expect(call(tight)).rejects.toThrow(BudgetExceededError);
    expect(fake.requests).toHaveLength(0);
  });

  it('leaves a batch in progress alone and settles a succeeded one at half price', async () => {
    const s = withBatches();
    const r = run();
    await s.submitBatch(req, ctxOf(r));
    status = { status: 'in_progress' };
    await expect(poll(s)).resolves.toEqual({ ended: 0, pending: 1, failed: 0, abandoned: 0 });
    expect(events(LLM_BATCH_ENDED)).toEqual([]);
    status = { status: 'succeeded', response: usage(1000, 100) };
    await expect(poll(s)).resolves.toEqual({ ended: 1, pending: 0, failed: 0, abandoned: 0 });
    expect(fake.polls[1]).toMatchObject({
      batchId: 'msgbatch_1',
      customId: r.id,
      structured: true,
    });
    const rows = env.store.ledger.listByRun(r.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.usd).toBeCloseTo(0.00075); // ($0.001 + $0.0005) / 2
    expect(rows[0]).toMatchObject({ provider: 'anthropic', in_tok: 1000, priced_by: 'table' });
    const ended = events(LLM_BATCH_ENDED);
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({
      source: 'core',
      parent_id: r.event_id,
      correlation_id: r.correlation_id,
      dedup_key: 'llm.batch:msgbatch_1',
      payload: {
        batch_id: 'msgbatch_1',
        run_id: r.id,
        task: 'classify',
        status: 'succeeded',
        stop_reason: 'end',
        output: { kind: 'x' },
        usage: { input: 1000, output: 100, cache_read: 0, cache_write: 0 },
        priced_by: 'table',
        ledger_id: rows[0]?.id,
      },
    });
    expect(env.store.batches.count()).toBe(0);
    await expect(poll(s)).resolves.toEqual({ ended: 0, pending: 0, failed: 0, abandoned: 0 });
  });

  it('publishes an unbilled failure without a ledger row', async () => {
    const s = withBatches();
    const r = run();
    await s.submitBatch(req, ctxOf(r));
    status = { status: 'expired', error: 'expired', retryable: true };
    await poll(s);
    expect(env.store.ledger.listByRun(r.id)).toEqual([]);
    expect(events(LLM_BATCH_ENDED)[0]?.payload).toEqual({
      batch_id: 'msgbatch_1',
      run_id: r.id,
      task: 'classify',
      provider: 'anthropic',
      model: 'claude-haiku-4-5',
      status: 'expired',
      error: 'expired',
      retryable: true,
    });
  });

  it('ledgers a billed but unusable result and reports it as errored', async () => {
    const s = withBatches();
    const r = run();
    await s.submitBatch(req, ctxOf(r));
    status = { status: 'succeeded', response: usage(1000, 100), error: 'not JSON' };
    await poll(s);
    expect(env.store.ledger.listByRun(r.id)).toHaveLength(1);
    expect(events(LLM_BATCH_ENDED)[0]?.payload).toMatchObject({
      status: 'errored',
      error: 'not JSON',
      retryable: true,
    });
    expect(env.lines.find((l) => l.msg === 'llm.call')).toMatchObject({ error: 'not JSON' });
  });

  it('keeps polling after a failed poll and abandons a batch after a week', async () => {
    const s = withBatches();
    await s.submitBatch(req, ctxOf(run()));
    await s.submitBatch(req, ctxOf(run()));
    const throwing = service({
      factories: {
        anthropic: (p) => ({
          ...fakeProviderFactory().factory(p),
          pollBatch: () => Promise.reject(new Error('503 overloaded')),
        }),
      },
    });
    await expect(poll(throwing)).resolves.toEqual({
      ended: 0,
      pending: 2,
      failed: 2,
      abandoned: 0,
    });
    expect(env.store.batches.count()).toBe(2);
    expect(env.lines.filter((l) => l.msg === 'llm.batch_poll_failed')).toHaveLength(2);
    env.clock.set('2026-09-27T10:00:00.000Z'); // 8 days later
    status = { status: 'in_progress' };
    await expect(poll(s)).resolves.toMatchObject({ pending: 0, abandoned: 2 });
    expect(env.store.batches.count()).toBe(0);
    expect(events(LLM_BATCH_ENDED)).toEqual([]);
  });

  it('reads a payload back and applies the post-hoc run budget', async () => {
    const s = withBatches();
    const r = run();
    await s.submitBatch(req, ctxOf(r));
    status = { status: 'succeeded', response: usage(1000, 100) };
    await poll(s);
    const payload = events(LLM_BATCH_ENDED)[0]?.payload ?? null;
    const res = s.batchResult(payload, { maxUsd: 1 }, ctxOf(r));
    expect(res).toMatchObject({
      status: 'succeeded',
      result: { output: { kind: 'x' }, stopReason: 'end', priced_by: 'table' },
    });
    expect(() => s.batchResult(payload, { maxUsd: 0.0005 }, ctxOf(r))).toThrow(BudgetExceededError);
    expect(
      s.batchResult(
        { ...(payload as object), status: 'errored', error: 'bad', retryable: false },
        {},
        ctxOf(r),
      ),
    ).toEqual({ status: 'errored', error: 'bad', retryable: false });
    expect(() => s.batchResult({ nope: true }, {}, ctxOf(r))).toThrow(NonRetryableError);
  });

  it('reads back a result truncated by the context window with its stop reason', async () => {
    const s = withBatches();
    const r = run();
    await s.submitBatch(req, ctxOf(r));
    status = {
      status: 'succeeded',
      response: { ...usage(1000, 100), output: null, stopReason: 'context_window' },
    };
    await poll(s);
    const payload = events(LLM_BATCH_ENDED)[0]?.payload ?? null;
    expect(payload).toMatchObject({ status: 'succeeded', stop_reason: 'context_window' });
    expect(s.batchResult(payload, {}, ctxOf(r))).toMatchObject({
      status: 'succeeded',
      result: { output: null, stopReason: 'context_window' },
    });
  });
});

describe('LlmService.converse', () => {
  const TOOLS = [
    {
      name: 'list_runs',
      description: 'Lists recent runs.',
      inputSchema: { type: 'object', properties: { task: { type: 'string' } } },
    },
  ];

  function converse(
    s: LlmService,
    over: Partial<ConverseCall> = {},
    r: RunRecord = run('assistant'),
    signal = new AbortController().signal,
  ): ReturnType<LlmService['converse']> {
    return s.converse(
      {
        provider: 'anthropic',
        model: 'claude-haiku-4-5',
        system: [{ text: 'You are the operator assistant.', cache: true }],
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Did the backup run?' }] }],
        tools: TOOLS,
        maxTokens: 100,
        ...over,
      },
      { run: r, task: r.task, signal, log: env.log },
    );
  }

  const toolCall = { id: 'toolu_1', name: 'list_runs', input: { task: 'backup' } };

  it('runs a tool loop through the adapter, ledgering and logging every call', async () => {
    fake = fakeProviderFactory(undefined, undefined, undefined, [
      fakeConverseResponse({
        toolCalls: [toolCall],
        usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0 },
      }),
      fakeConverseResponse({ text: 'It ran at 03:00.' }),
    ]);
    const s = service();
    const r = run('assistant');
    const first = await converse(s, { effort: 'low' }, r);
    expect(first).toMatchObject({
      toolCalls: [toolCall],
      stopReason: 'tool_use',
      priced_by: 'table',
      usd: expect.closeTo(0.0015, 6) as number,
    });
    const messages: ConverseCall['messages'] = [
      { role: 'user', content: [{ type: 'text', text: 'Did the backup run?' }] },
      {
        role: 'assistant',
        text: first.text,
        toolCalls: first.toolCalls,
        raw: first.raw,
      },
      { role: 'user', content: [{ type: 'tool_result', toolCallId: 'toolu_1', content: 'ok' }] },
    ];
    const second = await converse(s, { messages }, r);
    expect(second).toMatchObject({ text: 'It ran at 03:00.', stopReason: 'end', toolCalls: [] });
    expect(fake.converses).toHaveLength(2);
    expect(fake.converses[0]?.provider).toMatchObject({ name: 'anthropic', apiKey: 'sk-ant' });
    expect(fake.converses[0]?.req).toMatchObject({
      model: 'claude-haiku-4-5',
      system: [{ text: 'You are the operator assistant.', cache: true }],
      tools: TOOLS,
      maxTokens: 100,
      effort: 'low',
    });
    expect(fake.converses[1]?.req.messages).toEqual(messages);
    expect(env.store.ledger.listByRun(r.id)).toMatchObject([
      { task: 'assistant', provider: 'anthropic', in_tok: 1000, out_tok: 100, priced_by: 'table' },
      { task: 'assistant', in_tok: 100, out_tok: 10 },
    ]);
    const lines = env.lines.filter((l) => l.msg === 'llm.converse');
    expect(lines).toMatchObject([
      { stop_reason: 'tool_use', tool_calls: 1 },
      { stop_reason: 'end', tool_calls: 0 },
    ]);
    expect(JSON.stringify(lines)).not.toContain('backup');
    expect(JSON.stringify(env.lines)).not.toContain('sk-ant');
  });

  it('fails non-retryably on a provider whose type has no tool use, with no ledger row', async () => {
    const s = service(); // the default fake has no converse: an openrouter-style adapter
    const p = converse(s);
    await expect(p).rejects.toThrow(ProviderUnavailableError);
    await expect(p).rejects.toThrow(/no tool use/);
    expect(env.store.ledger.sumSince('2000-01-01')).toBe(0);
  });

  it('refuses before the call when the worst case over system, messages and tools exceeds the run cap', async () => {
    fake = fakeProviderFactory(undefined, undefined, undefined, () => fakeConverseResponse());
    // Haiku: 100 output tokens alone are $0.0005; the cached prefix (the tool-use system
    // prompt, the tools and the system block) adds ~$0.00094 at the cache-write price.
    await expect(converse(service(), { maxUsd: 0.000505 })).rejects.toThrow(/worst case/);
    // A long history tips it too: 3000 ASCII characters are 1000 input tokens ($0.001).
    const long = [
      { role: 'user' as const, content: [{ type: 'text' as const, text: 'x'.repeat(3000) }] },
    ];
    await expect(converse(service(), { maxUsd: 0.002, messages: long })).rejects.toThrow(
      /worst case/,
    );
    expect(fake.converses).toHaveLength(0);
    await expect(converse(service(), { maxUsd: 0.002 })).resolves.toBeDefined();
  });

  it('respects the global daily cap and its breaker, and passes toolChoice on', async () => {
    fake = fakeProviderFactory(undefined, undefined, undefined, () =>
      fakeConverseResponse({ usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0 } }),
    );
    // Each call costs $0.0015; the worst case is under $0.0015 too.
    const s = service({ budgets: { daily_usd: 0.002 } });
    await expect(converse(s, { toolChoice: 'none' })).resolves.toBeDefined();
    expect(fake.converses[0]?.req.toolChoice).toBe('none');
    await expect(converse(s)).resolves.toBeDefined(); // crosses the cap: result kept, breaker trips
    expect(events(BUDGET_EXCEEDED)).toHaveLength(1);
    const p = converse(s);
    await expect(p).rejects.toMatchObject({ scope: 'daily' });
    await expect(p).rejects.toThrow(/daily budget/);
    expect(fake.converses).toHaveLength(2);
  });

  it('ledgers the worst case of a call aborted in flight', async () => {
    fake = fakeProviderFactory(
      undefined,
      undefined,
      undefined,
      (req) =>
        new Promise((_, reject) => {
          req.signal.addEventListener('abort', () => {
            reject(req.signal.reason as Error);
          });
        }),
    );
    const r = run('assistant');
    const ac = new AbortController();
    const pending = converse(service(), {}, r, ac.signal);
    ac.abort(new Error('timed out'));
    await expect(pending).rejects.toThrow('timed out');
    expect(env.store.ledger.listByRun(r.id)).toMatchObject([
      { out_tok: 100, cache_write: expect.any(Number) as number, priced_by: 'estimate' },
    ]);
    expect(env.lines.find((l) => l.msg === 'llm.converse')).toMatchObject({ aborted: true });
  });

  it('maps a real Anthropic response into the ledger', async () => {
    const { fetch, calls } = recordingFetch({
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-5',
      content: [{ type: 'tool_use', id: 'toolu_1', name: 'list_runs', input: { task: 'backup' } }],
      stop_reason: 'tool_use',
      stop_sequence: null,
      usage: {
        input_tokens: 20,
        output_tokens: 30,
        cache_read_input_tokens: 5000,
        cache_creation_input_tokens: 400,
      },
    });
    const s = service({ factories: { anthropic: createAnthropicProvider({ fetch }) } });
    const r = run('assistant');
    const res = await converse(s, { model: 'claude-sonnet-5' }, r);
    expect(res.toolCalls).toEqual([toolCall]);
    expect(calls[0]?.body.tools).toEqual([
      { name: 'list_runs', description: 'Lists recent runs.', input_schema: TOOLS[0]?.inputSchema },
    ]);
    // Sonnet 5: 20 × $2 + 30 × $10 + 5000 × $0.2 + 400 × $2.5 per Mtok.
    expect(env.store.ledger.listByRun(r.id)).toMatchObject([
      {
        in_tok: 20,
        out_tok: 30,
        cache_read: 5000,
        cache_write: 400,
        usd: expect.closeTo(0.00234, 9) as number,
      },
    ]);
  });
});

describe('LlmService: a task daily cap', () => {
  it("sums the task's ledger rows of the UTC day and refuses before contacting the provider", async () => {
    const metrics = new Metrics();
    const s = service({ metrics });
    // Each haiku call costs $0.0015 with a worst case of ~$0.0005.
    await call(s, { taskDailyUsd: 0.004 }, run('chat'));
    await call(s, { taskDailyUsd: 0.004 }, run('chat'));
    // $0.003 spent + $0.0005 worst case fits $0.004; then $0.0045 is over it.
    await call(s, { taskDailyUsd: 0.004 }, run('chat'));
    const p = call(s, { taskDailyUsd: 0.004 }, run('chat'));
    await expect(p).rejects.toBeInstanceOf(BudgetExceededError);
    await expect(p).rejects.toMatchObject({ scope: 'task_daily' });
    await expect(p).rejects.toThrow(/reached its daily budget/);
    expect(fake.requests).toHaveLength(3);
    expect(metrics.registry.value('oa_budget_exceeded_total', { scope: 'task_daily' })).toBe(1);
    expect(isRetryable(await p.catch((e: unknown) => e))).toBe(false);
    // Other tasks, and calls without the cap, are not affected; no breaker event either.
    await expect(call(s, { taskDailyUsd: 0.004 }, run('other'))).resolves.toBeDefined();
    await expect(call(s, {}, run('chat'))).resolves.toBeDefined();
    expect(events(BUDGET_EXCEEDED)).toHaveLength(0);
    // A new UTC day starts fresh.
    env.clock.set('2026-09-20T00:00:00.000Z');
    await expect(call(s, { taskDailyUsd: 0.004 }, run('chat'))).resolves.toBeDefined();
  });

  it('refuses when the worst case would not fit what is left of the day', async () => {
    const s = service();
    await call(s, {}, run('chat')); // $0.0015 spent
    // $0.0015 + a worst case of ~$0.000505 is over $0.0019.
    const p = call(s, { taskDailyUsd: 0.0019 }, run('chat'));
    await expect(p).rejects.toMatchObject({ scope: 'task_daily' });
    await expect(p).rejects.toThrow(/worst case/);
    expect(fake.requests).toHaveLength(1);
  });

  it("counts the worst case of the task's calls in flight, not other tasks'", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    fake = fakeProviderFactory(
      async () => {
        await gate;
        return usage(1000, 100);
      },
      undefined,
      undefined,
      async () => {
        await gate;
        return fakeConverseResponse();
      },
    );
    const s = service();
    const cctx = (r: RunRecord) => ({
      run: r,
      task: r.task,
      signal: new AbortController().signal,
      log: env.log,
    });
    const req: ConverseCall = {
      provider: 'anthropic',
      model: 'claude-haiku-4-5',
      system: [],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      tools: [],
      maxTokens: 100,
      taskDailyUsd: 0.0008,
    };
    // Each worst case is ~$0.0005: one fits $0.0008, a second of the same task does not.
    const r1 = run('chat');
    const r2 = run('chat');
    const first = s.converse(req, cctx(r1));
    const second = s.converse(req, cctx(r2));
    const other = call(s, { taskDailyUsd: 0.0008 }, run('other'));
    await expect(second).rejects.toMatchObject({ scope: 'task_daily' });
    release();
    await expect(first).resolves.toBeDefined();
    await expect(other).resolves.toBeDefined();
    expect(fake.converses).toHaveLength(1);
  });

  it("counts the task's batches in flight", async () => {
    fake = fakeProviderFactory(usage(1000, 100), undefined, () => ({ status: 'in_progress' }));
    const s = service();
    const r = run('chat');
    const cctx = { run: r, task: r.task, signal: new AbortController().signal, log: env.log };
    const req: LlmCall = {
      provider: 'anthropic',
      model: 'claude-haiku-4-5',
      input: 'x',
      maxTokens: 100,
    };
    await s.submitBatch(req, cctx); // reserves ~$0.00025 at the batch price
    await expect(call(s, { taskDailyUsd: 0.0007 }, run('chat'))).rejects.toMatchObject({
      scope: 'task_daily',
    });
    await expect(call(s, { taskDailyUsd: 0.0007 }, run('other'))).resolves.toBeDefined();
  });
});
