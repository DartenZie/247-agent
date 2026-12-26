import { setTimeout as sleep } from 'node:timers/promises';

import { z } from 'zod';

import { compileTask, type CompiledTask } from '../bus/matcher.js';
import { parseDuration, timerDuration } from '../config/duration.js';
import { CHAT_GROUP } from '../connectors/chat-group.js';
import { errorMessage } from '../errors.js';
import { validateNamePattern } from '../expr/glob.js';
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
  ToolDefinition,
} from '../llm/types.js';
import { redact, redactions } from '../secrets/redact.js';
import { MAX_SKILLS } from '../skills/skills.js';
import { CONVERSATION_EVENT_TYPES } from '../store/conversations.js';
import type {
  ConversationEntry,
  ConversationRecord,
  ConversationsPort,
  NewConversationEntry,
} from '../store/conversations.js';
import type { EventRecord, JsonValue } from '../store/types.js';
import { validateTypePattern } from '../config/validators.js';
import { CORE_EVENT_NAMESPACES, coreOnlyPattern } from './chat-allow.js';
import { ChatConfirmTimeout } from './chat-confirm.js';
import {
  ChatBudget,
  chatCallSettings,
  ChatContext,
  ChatMessages,
  ChatWait,
  type ChatDefaultsConfig,
} from './chat-config.js';
import {
  resolveTurn,
  type ChatExtension,
  type ChatPerson,
  type ChatTurn,
  type ChatTurnKind,
  type EndTurn,
} from './chat-extension.js';
import {
  callConnector,
  capText,
  runToolCall,
  toolDefinition,
  type ChatTool,
  type ChatToolContext,
  type ToolCallOutcome,
  type ToolResume,
} from './chat-tools.js';
import {
  MAX_WINDOW_ENTRIES,
  serverTimeZone,
  systemBlocks,
  tailText,
  turnMessages,
  windowBounds,
  type TurnFrame,
} from './chat-window.js';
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
    /**
     * More chat connectors that get the reply of an event turn whose event began in no chat,
     * in their default chat. On the chat group, unset: the group's other members.
     */
    report_to: z
      .array(z.string().regex(CONNECTOR, 'connector names are [a-z][a-z0-9_-]*'))
      .optional(),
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
    /**
     * The tasks `run_task` may start: names, or patterns where `*` stands for any
     * characters. None by default. Never a chat task, never one with `chat: false`.
     */
    tasks: z
      .array(
        z.string().superRefine((p, ctx) => {
          const problem = validateNamePattern(p);
          if (problem !== null) {
            ctx.addIssue({ code: 'custom', message: problem });
          }
        }),
      )
      .optional(),
    /** The event types `emit_event` may publish, as trigger patterns. None by default. */
    events: z.array(z.string().min(1)).optional(),
    /** How long `run_task` waits for the run it started to end before it reports it running. */
    wait: ChatWait.optional(),
    /**
     * Task name patterns, as in `tasks`, that `run_task` starts only after a person taps the
     * tap-only question the daemon posts (`chat-confirm.ts`). None by default.
     */
    confirm: z
      .array(
        z.string().superRefine((p, ctx) => {
          const problem = validateNamePattern(p);
          if (problem !== null) {
            ctx.addIssue({ code: 'custom', message: problem });
          }
        }),
      )
      .optional(),
    /** How long the confirmation question waits for its tap; `CONFIRM_TIMEOUT` (5m) when unset. */
    confirm_timeout: ChatConfirmTimeout.optional(),
    /**
     * Skill directories (`SKILL.md` with `name` and `description`), relative to the config
     * directory or absolute: the model loads one when a message needs it (`chat-skills.ts`).
     */
    skills: z.array(z.string().min(1)).max(MAX_SKILLS).optional(),
    /**
     * The tools the model is offered, by name; absent: every tool the extensions offer. A
     * name no extension registers fails validation (`checkChatTask` in `config/schema.ts`).
     */
    tools: z.array(z.string().min(1)).optional(),
    /** Task name patterns whose tasks and runs the read tools show; absent: every task. */
    inspect: z
      .array(
        z.string().superRefine((p, ctx) => {
          const problem = validateNamePattern(p);
          if (problem !== null) {
            ctx.addIssue({ code: 'custom', message: problem });
          }
        }),
      )
      .optional(),
  })
  .superRefine((a, ctx) => {
    a.events?.forEach((p, i) => {
      const invalid = validateTypePattern(p);
      if (invalid !== null) {
        ctx.addIssue({ code: 'custom', path: ['events', i], message: invalid });
      } else if (coreOnlyPattern(p)) {
        ctx.addIssue({
          code: 'custom',
          path: ['events', i],
          message: `chat never publishes ${p.split('.')[0] ?? ''}.* events: they belong to the daemon (${CORE_EVENT_NAMESPACES.join(', ')})`,
        });
      }
    });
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
      ['messages.cut', a.messages?.cut],
      ...(a.skills ?? []).map((d, i): [string, string] => [`skills.${String(i)}`, d]),
    ];
    for (const [path, value] of statics) {
      if (value?.includes('${') === true) {
        ctx.addIssue({
          code: 'custom',
          path: path.split('.').map((p) => (/^\d+$/.test(p) ? Number(p) : p)),
          message: 'a chat action is static: nothing in it is rendered, so it cannot hold ${…}',
        });
      }
    }
    a.tools?.forEach((name, i) => {
      if (a.tools?.indexOf(name) !== i) {
        ctx.addIssue({ code: 'custom', path: ['tools', i], message: `"${name}" is listed twice` });
      }
    });
  });

