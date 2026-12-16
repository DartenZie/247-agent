import { setTimeout as sleep } from 'node:timers/promises';

import { z } from 'zod';

import { errorMessage } from '../errors.js';
import { EFFORTS, type Effort } from '../llm/config.js';
import { BudgetExceededError } from '../llm/errors.js';
import type {
  ConverseCall,
  ConverseCallResult,
  LlmCallContext,
  LlmPort,
  SystemBlock,
  ToolCall,
  ToolChoice,
} from '../llm/types.js';
import { redact, redactions } from '../secrets/redact.js';
import type {
  ConversationEntry,
  ConversationKey,
  ConversationRecord,
  ConversationsPort,
  NewConversationEntry,
} from '../store/conversations.js';
import type { JsonValue } from '../store/types.js';
import { ChatBudget, ChatContext, ChatMessages, type ChatDefaultsConfig } from './chat-config.js';
import {
  callConnector,
  runToolCall,
  toolDefinition,
  type ChatTool,
  type ChatToolContext,
  type ChatTurn,
  type ToolResume,
} from './chat-tools.js';
import {
  MAX_WINDOW_ENTRIES,
  systemBlocks,
  tailText,
  turnMessages,
  windowStart,
  type TurnFrame,
} from './chat-window.js';
import { timerDuration, parseDuration } from '../config/duration.js';
import {
  isRetryable,
  NonRetryableError,
  OutcomeUnknownError,
  type ActionContext,
  type ActionRunner,
  type ConnectorClients,
} from './types.js';

const PROVIDER = /^[a-z][a-z0-9_]*$/;
const CONNECTOR = /^[a-z][a-z0-9_-]*$/;

/**
 * docs/internal/chat-action.md: one turn of a conversation per run. A person's
 * `chat.message` opens the turn; the runner holds the conversation, waits `debounce`, reads
 * the chat, and runs a tool loop through `ctx.llm.converse` whose replies go to the chat.
 * Every field is static: nothing is rendered.
 */
export const ChatAction = z
  .strictObject({
    kind: z.literal('chat'),
    /** The chat connector the conversation lives on: it posts the replies and reads `typing`. */
    connector: z.string().regex(CONNECTOR, 'connector names are [a-z][a-z0-9_-]*'),
    provider: z.string().regex(PROVIDER, 'provider names are [a-z][a-z0-9_]*').optional(),
    model: z.string().min(1).optional(),
    effort: z.enum(EFFORTS).optional(),
    max_tokens: z.number().int().positive().max(128_000).optional(),
    /** The author's part of the system prompt, inline or from a file under the config directory. */
    system: z.string().min(1).optional(),
    system_file: z.string().min(1).optional(),
    max_tool_calls: z.number().int().min(0).max(64).optional(),
    debounce: timerDuration({ hint: 'durations look like 500ms, 2s', zero: true }).optional(),
    budget: ChatBudget.optional(),
    context: ChatContext.optional(),
    messages: ChatMessages.optional(),
  })
  .superRefine((a, ctx) => {
    if (a.system !== undefined && a.system_file !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['system'],
        message: 'use either "system" or "system_file", not both',
      });
    }
    const statics: [string, string | undefined][] = [
      ['system', a.system],
      ['system_file', a.system_file],
      ['messages.budget', a.messages?.budget],
      ['messages.failure', a.messages?.failure],
      ['messages.refusal', a.messages?.refusal],
    ];
    for (const [path, value] of statics) {
      if (value?.includes('${') === true) {
        ctx.addIssue({
          code: 'custom',
          path: path.split('.'),
          message: 'a chat action is static: nothing in it is rendered, so it cannot hold ${…}',
        });
      }
    }
  });

export type ChatActionConfig = z.infer<typeof ChatAction>;

/** The steps of a turn, in order; `onStep` is called after each (a test seam). */
export const CHAT_STEPS = [
  'acquired',
  'debounced',
  'caught_up',
  'framed',
  'responded',
  'recorded',
  'sent',
  'tool_started',
  'tool_done',
  'tool_recorded',
] as const;
export type ChatStep = (typeof CHAT_STEPS)[number];

