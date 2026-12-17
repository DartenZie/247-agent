import { z } from 'zod';

import { DURATION, parseDuration, timerDuration } from '../config/duration.js';
import { EFFORTS } from '../llm/config.js';

const NAME = /^[a-z][a-z0-9_]*$/;
const DURATION_HINT = 'durations look like 500ms, 2s, 5m';

/** The conversation model a `chat` action uses unless told otherwise. */
export const DEFAULT_CHAT_MODEL = 'claude-sonnet-5';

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

/** The longest `run_task` may hold the conversation waiting for the run it started. */
export const MAX_CHAT_WAIT = '2m';

/**
 * How long `run_task` waits for the run it started to end, from `0s` (report it as running at
 * once) to `MAX_CHAT_WAIT`: the conversation stays held meanwhile.
 */
export const ChatWait = timerDuration({ hint: DURATION_HINT, zero: true }).refine(
  (d) => !DURATION.test(d) || parseDuration(d) <= parseDuration(MAX_CHAT_WAIT),
  `must be at most ${MAX_CHAT_WAIT}: the conversation is held while run_task waits`,
);

/** How much of the conversation one turn sends to the model. */
export const ChatContext = z.strictObject({
  /**
   * The estimated input tokens of the conversation window, at most: the oldest entries are
   * left out of the model input (never deleted) until the rest fits.
   */
  max_tokens: windowTokens.optional(),
});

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
    /** How long `run_task` waits for the run it started to end (`ChatWait`). */
    wait: ChatWait.default('10s'),
    /** The task `timeout` of a `chat` task that sets none: the active time of one attempt. */
    timeout: timerDuration({ hint: DURATION_HINT, zero: false }).default('5m'),
    budget: z.strictObject({ max_usd: usd.default(1), daily_usd: usd.optional() }).prefault({}),
    context: z.strictObject({ max_tokens: windowTokens.default(30_000) }).prefault({}),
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