export type ChatActionConfig = z.infer<typeof ChatAction>;

/**
 * The steps of a turn; `onStep` is called after each (a test seam). Not every turn goes
 * through every step: a fixed message, a tool call and a reply each have their own.
 */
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
  'fixed_recorded',
  'after_reply',
] as const;
export type ChatStep = (typeof CHAT_STEPS)[number];

export interface ChatRunnerOptions {
  /** The extensions every turn runs with, in this order (`chat-registry.ts` for the default). */
  extensions?: readonly ChatExtension[] | undefined;
  /** Called after each step of the turn: how tests stop the daemon at every step. */
  onStep?: ((step: ChatStep, ctx: ActionContext) => Promise<void> | void) | undefined;
}

/** Characters of an event turn's payload the conversation keeps; the rest is cut. */
export const EVENT_PAYLOAD_CHARS = 4000;

/** The tail's word on an event turn: what it is for, and that it acts on nothing. */
const EVENT_TURN_NOTE =
  "No person wrote: this turn reports the event in the daemon's last note above. Tell the chat briefly what happened and what it means for them. Nothing can be started, published or cancelled in this turn; if something should be, say so and let a person ask for it.";

/** How long a run parked behind another turn waits before it looks again (a safety net). */
export const BUSY_WAIT_MS = 10 * 60_000;
/** How often the typing indicator is renewed; the chat shows it for about five seconds. */
export const TYPING_EVERY_MS = 4000;
/** How long a fixed message may take once the attempt's own signal is gone (a timeout). */
const FIXED_SEND_MS = 15_000;
const SEND_TIMEOUT_MS = 60_000;

/** The settings of one turn, frozen when its frame is made. */
interface TurnSettings {
  provider: string;
  model: string;
  effort?: Effort | undefined;
  maxTokens: number;
  maxToolCalls: number;
  maxUsd?: number | undefined;
  taskDailyUsd?: number | undefined;
  system: SystemBlock[];
  messages: { budget: string; failure: string; refusal: string; cut: string };
}

/** The frame: the window, the tail, the settings and the tool definitions of one turn. */
type Frame = TurnFrame & { settings: TurnSettings; tools: ToolDefinition[] };

/** What a run keeps in `runs.progress` between its attempts and waits. */
interface Progress {
  frame?: Frame;
  /** The `ref`s whose `send` returned. */
  sent?: string[];
  /** `ChatTurn.marks`. */
  marks?: string[];
}

/** The fixed messages, by why they were sent. */
type Fixed = 'budget' | 'failure' | 'refusal';

