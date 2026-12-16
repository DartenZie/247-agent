import Anthropic from '@anthropic-ai/sdk';

import { NonRetryableError } from '../actions/types.js';
import { supportsEffort } from './models.js';
import { parseStructured } from './openai-compat.js';
import type { JsonValue } from '../store/types.js';
import type {
  BatchPollRequest,
  BatchStatus,
  BatchSubmitRequest,
  ConverseMessage,
  ConverseRequest,
  ConverseResponse,
  ConverseStopReason,
  LlmProvider,
  LlmRequest,
  LlmResponse,
  ProviderFactory,
  StopReason,
  ToolCall,
} from './types.js';

type ClientOptions = NonNullable<ConstructorParameters<typeof Anthropic>[0]>;
export type FetchLike = NonNullable<ClientOptions['fetch']>;

export interface AnthropicAdapterOptions {
  /** Replaces the HTTP transport (tests); never used by the daemon. */
  fetch?: FetchLike | undefined;
}

/**
 * The SDK refuses non-streaming requests whose `max_tokens` implies more than 10 minutes
 * unless a timeout is given explicitly. The run's own `timeout` aborts `signal` long
 * before this; it only keeps the SDK from second-guessing the caller.
 */
const HTTP_TIMEOUT_MS = 60 * 60 * 1000;

/**
 * The `anthropic` provider type (docs/internal/model-actions.md "Adapters"): one
 * `messages.create()` per call, the static system prompt as a cached block, the input as the
 * single user turn, adaptive thinking and `output_config.effort` on Sonnet/Opus 5 only. No
 * prefill, no SDK-level retries: whether to try again is the task's `retry` policy, so
 * 429/5xx/network errors surface as plain `Error`s and 4xx client errors as
 * `NonRetryableError`. `batch: true` sends the same request as the one entry of a Message
 * Batch (`submitBatch`) and reads it back once the batch has ended (`pollBatch`). `converse`
 * is one call of a tool-use conversation (`converseParams`).
 */
export function createAnthropicProvider(opts: AnthropicAdapterOptions = {}): ProviderFactory {
  return (provider) => {
    const client = new Anthropic({
      apiKey: provider.apiKey,
      baseURL: provider.baseUrl,
      defaultHeaders: provider.headers,
      maxRetries: 0,
      fetch: opts.fetch,
    });
    const adapter: LlmProvider = {
      name: provider.name,
      type: provider.type,
      complete: (req) => complete(client, req),
      converse: (req) => converse(client, req),
      submitBatch: (req) => submitBatch(client, req),
      pollBatch: (req) => pollBatch(client, req),
    };
    return adapter;
  };
}

export const anthropicProvider: ProviderFactory = createAnthropicProvider();

/**
 * The Messages API params for one request, shared by the synchronous call and a batch
 * entry: a cached system block, the input as the one user turn, adaptive thinking and
 * `output_config.effort` on models that take them, the schema as a plain `json_schema`
 * format.
 */
function requestParams(req: LlmRequest): Anthropic.MessageCreateParamsNonStreaming {
  const effortOk = supportsEffort(req.model);
  const outputConfig: Anthropic.OutputConfig = {
    ...(effortOk && req.effort !== undefined ? { effort: req.effort } : {}),
    ...(req.outputSchema === undefined
      ? {}
      : { format: { type: 'json_schema', schema: req.outputSchema } }),
  };
  return {
    model: req.model,
    max_tokens: req.maxTokens,
    messages: [{ role: 'user', content: req.input }],
    ...(req.system === undefined
      ? {}
      : {
          system: [{ type: 'text', text: req.system, cache_control: { type: 'ephemeral' } }],
        }),
    ...(effortOk ? { thinking: { type: 'adaptive' } } : {}),
    ...(Object.keys(outputConfig).length === 0 ? {} : { output_config: outputConfig }),
  };
}