export interface ChatRunnerOptions {
  /**
   * The tools a turn offers the model. Called on every pass of a turn; it must give the
   * same set for one turn (`tools` stay identical through a tool loop).
   */
  tools?: ((turn: ChatTurn, action: ChatActionConfig) => readonly ChatTool[]) | undefined;
  /** Called after each step of the turn: how tests stop the daemon at every step. */
  onStep?: ((step: ChatStep, ctx: ActionContext) => Promise<void> | void) | undefined;
}

/** How long a run parked behind another turn waits before it looks again (a safety net). */
export const BUSY_WAIT_MS = 10 * 60_000;
/** How often the typing indicator is renewed; the chat shows it for about five seconds. */
export const TYPING_EVERY_MS = 4000;
/** How long a fixed message may take once the attempt's own signal is gone (a timeout). */
const FIXED_SEND_MS = 15_000;
const SEND_TIMEOUT_MS = 60_000;

/** The settings of one turn, frozen at its first model call. */
interface TurnSettings {
  provider: string;
  model: string;
  effort?: Effort | undefined;
  maxTokens: number;
  maxToolCalls: number;
  maxUsd?: number | undefined;
  taskDailyUsd?: number | undefined;
  system: SystemBlock[];
  messages: { budget: string; failure: string; refusal: string };
}

/** What a run keeps in `runs.progress` between its attempts and waits. */
interface Progress {
  frame?: TurnFrame & { settings: TurnSettings };
  /** The `ref`s whose `send` returned. */
  sent?: string[];
}

/** The fixed messages, by why they were sent. */
type Fixed = 'budget' | 'failure' | 'refusal';

/** The `chat` runner without tools. */
export const runChat: ActionRunner = createChatRunner();

/** A `chat` runner with the tools and the step hook given. */
export function createChatRunner(opts: ChatRunnerOptions = {}): ActionRunner {
  return async (action, ctx) => runTurn(ChatAction.parse(action), ctx, opts);
}

function idText(value: JsonValue | undefined): string | undefined {
  return typeof value === 'string' || typeof value === 'number' ? String(value) : undefined;
}

function need<T>(value: T | undefined, what: string): T {
  if (value === undefined) {
    throw new NonRetryableError(`no ${what} is configured`);
  }
  return value;
}

async function runTurn(
  cfg: ChatActionConfig,
  ctx: ActionContext,
  opts: ChatRunnerOptions,
): Promise<JsonValue> {
  const llm = need(ctx.llm, 'llm service');
  const connectors = need(ctx.connectors, 'connector supervisor');
  const conversations = need(ctx.conversations, 'conversation store');
  const event = ctx.event;
  const p = event.payload;
  const chatId =
    p !== null && typeof p === 'object' && !Array.isArray(p) ? idText(p.chat_id) : undefined;
  if (event.type !== 'chat.message' || chatId === undefined) {
    throw new NonRetryableError(
      'a chat turn starts from a chat.message event with a chat_id; to replay one, publish it with oa emit chat.message',
    );
  }
  const key: ConversationKey = { connector: cfg.connector, chat_id: chatId };
  const got = conversations.acquire(key);
  if (got.status === 'read') {
    ctx.log.info('chat.absorbed', { conversation: got.conversation.id, by: got.by });
    return {
      reply: null,
      absorbed_by: got.by,
      tool_calls: [],
      conversation: conversationView(got.conversation),
      usage: usageOf([]),
    };
  }
  if (got.status === 'busy') {
    // Park on the holder's lifecycle event, published however it ends; then look again.
    ctx.log.info('chat.busy', { conversation: got.conversation.id, holder: got.holder });
    return ctx.suspend(
      {
        type: `task.${got.holder_task}.*`,
        filter: `payload.run_id == '${got.holder}'`,
        timeoutMs: BUSY_WAIT_MS,
        on_timeout: 'succeed',
      },
      { chat: 'busy', holder: got.holder },
    );
  }
  const turn = new Turn(cfg, ctx, opts, llm, connectors, conversations, got.conversation);
  return turn.run(got.turn_started);
}

function conversationView(c: ConversationRecord): JsonValue {
  return { id: c.id, connector: c.connector, chat_id: c.chat_id };
}

