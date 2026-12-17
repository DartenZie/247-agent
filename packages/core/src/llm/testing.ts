import { ChatDefaults } from '../actions/chat-config.js';
import {
  DEFAULT_DECIDE_MODEL,
  type DecideDefaultsConfig,
  type LlmDefaultsConfig,
} from './config.js';
import { BudgetExceededError } from './errors.js';
import type { JsonValue } from '../store/types.js';
import type {
  AgentTurn,
  AgentTurnResult,
  BatchCallResult,
  BatchPollRequest,
  BatchStatus,
  BatchSubmitRequest,
  BatchSubmitResult,
  ConverseCall,
  ConverseCallResult,
  ConverseRequest,
  ConverseResponse,
  DecideCall,
  DecideCallResult,
  DecideRequest,
  DecideResponse,
  LlmCall,
  LlmCallContext,
  LlmCallResult,
  LlmPort,
  LlmProvider,
  LlmRequest,
  LlmResponse,
  ProviderFactory,
  ResolvedProvider,
  ToolCall,
} from './types.js';

/** A scripted answer to a conversation call: a function of the request, or answers in order. */
export type ConverseScript =
  ((req: ConverseRequest) => ConverseResponse | Promise<ConverseResponse>) | ConverseResponse[];

/**
 * A response for a fake conversation: `stopReason` is `tool_use` when it has tool calls,
 * `end` otherwise; `raw` is in the `fake` format, which no real adapter replays.
 */
export function fakeConverseResponse(
  over: Partial<Omit<ConverseResponse, 'toolCalls'>> & { toolCalls?: ToolCall[] } = {},
): ConverseResponse {
  const text = over.text ?? (over.toolCalls === undefined ? 'ok' : '');
  const toolCalls = over.toolCalls ?? [];
  return {
    text,
    toolCalls,
    raw: over.raw ?? { format: 'fake', content: { text, toolCalls } as unknown as JsonValue },
    usage: over.usage ?? { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 },
    stopReason: over.stopReason ?? (toolCalls.length === 0 ? 'end' : 'tool_use'),
  };
}

/** A copy of a conversation request as it was at the call, since the caller keeps appending to it. */
function snapshot<T extends { system: unknown; messages: unknown; tools: unknown }>(req: T): T {
  return {
    ...req,
    system: structuredClone(req.system),
    messages: structuredClone(req.messages),
    tools: structuredClone(req.tools),
  };
}

/** The next scripted answer; a list that ran out fails the call like a broken provider. */
function scripted<Q>(
  script: ((req: Q) => ConverseResponse | Promise<ConverseResponse>) | ConverseResponse[],
  req: Q,
  n: number,
): ConverseResponse | Promise<ConverseResponse> {
  if (typeof script === 'function') {
    return script(req);
  }
  const res = script[n];
  if (res === undefined) {
    throw new Error(`fake converse: no scripted response for call ${String(n + 1)}`);
  }
  return res;
}

export interface FakeProvider {
  factory: ProviderFactory;
  /** What each `complete` received, with the provider it was built from. */
  requests: { provider: ResolvedProvider; req: LlmRequest }[];
  /** What each `decide` received. */
  decides: { provider: ResolvedProvider; req: DecideRequest }[];
  /** What each `submitBatch` received; batch ids are `msgbatch_<n>` from 1. */
  batches: { provider: ResolvedProvider; req: BatchSubmitRequest }[];
  /** What each `pollBatch` received. */
  polls: BatchPollRequest[];
  /** What each `converse` received, copied at the call. */
  converses: { provider: ResolvedProvider; req: ConverseRequest }[];
}

/**
 * A provider adapter that records requests and answers with `respond` (or a canned response).
 * It has a `decide` method only when `decide` is given, so a provider type that cannot reach
 * the Decisions API is the default; likewise `submitBatch`/`pollBatch` only with `poll`, and
 * `converse` only with `converse`.
 */