async function complete(client: Anthropic, req: LlmRequest): Promise<LlmResponse> {
  const params = requestParams(req);
  const options = { signal: req.signal, timeout: HTTP_TIMEOUT_MS };

  let msg: Anthropic.Message;
  try {
    msg = await client.messages.create(params, options);
  } catch (err) {
    throw mapError(err);
  }
  return responseOf(msg, req.outputSchema !== undefined);
}

/**
 * The response to a request, with or without a schema. Parsed here rather than by
 * `messages.parse()`, which throws on text that is not JSON: every response that got this
 * far is billed and must reach the ledger, so an unusable one carries an `error` instead.
 * A truncated or refused response is not parsed at all; the runner reports its stop reason.
 */
function responseOf(msg: Anthropic.Message, structured: boolean): LlmResponse {
  const stopReason = stopOf(msg);
  const text = textOf(msg);
  const usage = usageOf(msg);
  if (!structured) {
    return { output: null, text, usage, stopReason };
  }
  if (stopReason !== 'end') {
    return { output: null, usage, stopReason };
  }
  return { ...parseStructured('anthropic', text), usage, stopReason };
}

/** The Messages API takes at most this many `cache_control` breakpoints per request. */
const MAX_BREAKPOINTS = 4;
const EPHEMERAL = { type: 'ephemeral' } as const;

/**
 * The Messages API params for one call of a tool-use conversation (docs/internal/model-actions.md,
 * "Tool-use conversations"): tools, system blocks and messages in the caller's order,
 * adaptive thinking and effort as for `complete`, no `tool_choice` (the model decides), no
 * prefill. Replay policy: an assistant turn with `anthropic` raw content goes back exactly as
 * the API returned it, thinking blocks included, when it belongs to the tool loop in
 * progress (`inLoop`); earlier turns go back without their thinking blocks, which the API
 * allows for the oldest blocks of a conversation. A turn without such content goes back as
 * its text and tool calls. A user turn sends its tool results before its text, as the API
 * requires. The caller's cache marks become `cache_control` breakpoints on the last block of
 * each marked system block or turn, at most four: the first mark and the last three.
 */
export function converseParams(req: ConverseRequest): Anthropic.MessageCreateParamsNonStreaming {
  const marks = cacheMarks(req);
  const system = req.system.map((b, i): Anthropic.TextBlockParam => ({
    type: 'text',
    text: b.text,
    ...(marks.has(`s${String(i)}`) ? { cache_control: EPHEMERAL } : {}),
  }));
  const messages: Anthropic.MessageParam[] = [];
  req.messages.forEach((m, i) => {
    const blocks = m.role === 'user' ? userBlocks(m) : assistantBlocks(m);
    if (blocks.length === 0) {
      return; // a turn that was only thinking: the API merges the user turns around it
    }
    messages.push({ role: m.role, content: marks.has(`m${String(i)}`) ? marked(blocks) : blocks });
  });
  if (messages.at(-1)?.role !== 'user') {
    throw new NonRetryableError(
      'anthropic: a conversation must end with a user turn (no assistant prefill)',
    );
  }
  const effortOk = supportsEffort(req.model);
  return {
    model: req.model,
    max_tokens: req.maxTokens,
    ...(req.tools.length === 0
      ? {}
      : {
          tools: req.tools.map((t): Anthropic.Tool => ({
            name: t.name,
            description: t.description,
            input_schema: t.inputSchema as Anthropic.Tool.InputSchema,
          })),
        }),
    ...(system.length === 0 ? {} : { system }),
    messages,
    ...(effortOk ? { thinking: { type: 'adaptive' } } : {}),
    ...(effortOk && req.effort !== undefined ? { output_config: { effort: req.effort } } : {}),
  };
}

/** The marked positions (`s<i>` system, `m<i>` message) that get a breakpoint. */
function cacheMarks(req: ConverseRequest): Set<string> {
  const all = [
    ...req.system.flatMap((b, i) => (b.cache === true ? [`s${String(i)}`] : [])),
    ...req.messages.flatMap((m, i) => (m.cache === true ? [`m${String(i)}`] : [])),
  ];
  if (all.length <= MAX_BREAKPOINTS) {
    return new Set(all);
  }
  // The first mark is the static prefix every call shares; the last ones follow the history.
  return new Set([all[0] ?? '', ...all.slice(-(MAX_BREAKPOINTS - 1))]);
}