/** What the model calls of a turn cost, summed over its response entries. */
function usageOf(responses: readonly ConversationEntry[]): JsonValue {
  const sum = { calls: 0, input: 0, output: 0, cache_read: 0, cache_write: 0, usd: 0 };
  for (const e of responses) {
    const u = (e.content as { usage?: Record<string, number> } | null)?.usage;
    if (u === undefined) {
      continue;
    }
    sum.calls += 1;
    sum.input += u.input ?? 0;
    sum.output += u.output ?? 0;
    sum.cache_read += u.cache_read ?? 0;
    sum.cache_write += u.cache_write ?? 0;
    sum.usd += u.usd ?? 0;
  }
  return { ...sum, usd: Math.round(sum.usd * 1e6) / 1e6 };
}

/** Replaces secret values in every string of a JSON value. */
function redactJson(value: JsonValue, hide: readonly (readonly [string, string])[]): JsonValue {
  if (hide.length === 0) {
    return value;
  }
  if (typeof value === 'string') {
    return redact(value, hide);
  }
  if (Array.isArray(value)) {
    return value.map((v) => redactJson(v, hide));
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactJson(v, hide)]));
  }
  return value;
}

/** Why the attempt's signal was aborted, by the executor's error names. */
function abortKind(signal: AbortSignal): 'timeout' | 'cancel' | 'stop' {
  const name = (signal.reason as Error | undefined)?.name;
  return name === 'RunTimeoutError' ? 'timeout' : name === 'RunCancelledError' ? 'cancel' : 'stop';
}

interface ResponseContent {
  tool_calls?: ToolCall[];
  stop_reason?: string;
  /** The closing call after `max_tool_calls`: its calls, if any, are never run. */
  closing?: boolean;
  fixed?: Fixed;
  /** A budget message's `BudgetExceededError.scope`. */
  scope?: BudgetExceededError['scope'];
  error?: string;
}

function contentOf(e: ConversationEntry): ResponseContent {
  const c = e.content;
  return c !== null && typeof c === 'object' && !Array.isArray(c) ? c : {};
}

/** The calls of a response that are to be run: only after a `tool_use` stop. */
function callsToRun(e: ConversationEntry): ToolCall[] {
  const c = contentOf(e);
  return c.stop_reason === 'tool_use' && c.closing !== true ? (c.tool_calls ?? []) : [];
}

/** One turn of a conversation the run holds. */
class Turn {
  private readonly runId: string;
  private readonly hide: [string, string][];
  private readonly progress: Progress;
  private readonly tools: ReadonlyMap<string, ChatTool>;
  private readonly turn: ChatTurn;
  /** Set while the run parks through a tool: the hold stays, nothing else happens. */
  private parking = false;
  /** Set once a fixed message covers the turn's failure. */
  private covered = false;
  private typing: { stop: () => void } | undefined;

  constructor(
    private readonly cfg: ChatActionConfig,
    private readonly ctx: ActionContext,
    private readonly opts: ChatRunnerOptions,
    private readonly llm: LlmPort,
    private readonly connectors: ConnectorClients,
    private readonly conversations: ConversationsPort,
    private readonly conv: ConversationRecord,
  ) {
    this.runId = ctx.run.id;
    this.hide = redactions(ctx.secrets);
    const saved = ctx.progress;
    this.progress =
      saved !== null && typeof saved === 'object' && !Array.isArray(saved)
        ? structuredClone(saved)
        : {};
    this.turn = {
      kind: 'user',
      conversation: { id: conv.id, connector: conv.connector, chat_id: conv.chat_id },
      trigger: ctx.event,
    };
    const list = opts.tools?.(this.turn, cfg) ?? [];
    this.tools = new Map(list.map((t) => [t.name, t]));
  }

  private get lastAttempt(): boolean {
    return this.ctx.run.attempt >= (this.ctx.attempts ?? 1);
  }

  private async step(name: ChatStep): Promise<void> {
    await this.opts.onStep?.(name, this.ctx);
  }

  private save(): void {
    this.ctx.saveProgress(this.progress as unknown as JsonValue);
  }

  async run(started: boolean): Promise<JsonValue> {
    try {
      await this.step('acquired');
      const debounce = parseDuration(this.cfg.debounce ?? this.defaults.debounce);
      if (!started && debounce > 0) {
        await sleep(debounce, undefined, { signal: this.ctx.signal });
      }
      await this.step('debounced');
      this.startTyping();
      return await this.loop();
    } catch (err) {
      return await this.failed(err);
    } finally {
      this.stopTyping();
    }
  }

