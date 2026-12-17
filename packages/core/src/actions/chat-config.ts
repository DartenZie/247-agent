import { z } from 'zod';

import { DURATION, parseDuration, timerDuration } from '../config/duration.js';
import { EFFORTS } from '../llm/config.js';

const NAME = /^[a-z][a-z0-9_]*$/;
const DURATION_HINT = 'durations look like 500ms, 2s, 5m';

/** The conversation model a `chat` action uses unless told otherwise. */
export const DEFAULT_CHAT_MODEL = 'claude-sonnet-5';
/** The model that writes a conversation's rolling summary unless told otherwise. */
export const DEFAULT_SUMMARY_MODEL = 'claude-haiku-4-5';

const text = z.string().min(1);
const usd = z.number().positive();
const windowTokens = z.number().int().min(1000).max(1_000_000);

/**
 * The fixed texts a `chat` turn sends without a model (docs/tasks/chat.md): when a budget
 * refuses the call, when the turn fails for good, when the model refuses, and the mark put
 * after a reply cut off at `max_tokens`. Static, so they can be written in the operator's
 * language. An action may override each one.
 */
export const ChatMessages = z.strictObject({
  budget: text.optional(),
  failure: text.optional(),
  refusal: text.optional(),
  cut: text.optional(),
});

/** A `chat` action's money: per turn (one run) and per UTC day for the task. */
export const ChatBudget = z.strictObject({
  max_usd: usd.optional(),
  daily_usd: usd.optional(),
});

/** `idle`: a duration, or `never` for no compaction after a pause. */
const idleDuration = z.union([
  z
    .string()
    .regex(DURATION, 'durations look like 30m, 6h, 1d; or never')
    .refine((d) => !DURATION.test(d) || parseDuration(d) > 0, 'must be longer than 0'),
  z.literal('never'),
]);

const keepTokens = z.number().int().min(0).max(1_000_000);

/** The window and its compaction, as a turn uses them: the action's own, else `defaults.chat`. */
export interface ChatContextSettings {
  max_tokens: number;
  compact_at: number;
  keep_recent: number;
  idle: string;
  summary_model: string;
}

/** The three sizes, any of them unset. */
interface ContextSizes {
  max_tokens?: number | undefined;
  compact_at?: number | undefined;
  keep_recent?: number | undefined;
}

/**
 * Why the three sizes contradict each other, or undefined. `compact_at` measures the whole
 * input of the last call and `max_tokens` the window alone, so a `compact_at` at or above
 * `max_tokens` lets the window reach its hard limit, where its start moves every turn and the
 * cached prefix is lost, before a compaction is due. A `keep_recent` at or above `compact_at`
 * leaves an input past the threshold after a compaction, so the next turn compacts again.
 */
export function contextConflicts(c: ContextSizes): { path: string; message: string }[] {
  const out: { path: string; message: string }[] = [];
  if (c.compact_at !== undefined && c.max_tokens !== undefined && c.compact_at >= c.max_tokens) {
    out.push({
      path: 'compact_at',
      message: `compact_at (${String(c.compact_at)}) must be below max_tokens (${String(c.max_tokens)}): the window would reach its hard limit before a compaction is due`,
    });
  }
  if (c.keep_recent !== undefined && c.compact_at !== undefined && c.keep_recent >= c.compact_at) {
    out.push({
      path: 'keep_recent',
      message: `keep_recent (${String(c.keep_recent)}) must be below compact_at (${String(c.compact_at)}): a compaction would leave the input past the threshold`,
    });
  }
  return out;
}

function refineContext(c: ContextSizes, ctx: z.RefinementCtx): void {
  for (const issue of contextConflicts(c)) {
    ctx.addIssue({ code: 'custom', path: [issue.path], message: issue.message });
  }
}

/**
 * How much of the conversation one turn sends to the model, and when it is compacted
 * (docs/internal/chat-action.md, "Compaction"). Sizes are tokens.
 */