type Block = Anthropic.ContentBlockParam;

function isThinking(b: Block): boolean {
  return b.type === 'thinking' || b.type === 'redacted_thinking';
}

/** `blocks` with a breakpoint on the last one that can carry it (a thinking block cannot). */
function marked(blocks: Block[]): Block[] {
  const at = blocks.findLastIndex((b) => !isThinking(b));
  if (at < 0) {
    return blocks;
  }
  return blocks.map((b, i) => (i === at ? ({ ...b, cache_control: EPHEMERAL } as Block) : b));
}

function userBlocks(m: Extract<ConverseMessage, { role: 'user' }>): Block[] {
  const results: Block[] = [];
  const texts: Block[] = [];
  for (const p of m.content) {
    if (p.type === 'tool_result') {
      results.push({
        type: 'tool_result',
        tool_use_id: p.toolCallId,
        content: p.content,
        ...(p.isError === true ? { is_error: true } : {}),
      });
    } else {
      texts.push({ type: 'text', text: p.text });
    }
  }
  return [...results, ...texts];
}

function assistantBlocks(m: Extract<ConverseMessage, { role: 'assistant' }>): Block[] {
  if (m.raw?.format === 'anthropic' && Array.isArray(m.raw.content)) {
    const blocks = m.raw.content as unknown as Block[];
    return m.inLoop === true ? blocks : blocks.filter((b) => !isThinking(b));
  }
  return [
    ...(m.text === '' ? [] : [{ type: 'text', text: m.text } as const]),
    ...m.toolCalls.map((c): Block => ({
      type: 'tool_use',
      id: c.id,
      name: c.name,
      input: c.input,
    })),
  ];
}

async function converse(client: Anthropic, req: ConverseRequest): Promise<ConverseResponse> {
  const params = converseParams(req);
  let msg: Anthropic.Message;
  try {
    msg = await client.messages.create(params, { signal: req.signal, timeout: HTTP_TIMEOUT_MS });
  } catch (err) {
    throw mapError(err);
  }
  return converseResponseOf(msg);
}

/**
 * The text, the tool calls and the content as plain JSON (a JSON round trip, so a turn
 * stored and read back replays byte for byte the same as the one kept in memory).
 */
function converseResponseOf(msg: Anthropic.Message): ConverseResponse {
  const content = JSON.parse(JSON.stringify(msg.content)) as Block[];
  const toolCalls: ToolCall[] = [];
  for (const b of content) {
    if (b.type === 'tool_use') {
      toolCalls.push({ id: b.id, name: b.name, input: b.input as Record<string, JsonValue> });
    }
  }
  const stopReason: ConverseStopReason = msg.stop_reason === 'tool_use' ? 'tool_use' : stopOf(msg);
  return {
    text: textOf(msg),
    toolCalls,
    raw: { format: 'anthropic', content: content as unknown as JsonValue },
    usage: usageOf(msg),
    stopReason,
  };
}

/** `custom_id`s and batch ids go into URLs and a wait filter: nothing but these characters. */
const ID = /^[A-Za-z0-9_-]{1,64}$/;

async function submitBatch(
  client: Anthropic,
  req: BatchSubmitRequest,
): Promise<{ batchId: string }> {
  if (!ID.test(req.customId)) {
    throw new NonRetryableError(`anthropic: invalid batch custom_id "${req.customId}"`);
  }
  const params = requestParams(req);
  try {
    const batch = await client.messages.batches.create(
      { requests: [{ custom_id: req.customId, params }] },
      { signal: req.signal, timeout: HTTP_TIMEOUT_MS },
    );
    if (!ID.test(batch.id)) {
      throw new Error(`anthropic: unexpected batch id "${batch.id}"`);
    }
    return { batchId: batch.id };
  } catch (err) {
    throw mapError(err);
  }
}