  private get defaults(): ChatDefaultsConfig {
    return this.llm.chatDefaults;
  }

  /** The settings a new turn starts with: the action's own, else `defaults.chat`. */
  private resolveSettings(): TurnSettings {
    const d = this.defaults;
    const cfg = this.cfg;
    const provider = cfg.provider ?? d.provider ?? this.llm.defaults.provider;
    if (provider === undefined) {
      throw new NonRetryableError(
        'no provider: set action.provider, defaults.chat.provider or defaults.llm.provider',
      );
    }
    const caps = [cfg.budget?.max_usd ?? d.budget.max_usd, this.ctx.task.budget?.max_usd].filter(
      (x) => x !== undefined,
    );
    const authored =
      cfg.system ??
      (cfg.system_file === undefined ? undefined : this.llm.readSystemFile(cfg.system_file));
    const system = systemBlocks(authored);
    const summary = this.conversations.get(this.conv.id)?.summary;
    if (summary !== null && summary !== undefined && summary !== '') {
      system.push({
        text: `What the conversation before the messages below was about:\n${summary}`,
      });
    }
    return {
      provider,
      model: cfg.model ?? d.model,
      effort: cfg.effort ?? d.effort,
      maxTokens: cfg.max_tokens ?? d.max_tokens,
      maxToolCalls: cfg.max_tool_calls ?? d.max_tool_calls,
      maxUsd: caps.length === 0 ? undefined : Math.min(...caps),
      taskDailyUsd: cfg.budget?.daily_usd ?? d.budget.daily_usd,
      system,
      messages: {
        budget: cfg.messages?.budget ?? d.messages.budget,
        failure: cfg.messages?.failure ?? d.messages.failure,
        refusal: cfg.messages?.refusal ?? d.messages.refusal,
      },
    };
  }

  /** The turn's frozen frame, made and saved at its first model call. */
  private frame(): TurnFrame & { settings: TurnSettings } {
    const saved = this.progress.frame;
    if (saved !== undefined) {
      return saved;
    }
    const settings = this.resolveSettings();
    const max = this.cfg.context?.max_tokens ?? this.defaults.context.max_tokens;
    const after = this.conversations.get(this.conv.id)?.summary_upto ?? 0;
    const newest = this.conversations.entries(this.conv.id, {
      after,
      last: MAX_WINDOW_ENTRIES,
    });
    const from = windowStart(newest, max);
    const window = newest.filter((e) => e.id >= from);
    const frame = {
      from,
      upto: newest.at(-1)?.id ?? from,
      tail: tailText(new Date(), window),
      settings,
    };
    this.progress.frame = frame;
    this.save();
    return frame;
  }

  /** What this run appended in its turn: responses, fixed messages, notes, tool calls and results. */
  private own(): ConversationEntry[] {
    return this.conversations
      .entries(this.conv.id, { run_id: this.runId, limit: 5000 })
      .filter(
        (e) =>
          e.role === 'assistant' || e.role === 'tool' || (e.role === 'daemon' && e.kind === 'note'),
      );
  }

  private append(entry: NewConversationEntry): ConversationEntry {
    const clean: NewConversationEntry = {
      ...entry,
      ...(entry.text === undefined || entry.text === null
        ? {}
        : { text: redact(entry.text, this.hide) }),
      ...(entry.content === undefined ? {} : { content: redactJson(entry.content, this.hide) }),
      ...(entry.raw === undefined ? {} : { raw: redactJson(entry.raw, this.hide) }),
    };
    return this.conversations.append(this.conv.id, clean).entry;
  }

  private callKey(id: string): string {
    return `${this.runId}/${id}`;
  }

  private async loop(): Promise<JsonValue> {
    for (;;) {
      const own = this.own();
      const last = own.filter((e) => e.role === 'assistant' && e.kind !== 'tool_call').at(-1);
      if (last !== undefined) {
        const c = contentOf(last);
        if (c.fixed !== undefined) {
          return this.endFixed(last, c);
        }
        const calls = callsToRun(last);
        if (calls.length === 0) {
          if (c.stop_reason === 'refusal') {
            return this.fixed('refusal', 'the model refused');
          }
          if ((last.text ?? '').trim() === '') {
            // A cut-off or empty answer: the failure message stands in for it.
            throw new NonRetryableError(
              `the model ended its turn (${c.stop_reason ?? 'unknown'}) without a reply`,
            );
          }
          return this.done(last);
        }
        await this.ensureSent(last);
        await this.runCalls(calls, own);
      }
      await this.respond();
    }
  }