export function fakeProviderFactory(
  respond: ((req: LlmRequest) => LlmResponse | Promise<LlmResponse>) | LlmResponse = {
    output: { ok: true },
    text: 'ok',
    usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 },
    stopReason: 'end',
  },
  decide?: ((req: DecideRequest) => DecideResponse | Promise<DecideResponse>) | DecideResponse,
  poll?: (req: BatchPollRequest) => BatchStatus | Promise<BatchStatus>,
  converse?: ConverseScript,
): FakeProvider {
  const requests: FakeProvider['requests'] = [];
  const decides: FakeProvider['decides'] = [];
  const batches: FakeProvider['batches'] = [];
  const polls: FakeProvider['polls'] = [];
  const converses: FakeProvider['converses'] = [];
  const factory: ProviderFactory = (provider) => {
    const adapter: LlmProvider = {
      name: provider.name,
      type: provider.type,
      complete: async (req) => {
        requests.push({ provider, req });
        return typeof respond === 'function' ? respond(req) : respond;
      },
    };
    if (decide !== undefined) {
      adapter.decide = async (req) => {
        decides.push({ provider, req });
        return typeof decide === 'function' ? decide(req) : decide;
      };
    }
    if (poll !== undefined) {
      adapter.submitBatch = (req) => {
        batches.push({ provider, req });
        return Promise.resolve({ batchId: `msgbatch_${String(batches.length)}` });
      };
      adapter.pollBatch = async (req) => {
        polls.push(req);
        return poll(req);
      };
    }
    if (converse !== undefined) {
      adapter.converse = async (req) => {
        converses.push({ provider, req: snapshot(req) });
        return scripted(converse, req, converses.length - 1);
      };
    }
    return adapter;
  };
  return { factory, requests, decides, batches, polls, converses };
}

export interface FakePort extends LlmPort {
  calls: { req: LlmCall; ctx: LlmCallContext }[];
  decides: { req: DecideCall; ctx: LlmCallContext }[];
  /** What `converse` received, copied at the call. */
  converses: { req: ConverseCall; ctx: LlmCallContext }[];
  /** What `record` received (agent turns). */
  turns: { turn: AgentTurn; ctx: LlmCallContext }[];
  /** What `submitBatch` received. */
  batches: { req: LlmCall; ctx: LlmCallContext }[];
  /** What `batchResult` received. */
  batchResults: { payload: JsonValue; maxUsd: number | undefined }[];
  systemFiles: Record<string, string>;
}