async function pollBatch(client: Anthropic, req: BatchPollRequest): Promise<BatchStatus> {
  const options = { signal: req.signal, timeout: HTTP_TIMEOUT_MS };
  try {
    const batch = await client.messages.batches.retrieve(req.batchId, {}, options);
    if (batch.processing_status !== 'ended') {
      return { status: 'in_progress' };
    }
    const results = await client.messages.batches.results(req.batchId, {}, options);
    for await (const entry of results) {
      if (entry.custom_id === req.customId) {
        return outcomeOf(entry.result, req.structured);
      }
    }
    throw new NonRetryableError(
      `anthropic: batch ${req.batchId} ended without a result for ${req.customId}`,
    );
  } catch (err) {
    throw mapError(err);
  }
}

function outcomeOf(
  result: Anthropic.Messages.MessageBatchResult,
  structured: boolean,
): BatchStatus {
  switch (result.type) {
    case 'succeeded': {
      const { error, ...response } = responseOf(result.message, structured);
      return { status: 'succeeded', response, ...(error === undefined ? {} : { error }) };
    }
    case 'errored': {
      const e = result.error.error;
      return {
        status: 'errored',
        error: `anthropic: ${e.type}: ${e.message}`,
        retryable: e.type !== 'invalid_request_error',
      };
    }
    case 'expired':
      return {
        status: 'expired',
        error: 'anthropic: the batch expired before the request was processed',
        retryable: true,
      };
    case 'canceled':
      return {
        status: 'canceled',
        error: 'anthropic: the batch was canceled',
        retryable: true,
      };
  }
}

function textOf(msg: Anthropic.Message): string {
  return msg.content
    .filter((b): b is Anthropic.TextBlock => b.type === 'text')
    .map((b) => b.text)
    .join('');
}

function usageOf(msg: Anthropic.Message): LlmResponse['usage'] {
  return {
    input: msg.usage.input_tokens,
    output: msg.usage.output_tokens,
    cacheRead: msg.usage.cache_read_input_tokens ?? 0,
    cacheWrite: msg.usage.cache_creation_input_tokens ?? 0,
  };
}

function stopOf(msg: Anthropic.Message): StopReason {
  switch (msg.stop_reason) {
    case 'end_turn':
    case 'stop_sequence':
      return 'end';
    case 'max_tokens':
      return 'max_tokens';
    case 'model_context_window_exceeded':
      return 'context_window';
    case 'refusal':
      return 'refusal';
    default:
      return 'other';
  }
}

/**
 * Never puts the key in a message: the SDK's messages carry the status and the API's own
 * error text only. An abort (`signal`) is rethrown untouched for the executor to classify.
 */
function mapError(err: unknown): Error {
  if (err instanceof Anthropic.APIUserAbortError) {
    return err;
  }
  if (
    err instanceof Anthropic.AuthenticationError ||
    err instanceof Anthropic.PermissionDeniedError ||
    err instanceof Anthropic.NotFoundError ||
    err instanceof Anthropic.BadRequestError ||
    err instanceof Anthropic.UnprocessableEntityError ||
    // 413: the same request can never fit, so trying it again cannot help.
    (err instanceof Anthropic.APIError && err.status === 413)
  ) {
    return new NonRetryableError(describe(err), { cause: err });
  }
  if (err instanceof Anthropic.APIError) {
    return new Error(describe(err), { cause: err });
  }
  if (err instanceof Anthropic.AnthropicError) {
    return new Error(`anthropic: ${err.message}`, { cause: err });
  }
  return err instanceof Error ? err : new Error(String(err));
}

/** `anthropic: 401 authentication_error: API key is invalid.` rather than the raw JSON body. */
function describe(err: { status?: number | undefined; error?: unknown; message: string }): string {
  const body = err.error as { error?: { type?: unknown; message?: unknown } } | undefined;
  const type = body?.error?.type;
  const message = body?.error?.message;
  if (typeof message === 'string') {
    const status = err.status === undefined ? '' : `${String(err.status)} `;
    const kind = typeof type === 'string' ? `${type}: ` : '';
    return `anthropic: ${status}${kind}${message}`;
  }
  return `anthropic: ${err.message}`;
}