  /** Catches up, calls the model once and records the response before anything acts on it. */
  private async respond(): Promise<void> {
    this.conversations.catchUp(this.conv.id);
    await this.step('caught_up');
    const fresh = this.progress.frame === undefined;
    const frame = this.frame();
    if (fresh) {
      await this.step('framed');
    }
    const s = frame.settings;
    const own = this.own();
    const executed = own.filter((e) => e.kind === 'tool_call').length;
    const responses = own.filter((e) => e.role === 'assistant' && e.kind === 'reply').length;
    // Each response before the last runs at least one call, so `max_tool_calls + 1` responses
    // is a whole turn; a model that repeats call ids would otherwise ask forever.
    const closing =
      this.tools.size > 0 && (executed >= s.maxToolCalls || responses > s.maxToolCalls);
    const last = own.filter((e) => e.role === 'assistant' && e.kind === 'reply').at(-1);
    if (closing && last !== undefined && callsToRun(last).length > 0) {
      this.append({
        role: 'daemon',
        kind: 'note',
        ref: `chat:${this.runId}:limit`,
        text: `This turn's limit of ${String(s.maxToolCalls)} tool calls is reached. Write your reply now, without tools.`,
      });
    }
    const entries = this.conversations.entries(this.conv.id, {
      after: frame.from - 1,
      limit: 5000,
    });
    const toolChoice: ToolChoice = closing ? 'none' : 'auto';
    const call: ConverseCall = {
      provider: s.provider,
      model: s.model,
      system: s.system,
      messages: turnMessages(entries, frame),
      tools: [...this.tools.values()].map(toolDefinition),
      ...(this.tools.size > 0 ? { toolChoice } : {}),
      maxTokens: s.maxTokens,
      effort: s.effort,
      maxUsd: s.maxUsd,
      taskDailyUsd: s.taskDailyUsd,
    };
    const cctx: LlmCallContext = {
      run: this.ctx.run,
      task: this.ctx.task.name,
      signal: this.ctx.signal,
      log: this.ctx.log,
    };
    let res: ConverseCallResult;
    try {
      res = await this.llm.converse(call, cctx);
    } catch (err) {
      if (err instanceof BudgetExceededError) {
        await this.fixed('budget', err.message, this.ctx.signal, err.scope);
      }
      throw err;
    }
    await this.step('responded');
    const n = own.filter((e) => e.role === 'assistant' && e.kind === 'reply').length + 1;
    this.append({
      role: 'assistant',
      kind: 'reply',
      text: res.text,
      raw: res.raw as unknown as JsonValue,
      ref: `chat:${this.runId}:${String(n)}`,
      content: {
        tool_calls: res.toolCalls as unknown as JsonValue,
        stop_reason: res.stopReason,
        ...(closing ? { closing: true } : {}),
        model: s.model,
        usage: {
          input: res.usage.input,
          output: res.usage.output,
          cache_read: res.usage.cacheRead,
          cache_write: res.usage.cacheWrite,
          usd: res.usd,
        },
      },
    });
    this.conversations.setInputTokens(
      this.conv.id,
      res.usage.input + res.usage.cacheRead + res.usage.cacheWrite,
    );
    await this.step('recorded');
  }

  /** Sends a response's text once: the `ref` makes a repeat after a crash post nothing. */
  private async ensureSent(entry: ConversationEntry): Promise<void> {
    const text = entry.text ?? '';
    const ref = entry.ref;
    if (text.trim() === '' || ref === null || (this.progress.sent ?? []).includes(ref)) {
      return;
    }
    await this.send(text, ref, this.ctx.signal);
    this.progress.sent = [...(this.progress.sent ?? []), ref];
    this.save();
    await this.step('sent');
  }