/** An `LlmPort` for runner tests: records calls, answers with `respond`, serves `systemFiles`. */
export function fakeLlmPort(
  over: {
    defaults?: Partial<LlmDefaultsConfig>;
    decideDefaults?: Partial<DecideDefaultsConfig>;
    /** `defaults.chat`, parsed like agent.yaml's (so the built-in values fill the rest). */
    chatDefaults?: Record<string, unknown>;
    systemFiles?: Record<string, string>;
    respond?: (req: LlmCall) => LlmCallResult | Promise<LlmCallResult>;
    respondDecide?: (req: DecideCall) => DecideCallResult | Promise<DecideCallResult>;
    /**
     * Answers `converse` (as a provider would; each answer is ledgered at $0.001); defaults
     * to a plain `ok`. A function may throw to simulate a refusal.
     */
    respondConverse?:
      ((req: ConverseCall) => ConverseResponse | Promise<ConverseResponse>) | ConverseResponse[];
    /** Throws to simulate a budget refusal before a turn. */
    checkBudget?: (req: { maxUsd?: number | undefined }) => void;
    /** Answers `overBudget`; defaults to the run cap over the turns recorded so far. */
    overBudget?: (req: {
      maxUsd?: number | undefined;
      pendingUsd: number;
    }) => BudgetExceededError | undefined;
    /** Prices an agent turn; defaults to the reported cost or $0.001. */
    record?: (turn: AgentTurn) => AgentTurnResult;
    /** Answers `submitBatch`; defaults to a new `msgbatch_<n>`. */
    submitBatch?: (req: LlmCall) => BatchSubmitResult | Promise<BatchSubmitResult>;
    /** Answers `batchResult`; defaults to a succeeded `{ok: true}`. */
    batchResult?: (payload: JsonValue) => BatchCallResult;
  } = {},
): FakePort {
  const calls: FakePort['calls'] = [];
  const decides: FakePort['decides'] = [];
  const converses: FakePort['converses'] = [];
  const turns: FakePort['turns'] = [];
  const batches: FakePort['batches'] = [];
  const batchResults: FakePort['batchResults'] = [];
  const systemFiles = over.systemFiles ?? {};
  let recordedUsd = 0;
  const respond =
    over.respond ??
    ((): LlmCallResult => ({
      output: { ok: true },
      text: 'ok',
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
      stopReason: 'end',
      usd: 0.001,
      priced_by: 'table',
      ledgerId: 1,
    }));
  const respondDecide =
    over.respondDecide ??
    ((): DecideCallResult => ({
      answers: {},
      usage: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 },
      usd: 0.00001,
      priced_by: 'provider',
      ledgerId: 1,
    }));
  return {
    defaults: { max_tokens: 1024, ...over.defaults },
    decideDefaults: { model: DEFAULT_DECIDE_MODEL, ...over.decideDefaults },
    chatDefaults: ChatDefaults.parse(over.chatDefaults ?? {}),
    calls,
    decides,
    converses,
    turns,
    batches,
    batchResults,
    systemFiles,
    providers: () => ['fake'],
    readSystemFile: (rel) => {
      const text = systemFiles[rel];
      if (text === undefined) {
        throw new Error(`no such system file ${rel}`);
      }
      return text;
    },
    call: async (req, ctx) => {
      calls.push({ req, ctx });
      return respond(req);
    },
    decide: async (req, ctx) => {
      decides.push({ req, ctx });
      return respondDecide(req);
    },
    converse: async (req, ctx): Promise<ConverseCallResult> => {
      converses.push({ req: snapshot(req), ctx });
      const n = converses.length;
      const res =
        over.respondConverse === undefined
          ? fakeConverseResponse()
          : await scripted(over.respondConverse, req, n - 1);
      return { ...res, usd: 0.001, priced_by: 'table', ledgerId: n };
    },
    submitBatch: async (req, ctx) => {
      batches.push({ req, ctx });
      if (over.submitBatch !== undefined) {
        return over.submitBatch(req);
      }
      return { batchId: `msgbatch_${String(batches.length)}`, reused: false };
    },
    batchResult: (payload, req) => {
      batchResults.push({ payload, maxUsd: req.maxUsd });
      if (over.batchResult !== undefined) {
        return over.batchResult(payload);
      }
      return {
        status: 'succeeded',
        result: {
          output: { ok: true },
          text: 'ok',
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
          stopReason: 'end',
          usd: 0.0005,
          priced_by: 'table',
          ledgerId: 1,
        },
      };
    },
    checkBudget: (req) => {
      over.checkBudget?.(req);
    },
    overBudget: (req) => {
      if (over.overBudget !== undefined) {
        return over.overBudget(req);
      }
      const spent = recordedUsd + req.pendingUsd;
      return req.maxUsd !== undefined && spent > req.maxUsd
        ? new BudgetExceededError(
            'task',
            `run spent $${spent.toFixed(4)}, over the run budget of $${String(req.maxUsd)}`,
          )
        : undefined;
    },
    record: (turn, ctx) => {
      turns.push({ turn, ctx });
      const priced = over.record?.(turn);
      if (priced !== undefined) {
        recordedUsd += priced.usd;
        return priced;
      }
      const reported = turn.usage.reportedUsd;
      recordedUsd += reported ?? 0.001;
      return {
        usd: reported ?? 0.001,
        priced_by: reported === undefined ? 'table' : 'provider',
        ledgerId: turns.length,
      };
    },
  };
}

/** One request as a `recordingFetch` transport saw it. */
export interface CapturedRequest {
  url: string;
  headers: Headers;
  /** The JSON body, parsed. */
  body: Record<string, unknown>;
  /** The body as sent, for "the key is not in here" assertions. */
  raw: string;
}

/** Structurally the `fetch` option of both vendor SDKs. */
export type RecordingFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

/**
 * A transport for adapter tests: records every request and answers each with `reply` as a
 * JSON body under `status`, or rejects with it when `reply` is an `Error`. A string `reply`
 * is sent verbatim (a non-JSON body).
 */
export function recordingFetch(
  reply: unknown,
  status = 200,
): { calls: CapturedRequest[]; fetch: RecordingFetch } {
  const calls: CapturedRequest[] = [];
  const fetch: RecordingFetch = (input, init) => {
    const raw = typeof init?.body === 'string' ? init.body : '';
    calls.push({
      url: typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      headers: new Headers(init?.headers),
      body: JSON.parse(raw) as Record<string, unknown>,
      raw,
    });
    if (reply instanceof Error) {
      return Promise.reject(reply);
    }
    return Promise.resolve(
      new Response(typeof reply === 'string' ? reply : JSON.stringify(reply), {
        status,
        headers: { 'content-type': 'application/json' },
      }),
    );
  };
  return { calls, fetch };
}