export const ChatContext = z
  .strictObject({
    /**
     * The estimated input tokens of the conversation window, at most: the hard limit past
     * which the oldest entries after the summary are left out of the model input (never
     * deleted).
     */
    max_tokens: windowTokens.optional(),
    /** The input size the provider reported for the last call past which the turn compacts after its reply. */
    compact_at: windowTokens.optional(),
    /** The estimated tokens of the newest entries a compaction keeps verbatim. */
    keep_recent: keepTokens.optional(),
    /** A pause after the assistant's last answer past which the next turn compacts first. */
    idle: idleDuration.optional(),
    /** The model that writes the summary, on the conversation's provider. */
    summary_model: z.string().min(1).optional(),
  })
  .superRefine(refineContext);

/**
 * `defaults.chat` in agent.yaml (docs/internal/chat-action.md): what a `chat` action falls
 * back to. Read through `LlmService.configure`, so a reload applies it to the next turn.
 */
export const ChatDefaults = z
  .strictObject({
    /** Falls back to `defaults.llm.provider`. */
    provider: z.string().regex(NAME, 'provider names are [a-z][a-z0-9_]*').optional(),
    model: z.string().min(1).default(DEFAULT_CHAT_MODEL),
    effort: z.enum(EFFORTS).default('low'),
    max_tokens: z.number().int().positive().max(128_000).default(4096),
    /** Tool calls in one turn; past it the model writes its closing message without tools. */
    max_tool_calls: z.number().int().min(0).max(64).default(8),
    /** How long a turn waits before it reads the chat, so quick messages make one turn. */
    debounce: timerDuration({ hint: DURATION_HINT, zero: true }).default('2s'),
    /** The task `timeout` of a `chat` task that sets none: the active time of one attempt. */
    timeout: timerDuration({ hint: DURATION_HINT, zero: false }).default('5m'),
    budget: z.strictObject({ max_usd: usd.default(1), daily_usd: usd.optional() }).prefault({}),
    context: z
      .strictObject({
        max_tokens: windowTokens.default(30_000),
        compact_at: windowTokens.default(20_000),
        keep_recent: keepTokens.default(6000),
        idle: idleDuration.default('6h'),
        summary_model: z.string().min(1).default(DEFAULT_SUMMARY_MODEL),
      })
      .superRefine(refineContext)
      .prefault({}),
    messages: z
      .strictObject({
        budget: text.default('I cannot answer right now: the budget for the assistant is used up.'),
        failure: text.default(
          'Sorry, something went wrong and I could not answer. Please try again later.',
        ),
        refusal: text.default('I cannot help with that.'),
        cut: text.default('[The answer was cut off here: it was too long.]'),
      })
      .prefault({}),
  })
  .prefault({});

export type ChatDefaultsConfig = z.infer<typeof ChatDefaults>;

/** The context settings of an action: each field its own, else `defaults.chat.context`. */
export function chatContextSettings(
  own: { [K in keyof ChatContextSettings]?: ChatContextSettings[K] | undefined } | undefined,
  d: ChatDefaultsConfig['context'],
): ChatContextSettings {
  return {
    max_tokens: own?.max_tokens ?? d.max_tokens,
    compact_at: own?.compact_at ?? d.compact_at,
    keep_recent: own?.keep_recent ?? d.keep_recent,
    idle: own?.idle ?? d.idle,
    summary_model: own?.summary_model ?? d.summary_model,
  };
}

/** The action's fields that decide a turn's provider and money. */
export interface ChatBudgetSource {
  provider?: string | undefined;
  budget?: { max_usd?: number | undefined; daily_usd?: number | undefined } | undefined;
}

/**
 * The provider and the caps every model call of a turn runs under: the action's own, else
 * `defaults.chat`, else `defaults.llm.provider`; the turn's cap is the smaller of the
 * action's (or `defaults.chat.budget.max_usd`) and the task's `budget.max_usd`.
 */
export function chatCallSettings(
  action: ChatBudgetSource,
  d: ChatDefaultsConfig,
  llmProvider: string | undefined,
  taskMaxUsd: number | undefined,
): { provider: string | undefined; maxUsd: number | undefined; taskDailyUsd: number | undefined } {
  const caps = [action.budget?.max_usd ?? d.budget.max_usd, taskMaxUsd].filter(
    (x) => x !== undefined,
  );
  return {
    provider: action.provider ?? d.provider ?? llmProvider,
    maxUsd: caps.length === 0 ? undefined : Math.min(...caps),
    taskDailyUsd: action.budget?.daily_usd ?? d.budget.daily_usd,
  };
}