  private async send(text: string, ref: string, signal: AbortSignal): Promise<void> {
    const args = {
      text,
      chat_id: this.conv.chat_id,
      ref,
      correlation_id: this.ctx.event.correlation_id,
    };
    try {
      await callConnector(this.connectors, this.cfg.connector, 'send', args, {
        signal,
        timeoutMs: SEND_TIMEOUT_MS,
      });
    } catch (err) {
      if (err instanceof OutcomeUnknownError) {
        // The ref makes a repeat safe: the connector finds the first message.
        throw new Error(`send got no answer; repeated with its ref: ${err.message}`, {
          cause: err,
        });
      }
      throw err;
    }
  }

  /** Runs the response's calls one after another: each stored before it runs, its result after. */
  private async runCalls(calls: readonly ToolCall[], own: ConversationEntry[]): Promise<void> {
    const s = this.frame().settings;
    const has = (id: string, kind: string): boolean =>
      own.some((e) => e.tool_call_id === this.callKey(id) && e.kind === kind);
    let executed = own.filter((e) => e.kind === 'tool_call').length;
    for (const call of calls) {
      if (has(call.id, 'tool_result')) {
        continue;
      }
      const started = has(call.id, 'tool_call');
      if (!started && executed >= s.maxToolCalls) {
        this.recordResult(call, {
          content: `not run: this turn's limit of ${String(s.maxToolCalls)} tool calls is reached`,
          isError: true,
        });
        continue;
      }
      if (!started) {
        this.append({
          role: 'assistant',
          kind: 'tool_call',
          tool_call_id: this.callKey(call.id),
          content: { call_id: call.id, name: call.name, input: call.input },
        });
        executed += 1;
        await this.step('tool_started');
      }
      const outcome = await runToolCall(this.tools, call, this.toolContext(call, started));
      await this.step('tool_done');
      this.recordResult(call, outcome);
      await this.step('tool_recorded');
    }
  }

  private recordResult(call: ToolCall, outcome: { content: string; isError: boolean }): void {
    this.append({
      role: 'tool',
      kind: 'tool_result',
      tool_call_id: this.callKey(call.id),
      text: outcome.content,
      content: { call_id: call.id, name: call.name, is_error: outcome.isError },
    });
    this.ctx.log.info('chat.tool_call', { tool: call.name, error: outcome.isError });
  }

  private toolContext(call: ToolCall, started: boolean): ChatToolContext {
    const r = this.ctx.resume;
    const data = r?.resume;
    const mine =
      r !== undefined &&
      data !== null &&
      typeof data === 'object' &&
      !Array.isArray(data) &&
      data.chat === 'tool' &&
      data.call === call.id;
    const resumed: ToolResume | undefined = mine
      ? {
          data: (data as Record<string, JsonValue>).data ?? null,
          outcome: r.outcome,
          event: r.event,
        }
      : undefined;
    return {
      action: this.ctx,
      turn: this.turn,
      callId: call.id,
      dedupKey: `chat:${this.runId}:${call.id}`,
      repeat: started,
      resumed,
      park: (spec, parked) => {
        this.parking = true;
        this.stopTyping();
        this.ctx.log.info('chat.parked', { tool: call.name, wait_type: spec.type });
        return this.ctx.suspend(spec, { chat: 'tool', call: call.id, data: parked });
      },
    };
  }

  /** The final response: sent, the conversation let go, the result for `emit`. */
  private async done(last: ConversationEntry): Promise<JsonValue> {
    this.stopTyping();
    await this.ensureSent(last);
    this.conversations.release(this.conv.id);
    const result = this.result(last.text ?? '');
    const usage = (result as { usage: { calls: number; usd: number } }).usage;
    this.ctx.log.info('chat.turn', {
      conversation: this.conv.id,
      tool_calls: (result as { tool_calls: unknown[] }).tool_calls.length,
      model_calls: usage.calls,
      usd: usage.usd,
    });
    return result;
  }

  private result(reply: string): JsonValue {
    const own = this.own();
    const results = new Map(
      own.filter((e) => e.kind === 'tool_result').map((e) => [e.tool_call_id, e]),
    );
    return {
      reply,
      tool_calls: own
        .filter((e) => e.kind === 'tool_call')
        .map((e) => {
          const c = e.content as { call_id?: string; name?: string } | null;
          const res = results.get(e.tool_call_id);
          return {
            id: c?.call_id ?? null,
            name: c?.name ?? null,
            error: (res?.content as { is_error?: boolean } | null)?.is_error === true,
          };
        }),
      conversation: conversationView(this.conv),
      usage: usageOf(own.filter((e) => e.role === 'assistant' && e.kind === 'reply')),
    };
  }

