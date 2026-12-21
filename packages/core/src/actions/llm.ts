import { z } from 'zod';

import { LLM_BATCH_ENDED } from '../bus/matcher.js';
import { currentAction } from '../config/aliases.js';
import { BATCH_WAIT_MS } from '../llm/batches.js';
import { Budget, EFFORTS } from '../llm/config.js';
import type { LlmCall, LlmCallContext, LlmCallResult, LlmPort } from '../llm/types.js';
import type { JsonValue } from '../store/types.js';
import { OutputSchemaFile, readSchemaFile } from './output-schema.js';
import { NonRetryableError, type ActionContext } from './types.js';

const NAME = /^[a-z][a-z0-9_]*$/;

/**
 * docs/internal/model-actions.md: one model call, optional structured output, no loop. `provider` and
 * `model` fall back to `defaults.llm`. The system prompt is static (it is prompt-cached);
 * everything volatile goes in `prompt`, which is rendered last (`input` is its older name,
 * `config/aliases.ts`). `batch: true` sends the call
 * through the provider's Message Batches API at half price and parks the run until the
 * result arrives as an `llm.batch.ended` event.
 */
export const LlmAction = z
  .strictObject({
    kind: z.literal('llm'),
    provider: z.string().regex(NAME, 'provider names are [a-z][a-z0-9_]*').optional(),
    model: z.string().min(1).optional(),
    /** Sonnet/Opus 5 only; adapters drop it on models without an effort parameter. */
    effort: z.enum(EFFORTS).optional(),
    max_tokens: z.number().int().positive().max(128_000).optional(),
    /** Inline system prompt, or `system_file` relative to the agent.yaml directory. */
    system: z.string().min(1).optional(),
    system_file: z.string().min(1).optional(),
    /** Templated; the user turn. */
    prompt: z.string().min(1),
    /**
     * A JSON Schema object, inline or as a file relative to agent.yaml; with it the result
     * is the parsed object, without it `{text}`.
     */
    output_schema: z
      .union([OutputSchemaFile, z.looseObject({ type: z.literal('object') })])
      .optional(),
    budget: Budget.optional(),
    /** Message Batches (anthropic providers): half price, the run waits up to 25h for the result. */
    batch: z.boolean().optional(),
  })
  .superRefine((a, ctx) => {
    if (a.system !== undefined && a.system_file !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['system'],
        message: 'use either "system" or "system_file", not both',
      });
    }
    for (const key of ['system', 'system_file'] as const) {
      if (a[key]?.includes('${')) {
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message: 'system prompts are static (prompt cache); put dynamic content in "prompt"',
        });
      }
    }
  });

export type LlmActionConfig = z.infer<typeof LlmAction>;

export async function runLlm(action: unknown, ctx: ActionContext): Promise<JsonValue> {
  // A run pinned by an older build may hold older field names.
  const cfg = LlmAction.parse(currentAction(action));
  const llm = ctx.llm;
  if (llm === undefined) {
    throw new NonRetryableError('no llm service is configured');
  }
  const provider = cfg.provider ?? llm.defaults.provider;
  const model = cfg.model ?? llm.defaults.model;
  if (provider === undefined) {
    throw new NonRetryableError('no provider: set action.provider or defaults.llm.provider');
  }
  if (model === undefined) {
    throw new NonRetryableError('no model: set action.model or defaults.llm.model');
  }
  const maxTokens = cfg.max_tokens ?? llm.defaults.max_tokens;
  const system =
    cfg.system ?? (cfg.system_file === undefined ? undefined : llm.readSystemFile(cfg.system_file));
  const input = ctx.renderText(cfg.prompt);
  const caps = [cfg.budget?.max_usd, ctx.task.budget?.max_usd].filter((x) => x !== undefined);
  const maxUsd = caps.length === 0 ? undefined : Math.min(...caps);
  const call: LlmCall = {
    provider,
    model,
    system,
    input,
    outputSchema:
      typeof cfg.output_schema === 'string'
        ? readSchemaFile((f) => llm.readSystemFile(f), cfg.output_schema, { object: true })
        : cfg.output_schema,
    maxTokens,
    effort: cfg.effort ?? llm.defaults.effort,
    maxUsd,
  };
  const cctx: LlmCallContext = {
    run: ctx.run,
    task: ctx.task.name,
    signal: ctx.signal,
    log: ctx.log,
  };
  const res =
    cfg.batch === true ? await runBatched(llm, call, cctx, ctx) : await llm.call(call, cctx);
  return resultOf(res, cfg, maxTokens);
}

/** What the run waited for: the batch and the attempt that submitted it. */
const BatchResume = z.object({ batch_id: z.string(), attempt: z.number().int() });

/**
 * `batch: true`: the first entry submits and parks the run on `llm.batch.ended` for its
 * batch; the service's poller publishes that event once the batch ended, which resumes the
 * run here with the result. A batch that errored, expired or was canceled fails this
 * attempt (retryably unless the provider rejected the request); the retry sees the same
 * resume and submits again. A restart after a succeeded batch reads the result again
 * instead of paying twice.
 */
async function runBatched(
  llm: LlmPort,
  call: LlmCall,
  cctx: LlmCallContext,
  ctx: ActionContext,
): Promise<LlmCallResult> {
  const resume = ctx.resume;
  const waited = BatchResume.safeParse(resume?.resume);
  if (resume !== undefined && waited.success) {
    const batchId = waited.data.batch_id;
    if (resume.outcome === 'timeout') {
      throw new NonRetryableError(
        `batch ${batchId} did not end within ${String(BATCH_WAIT_MS / 3_600_000)}h`,
      );
    }
    const out = llm.batchResult(resume.event?.payload ?? null, { maxUsd: call.maxUsd }, cctx);
    if (out.status === 'succeeded') {
      return out.result;
    }
    if (waited.data.attempt === ctx.run.attempt) {
      const message = `batch ${batchId} ${out.status}: ${out.error}`;
      throw out.retryable ? new Error(message) : new NonRetryableError(message);
    }
    // A retry of that failed attempt: submit a new batch.
  }
  const { batchId } = await llm.submitBatch(call, cctx);
  return ctx.suspend(
    {
      type: LLM_BATCH_ENDED,
      filter: `payload.batch_id == '${batchId}'`,
      timeoutMs: BATCH_WAIT_MS,
      on_timeout: 'fail',
    },
    { batch_id: batchId, attempt: ctx.run.attempt },
  );
}

/**
 * The run's result, the non-retryable failure a truncated or refused response is, or the
 * retryable one an unusable structured output is.
 */
function resultOf(res: LlmCallResult, cfg: LlmActionConfig, maxTokens: number): JsonValue {
  if (res.stopReason === 'max_tokens') {
    throw new NonRetryableError(
      `output truncated at max_tokens ${String(maxTokens)}; raise it or shorten the task`,
    );
  }
  if (res.stopReason === 'context_window') {
    throw new NonRetryableError(
      "output truncated: the input and the answer filled the model's context window; shorten the input or ask for less",
    );
  }
  if (res.stopReason === 'refusal') {
    throw new NonRetryableError('the model refused the request');
  }
  if (res.error !== undefined) {
    // Billed and ledgered, but unusable: the next attempt may do better, within the same cap.
    throw new Error(res.error);
  }
  if (cfg.output_schema !== undefined && res.stopReason === 'other') {
    // Billed and ledgered too; nothing was parsed, so there is no result to route.
    throw new Error('the response stopped without a structured output (stop reason: other)');
  }
  return cfg.output_schema === undefined ? { text: res.text ?? '' } : res.output;
}