/** A `chat` runner with the extensions and the step hook given. */
export function createChatRunner(opts: ChatRunnerOptions = {}): ActionRunner {
  return async (action, ctx) => runTurn(ChatAction.parse(action), ctx, opts);
}

function need<T>(value: T | undefined, what: string): T {
  if (value === undefined) {
    throw new NonRetryableError(`no ${what} is configured`);
  }
  return value;
}

const NO_USAGE = { calls: 0, input: 0, output: 0, cache_read: 0, cache_write: 0, usd: 0 };

async function runTurn(
  cfg: ChatActionConfig,
  ctx: ActionContext,
  opts: ChatRunnerOptions,
): Promise<JsonValue> {
  const llm = need(ctx.llm, 'llm service');
  const connectors = need(ctx.connectors, 'connector supervisor');
  const conversations = need(ctx.conversations, 'conversation store');
  const chats = cfg.connector === CHAT_GROUP ? ctx.chatGroup?.members() : undefined;
  if (chats !== undefined) {
    // Left on the group by `resolveChatTask`: a replayed message whose chat is not known.
    throw new NonRetryableError(
      `the message's chat_id has a conversation in none of ${chats.join(', ')}, or in several, so connector: ${CHAT_GROUP} cannot tell where to answer: name one of them as the task's connector to replay it`,
    );
  }
  const start = await resolveTurn(ctx, cfg);
  if (start.kind === 'invalid') {
    throw new NonRetryableError(start.reason);
  }
  if (start.kind === 'none') {
    ctx.log.info('chat.no_turn', { reason: start.reason });
    return {
      reply: null,
      skipped: start.reason,
      tool_calls: [],
      conversation: null,
      usage: NO_USAGE,
    };
  }
  const got = conversations.acquire(start.key);
  if (got.status === 'read') {
    ctx.log.info('chat.absorbed', { conversation: got.conversation.id, by: got.by });
    return {
      reply: null,
      absorbed_by: got.by,
      tool_calls: [],
      conversation: conversationView(got.conversation),
      usage: NO_USAGE,
    };
  }
  if (got.status === 'duplicate') {
    // The conversation already holds this message: it is not answered again, before or
    // after a reset, and nothing is sent to the chat.
    const duplicate = { message_id: got.entry.message_id, entry_id: got.entry.id };
    ctx.log.info('chat.duplicate', {
      conversation: got.conversation.id,
      ...duplicate,
      read_by: got.entry.run_id,
    });
    return {
      reply: null,
      duplicate,
      tool_calls: [],
      conversation: conversationView(got.conversation),
      usage: NO_USAGE,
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
  const turn = new Turn(
    cfg,
    ctx,
    opts,
    llm,
    connectors,
    conversations,
    got.conversation,
    start.kind,
  );
  return turn.run(got.turn_started);
}

function conversationView(c: ConversationRecord): JsonValue {
  return { id: c.id, connector: c.connector, chat_id: c.chat_id };
}

/** What the model calls of a turn cost, summed over its response entries. */
function usageOf(responses: readonly ConversationEntry[]): JsonValue {
  const sum = { ...NO_USAGE };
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
  /** The entry answers the turn: a final reply with text, or a fixed message (`store.md`). */
  final?: boolean;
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

function obj(value: JsonValue | undefined | null): Record<string, JsonValue> | undefined {
  return value !== null && value !== undefined && typeof value === 'object' && !Array.isArray(value)
    ? value
    : undefined;
}

function idText(value: JsonValue | undefined): string | null {
  return typeof value === 'string' || typeof value === 'number' ? String(value) : null;
}

/** One turn of a conversation the run holds. */
class Turn {
  private readonly runId: string;
  private readonly hide: (readonly [string, string])[];
  private readonly progress: Progress;
  private readonly extensions: readonly ChatExtension[];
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
    kind: ChatTurnKind,
  ) {
    this.runId = ctx.run.id;
    // Every configured secret's value, and the action's own: longest first.
    this.hide = [...(ctx.redactions ?? []), ...redactions(ctx.secrets)].sort(
      (a, b) => b[0].length - a[0].length,
    );
    const saved = obj(ctx.progress);
    this.progress = saved === undefined ? {} : structuredClone(saved);
    this.extensions = opts.extensions ?? [];
    this.turn = {
      kind,
      conversation: { id: conv.id, connector: conv.connector, chat_id: conv.chat_id },
      trigger: ctx.event,
      // An event turn answers nobody: a person's message read meanwhile is another run's.
      people: () => (kind === 'user' ? this.people() : []),
      marks: {
        has: (key) => (this.progress.marks ?? []).includes(key),
        add: (key) => {
          if (!(this.progress.marks ?? []).includes(key)) {
            this.progress.marks = [...(this.progress.marks ?? []), key];
            this.save();
          }
        },
      },
    };
    // The action's `tools` list, when set, is the one switch over every extension's tools.
    const listed = cfg.tools === undefined ? undefined : new Set(cfg.tools);
    const tools = new Map<string, ChatTool>();
    for (const ext of this.extensions) {
      for (const tool of ext.tools?.(this.turn, cfg, ctx) ?? []) {
        if (listed === undefined || listed.has(tool.name)) {
          tools.set(tool.name, tool);
        }
      }
    }
    this.tools = tools;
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

  /**
   * The people whose messages this turn answers: every person's message addressed to the
   * assistant after the last answer another run gave.
   */
  private people(): ChatPerson[] {
    const recent = this.conversations.entries(this.conv.id, { last: MAX_WINDOW_ENTRIES });
    const answered = recent.findLastIndex(
      (e) => e.role === 'assistant' && e.run_id !== this.runId && contentOf(e).final === true,
    );
    const byId = new Map<string, ChatPerson>();
    for (const e of recent.slice(answered + 1)) {
      if (e.role !== 'user' || e.kind !== 'message' || e.addressed === false) {
        continue;
      }
      const from = obj(obj(e.content)?.from);
      const id = idText(from?.id);
      const person: ChatPerson = {
        id,
        name: typeof from?.name === 'string' ? from.name : null,
        username: typeof from?.username === 'string' ? from.username : null,
        entry: e,
      };
      byId.set(id ?? `entry:${String(e.id)}`, person);
    }
    return [...byId.values()];
  }

  /** The settings a new turn starts with: the action's own, else `defaults.chat`. */
  private resolveSettings(): TurnSettings {
    const d = this.defaults;
    const cfg = this.cfg;
    const { provider, maxUsd, taskDailyUsd } = chatCallSettings(
      cfg,
      d,
      this.llm.defaults.provider,
      this.ctx.task.budget?.max_usd,
    );
    if (provider === undefined) {
      throw new NonRetryableError(
        'no provider: set action.provider, defaults.chat.provider or defaults.llm.provider',
      );
    }
    const authored =
      cfg.system ??
      (cfg.system_file === undefined ? undefined : this.llm.readSystemFile(cfg.system_file));
    const extra = this.extensions
      .flatMap((e) => e.system?.(this.turn, cfg, this.ctx) ?? [])
      .map((text) => redact(text, this.hide));
    const summary = this.conversations.get(this.conv.id)?.summary;
    return {
      provider,
      model: cfg.model ?? d.model,
      effort: cfg.effort ?? d.effort,
      maxTokens: cfg.max_tokens ?? d.max_tokens,
      maxToolCalls: cfg.max_tool_calls ?? d.max_tool_calls,
      maxUsd,
      taskDailyUsd,
      system: systemBlocks(authored, extra, summary),
      messages: {
        budget: cfg.messages?.budget ?? d.messages.budget,
        failure: cfg.messages?.failure ?? d.messages.failure,
        refusal: cfg.messages?.refusal ?? d.messages.refusal,
        cut: cfg.messages?.cut ?? d.messages.cut,
      },
    };
  }

  /** Makes the turn's frame once and saves it: what every model call of the turn repeats. */
  private async makeFrame(): Promise<Frame> {
    const settings = this.resolveSettings();
    const max = this.cfg.context?.max_tokens ?? this.defaults.context.max_tokens;
    const after = this.conversations.get(this.conv.id)?.summary_upto ?? 0;
    const newest = this.conversations.entries(this.conv.id, {
      after,
      last: MAX_WINDOW_ENTRIES,
    });
    const { from, upto } = windowBounds(newest, after, max);
    // Open questions stay open after a compaction folded them: read past the summary.
    const recent =
      after === 0 ? newest : this.conversations.entries(this.conv.id, { last: MAX_WINDOW_ENTRIES });
    const extra: Record<string, JsonValue> =
      this.turn.kind === 'event' ? { turn: { kind: 'event', note: EVENT_TURN_NOTE } } : {};
    for (const ext of this.extensions) {
      const fields = await ext.tail?.(this.turn, this.cfg, this.ctx);
      if (fields !== undefined) {
        Object.assign(extra, redactJson(fields, this.hide));
      }
    }
    const frame: Frame = {
      from,
      upto,
      undelivered: this.conversations.undelivered(this.conv.id, from, upto, this.runId),
      tail: tailText(new Date(), serverTimeZone(), recent, extra),
      settings,
      tools: [...this.tools.values()].map(toolDefinition),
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

  /**
   * Appends with every configured secret's value replaced. A `raw` that holds one is dropped
   * rather than altered: changed thinking blocks fail their signature check.
   */
  private append(entry: NewConversationEntry): ConversationEntry {
    let raw = entry.raw;
    if (raw !== undefined && raw !== null) {
      const clean = redactJson(raw, this.hide);
      raw = JSON.stringify(clean) === JSON.stringify(raw) ? raw : undefined;
    }
    const clean: NewConversationEntry = {
      ...entry,
      ...(entry.text === undefined || entry.text === null
        ? {}
        : { text: redact(entry.text, this.hide) }),
      ...(entry.content === undefined ? {} : { content: redactJson(entry.content, this.hide) }),
      raw,
    };
    return this.conversations.append(this.conv.id, clean).entry;
  }

  private callKey(id: string): string {
    return `${this.runId}/${id}`;
  }

  /** Whether a person's message is one the task's own trigger takes: else it is context only. */
  private readonly addressed = (event: EventRecord): boolean => {
    this.trigger ??= compileTask(this.ctx.task);
    return this.trigger.explain(event).matched;
  };
  private trigger: CompiledTask | undefined;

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
            // An empty answer: the failure message stands in for it.
            throw new NonRetryableError(
              `the model ended its turn (${c.stop_reason ?? 'unknown'}) without a reply`,
            );
          }
          return this.done(last);
        }
        await this.ensureSent(last);
        await this.runCalls(calls, own);
      }
      const ended = await this.respond();
      if (ended !== undefined) {
        return ended;
      }
    }
  }

  /**
   * Catches up, makes the frame on the first pass (after the extensions' `beforeTurn`),
   * calls the model once and records the response before anything acts on it. Returns the
   * run's result when an extension ended the turn.
   */
  private async respond(): Promise<JsonValue | undefined> {
    // An event turn stops before a person's message: that message's own run answers it.
    this.conversations.catchUp(this.conv.id, {
      addressed: this.addressed,
      stopBeforeMessage: this.turn.kind === 'event',
    });
    await this.step('caught_up');
    let frame = this.progress.frame;
    if (frame === undefined) {
      for (const ext of this.extensions) {
        const end: EndTurn | undefined = await ext.beforeTurn?.(this.turn, this.cfg, this.ctx);
        if (end !== undefined) {
          return this.endTurn(ext.name, end.end);
        }
      }
      if (this.turn.kind === 'event') {
        this.recordEvent();
      }
      frame = await this.makeFrame();
      await this.step('framed');
    }
    const s = frame.settings;
    const own = this.own();
    const executed = own.filter((e) => e.kind === 'tool_call').length;
    const responses = own.filter((e) => e.role === 'assistant' && e.kind === 'reply').length;
    // Each response before the last runs at least one call, so `max_tool_calls + 1` responses
    // is a whole turn; a model that repeats call ids would otherwise ask forever.
    const hasTools = frame.tools.length > 0;
    const closing = hasTools && (executed >= s.maxToolCalls || responses > s.maxToolCalls);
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
      tools: frame.tools,
      ...(hasTools ? { toolChoice } : {}),
      maxTokens: s.maxTokens,
      effort: s.effort,
      maxUsd: s.maxUsd,
      taskDailyUsd: s.taskDailyUsd,
    };
    const inputName = `reply:${String(responses + 1)}`;
    this.ctx.modelInputs?.record(inputName, {
      kind: 'converse',
      provider: call.provider,
      model: call.model,
      system: call.system as unknown as JsonValue[],
      messages: call.messages as unknown as JsonValue[],
      tools: call.tools as unknown as JsonValue[],
      tool_choice: call.toolChoice,
      max_tokens: call.maxTokens,
      effort: call.effort,
    });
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
        if (!err.sent) {
          this.ctx.modelInputs?.discard(inputName); // the model never received it
        }
        await this.fixed('budget', err.message, this.ctx.signal, err.scope);
      }
      throw err;
    }
    await this.step('responded');
    const n = responses + 1;
    const runs = res.stopReason === 'tool_use' && !closing && res.toolCalls.length > 0;
    // A reply cut off at `max_tokens` is posted with a mark saying so.
    const cut = res.stopReason === 'max_tokens' && res.text.trim() !== '';
    const text = cut ? `${res.text}\n\n${s.messages.cut}` : res.text;
    this.append({
      role: 'assistant',
      kind: 'reply',
      text,
      raw: res.raw as unknown as JsonValue,
      ref: `chat:${this.runId}:${String(n)}`,
      content: {
        tool_calls: res.toolCalls as unknown as JsonValue,
        stop_reason: res.stopReason,
        ...(closing ? { closing: true } : {}),
        ...(!runs && text.trim() !== '' ? { final: true } : {}),
        ...(cut ? { cut: true } : {}),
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
    return undefined;
  }

  /**
   * An event turn's trigger as the daemon's note, once per event: the entry is keyed by the
   * event, so a repeat, or a second chat task's turn on the same event in the same chat, finds
   * it (and the latter is absorbed). The payload is data, redacted and capped.
   */
  private recordEvent(): void {
    const e = this.ctx.event;
    const clean = redactJson(e.payload ?? null, this.hide);
    const text = JSON.stringify(clean);
    const payload: JsonValue =
      text.length <= EVENT_PAYLOAD_CHARS ? clean : capText(text, EVENT_PAYLOAD_CHARS);
    this.append({
      role: 'daemon',
      kind: 'event',
      event_id: e.id,
      text: `The daemon reports the event ${e.type} from ${e.source}.`,
      content: {
        event: { id: e.id, type: e.type, source: e.source, at: e.ts, origin: e.origin, payload },
      },
    });
  }

  /** Sends a response's text once: the `ref` makes a repeat after a crash post nothing. */
  private async ensureSent(entry: ConversationEntry): Promise<void> {
    const text = entry.text ?? '';
    const ref = entry.ref;
    if (text.trim() === '' || ref === null || (this.progress.sent ?? []).includes(ref)) {
      return;
    }
    await this.send(entry, this.ctx.signal);
    this.progress.sent = [...(this.progress.sent ?? []), ref];
    this.save();
    await this.step('sent');
  }

  /**
   * Posts an entry's text under its `ref`, then records the message ids the chat returned:
   * the proof of delivery that makes a failed run's answer count (`store.md`) and lets a
   * reply quote it. A chat that returns no id is recorded as `sent:<ref>`.
   */
  private async send(entry: ConversationEntry, signal: AbortSignal): Promise<void> {
    const ref = entry.ref ?? '';
    const args = {
      text: entry.text ?? '',
      chat_id: this.conv.chat_id,
      ref,
      correlation_id: this.ctx.event.correlation_id,
    };
    try {
      const out = obj(
        await callConnector(this.connectors, this.cfg.connector, 'send', args, {
          signal,
          timeoutMs: SEND_TIMEOUT_MS,
        }),
      );
      const listed = Array.isArray(out?.message_ids) ? out.message_ids : [out?.message_id];
      const ids = listed.map((id) => idText(id ?? undefined)).filter((id) => id !== null);
      this.conversations.delivered(this.conv.id, entry.id, ids.length > 0 ? ids : [`sent:${ref}`]);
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
    const s = this.progress.frame?.settings ?? this.resolveSettings();
    const has = (id: string, kind: string): boolean =>
      own.some((e) => e.tool_call_id === this.callKey(id) && e.kind === kind);
    let executed = own.filter((e) => e.kind === 'tool_call').length;
    for (const call of calls) {
      if (has(call.id, 'tool_result')) {
        continue;
      }
      const started = has(call.id, 'tool_call');
      if (!started && executed >= s.maxToolCalls) {
        this.recordResult(
          call,
          {
            content: `not run: this turn's limit of ${String(s.maxToolCalls)} tool calls is reached`,
            isError: true,
            kind: 'refused',
          },
          false,
        );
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
      const outcome = await this.execute(call, started);
      await this.step('tool_done');
      this.recordResult(call, outcome);
      await this.step('tool_recorded');
    }
  }

  /**
   * The tools a call may run: those the turn's frame offered the model that the live set
   * still has. A tool a reload removed, or one the model was never offered (a `tools` list
   * changed after the frame was made), answers as an unknown tool.
   */
  private offered(): ReadonlyMap<string, ChatTool> {
    const frame = this.progress.frame;
    if (frame === undefined) {
      return this.tools;
    }
    const names = new Set(frame.tools.map((t) => t.name));
    return new Map([...this.tools].filter(([name]) => names.has(name)));
  }

  /**
   * One call. A park and a stop propagate; an error the next attempt may fix fails this one;
   * any other error goes back to the model as an `error` result, so the turn goes on.
   */
  private async execute(call: ToolCall, started: boolean): Promise<ToolCallOutcome> {
    try {
      return await runToolCall(this.offered(), call, this.toolContext(call, started));
    } catch (err) {
      if (
        this.parking ||
        this.ctx.signal.aborted ||
        (err as Error).name === 'RunSuspendedError' ||
        (isRetryable(err) && !this.lastAttempt)
      ) {
        throw err;
      }
      this.ctx.log.warn('chat.tool_failed', {
        tool: call.name,
        error: redact(errorMessage(err), this.hide),
      });
      return { content: `error: ${errorMessage(err)}`, isError: true, kind: 'error' };
    }
  }

  /** `started`: the call ran (else it was refused past `max_tool_calls`). */
  private recordResult(call: ToolCall, outcome: ToolCallOutcome, started = true): void {
    this.append({
      role: 'tool',
      kind: 'tool_result',
      tool_call_id: this.callKey(call.id),
      text: outcome.content,
      content: {
        call_id: call.id,
        name: call.name,
        is_error: outcome.isError,
        outcome: outcome.kind,
      },
    });
    this.ctx.log.info('chat.tool_call', { tool: call.name, outcome: outcome.kind });
    // A label is a tool this turn offers (`offered()`, the one notion a call may run by),
    // whatever the outcome: never a name the model made up, nor one the frame did not offer.
    this.ctx.chatMetrics?.toolCall(
      this.offered().has(call.name) ? call.name : 'other',
      outcome.kind,
    );
    if (outcome.kind === 'refused') {
      this.ctx.chatMetrics?.refusal(started ? 'tool' : 'limit');
    }
  }

  private toolContext(call: ToolCall, started: boolean): ChatToolContext {
    const r = this.ctx.resume;
    const data = obj(r?.resume);
    const mine = r !== undefined && data?.chat === 'tool' && data.call === call.id;
    const resumed: ToolResume | undefined = mine
      ? { data: data.data ?? null, outcome: r.outcome, event: r.event }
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

  /** Runs every extension's `afterReply`; a failure is logged and never fails the turn. */
  private async afterReply(entry: ConversationEntry): Promise<void> {
    for (const ext of this.extensions) {
      try {
        await ext.afterReply?.(this.turn, this.cfg, this.ctx, { text: entry.text ?? '', entry });
      } catch (err) {
        this.ctx.log.warn('chat.after_reply_failed', {
          extension: ext.name,
          error: redact(errorMessage(err), this.hide),
        });
      }
    }
    await this.step('after_reply');
  }

  /** The final response: sent, the extensions told, the conversation let go, the result for `emit`. */
  private async done(last: ConversationEntry): Promise<JsonValue> {
    this.stopTyping();
    await this.ensureSent(last);
    await this.reportElsewhere(last);
    await this.afterReply(last);
    this.conversations.release(this.conv.id);
    this.ctx.chatMetrics?.turn(this.turn.kind);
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

  /**
   * The reply of an event turn whose event began in no chat, posted to the chats of
   * `report_to` too: news for the user, not part of one conversation. Best effort, since the
   * turn is done; the `ref` makes a repeat post nothing.
   */
  private async reportElsewhere(last: ConversationEntry): Promise<void> {
    const text = last.text ?? '';
    const root = this.ctx.chatControl?.chainRoot(this.ctx.event) ?? this.ctx.event;
    if (
      this.turn.kind !== 'event' ||
      text.trim() === '' ||
      (CONVERSATION_EVENT_TYPES as readonly string[]).includes(root.type)
    ) {
      return;
    }
    const args = {
      text,
      ref: last.ref ?? `chat:${this.runId}:report`,
      correlation_id: this.ctx.event.correlation_id,
    };
    await Promise.all(
      (this.cfg.report_to ?? [])
        .filter((name) => name !== this.cfg.connector)
        .map(async (name) => {
          try {
            await callConnector(this.connectors, name, 'send', args, {
              signal: this.ctx.signal,
              timeoutMs: SEND_TIMEOUT_MS,
            });
          } catch (err) {
            this.ctx.log.warn('chat.report_failed', {
              connector: name,
              error: redact(errorMessage(err), this.hide),
            });
          }
        }),
    );
    this.ctx.signal.throwIfAborted();
  }

  /** An extension ended the turn before the frame: no model call, no reply. */
  private endTurn(extension: string, reason: string): JsonValue {
    this.stopTyping();
    this.conversations.release(this.conv.id);
    this.ctx.chatMetrics?.turn(this.turn.kind);
    this.ctx.log.info('chat.turn_ended', { extension, reason });
    return {
      reply: null,
      ended_by: extension,
      reason,
      tool_calls: [],
      conversation: conversationView(this.conv),
      usage: NO_USAGE,
    };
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
          const c = obj(e.content);
          const res = obj(results.get(e.tool_call_id)?.content);
          return {
            id: c?.call_id ?? null,
            name: c?.name ?? null,
            error: res?.is_error === true,
            outcome: res?.outcome ?? null,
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
      content: { fixed: kind, final: true, error, ...(scope === undefined ? {} : { scope }) },
    });
    this.ctx.log.warn('chat.fixed_message', { reason: kind, error: redact(error, this.hide) });
    if (kind !== 'failure') {
      this.ctx.chatMetrics?.refusal(kind === 'budget' ? 'budget' : 'model');
    }
    this.stopTyping();
    if (signal === this.ctx.signal) {
      await this.step('fixed_recorded');
      return this.endFixed(entry, contentOf(entry));
    }
    await this.send(entry, signal);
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
    if (c.fixed === 'refusal') {
      await this.afterReply(entry);
    }
    this.conversations.release(this.conv.id);
    this.ctx.chatMetrics?.turn(this.turn.kind);
    if (c.fixed === 'refusal') {
      return this.result(entry.text ?? '');
    }
    throw c.fixed === 'budget'
      ? new BudgetExceededError(c.scope ?? 'task', c.error ?? 'budget exceeded')
      : new NonRetryableError(c.error ?? 'the turn failed');
  }

  /**
   * Every way out that is not a reply. A park, a stop and a failure the executor retries
   * keep the hold: the run is still active and resumes its turn. A cancel lets it go. A
   * failure that ends the run sends the failure message first (once) and lets it go.
   */
  private async failed(err: unknown): Promise<never> {
    if (this.parking || this.covered) {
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
        this.ctx.log.error('chat.fixed_failed', {
          error: redact(errorMessage(sendErr), this.hide),
        });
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