  /**
   * Sends a fixed message instead of a model's reply: stored first, under its own `ref`, so
   * a repeat finds it. A refusal ends the turn as a reply; a budget or a failure then fails
   * the run with `error`.
   */
  private async fixed(
    kind: Fixed,
    error: string,
    signal = this.ctx.signal,
    scope?: BudgetExceededError['scope'],
  ): Promise<JsonValue> {
    const s = this.progress.frame?.settings ?? this.resolveSettings();
    const entry = this.append({
      role: 'assistant',
      kind: 'notice',
      ref: `chat:${this.runId}:${kind}`,
      text: s.messages[kind],
      content: { fixed: kind, error, ...(scope === undefined ? {} : { scope }) },
    });
    this.ctx.log.warn('chat.fixed_message', { reason: kind, error });
    this.stopTyping();
    if (signal === this.ctx.signal) {
      return this.endFixed(entry, contentOf(entry));
    }
    await this.send(entry.text ?? '', entry.ref ?? '', signal);
    return this.endFixed(entry, contentOf(entry), true);
  }

  private async endFixed(
    entry: ConversationEntry,
    c: ResponseContent,
    sent = false,
  ): Promise<JsonValue> {
    this.stopTyping();
    if (!sent) {
      await this.ensureSent(entry);
    }
    this.covered = true;
    this.conversations.release(this.conv.id);
    if (c.fixed === 'refusal') {
      return this.result(entry.text ?? '');
    }
    throw c.fixed === 'budget'
      ? new BudgetExceededError(c.scope ?? 'task', c.error ?? 'budget exceeded')
      : new NonRetryableError(c.error ?? 'the turn failed');
  }

  /**
   * Every way out that is not a reply. A park, a stop and a failure the executor retries
   * keep the hold: the run is still active and resumes its turn. A failure that ends the
   * run sends the failure message first (once) and lets the conversation go.
   */
  private async failed(err: unknown): Promise<never> {
    if (this.parking) {
      throw err;
    }
    if (this.covered) {
      throw err;
    }
    const signal = this.ctx.signal;
    if (signal.aborted) {
      const why = abortKind(signal);
      if (why === 'cancel') {
        this.conversations.release(this.conv.id);
      } else if (why === 'timeout' && this.lastAttempt) {
        await this.cover(errorMessage(signal.reason), AbortSignal.timeout(FIXED_SEND_MS));
      }
      throw err;
    }
    if (isRetryable(err) && !this.lastAttempt) {
      throw err;
    }
    await this.cover(errorMessage(err), signal);
    throw err;
  }

  /** The failure message, best effort, then the hold released. */
  private async cover(error: string, signal: AbortSignal): Promise<void> {
    try {
      await this.fixed('failure', redact(error, this.hide), signal);
    } catch (sendErr) {
      if (!this.covered) {
        this.ctx.log.error('chat.fixed_failed', { error: errorMessage(sendErr) });
        this.conversations.release(this.conv.id);
      }
    }
  }

  private startTyping(): void {
    if (this.typing !== undefined) {
      return;
    }
    let busy = false;
    let stopped = false;
    const tick = (): void => {
      if (busy || stopped || this.ctx.signal.aborted) {
        return;
      }
      busy = true;
      this.connectors
        .call(
          this.cfg.connector,
          'typing',
          { chat_id: this.conv.chat_id },
          { signal: this.ctx.signal, timeoutMs: TYPING_EVERY_MS },
        )
        .catch((err: unknown) => {
          // A chat without `typing` (or a hiccup): the turn goes on without the indicator.
          stopped = true;
          this.ctx.log.debug('chat.typing_failed', { error: errorMessage(err) });
        })
        .finally(() => {
          busy = false;
        });
    };
    const timer = setInterval(tick, TYPING_EVERY_MS);
    timer.unref();
    tick();
    this.typing = {
      stop: () => {
        stopped = true;
        clearInterval(timer);
      },
    };
  }

  private stopTyping(): void {
    this.typing?.stop();
  }
}
