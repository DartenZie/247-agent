import { setTimeout as sleep } from 'node:timers/promises';

import { z } from 'zod';

import { CONNECTOR_UP_MS } from '../connectors/up.js';
import { errorMessage } from '../errors.js';
import type { ToolCall, ToolDefinition } from '../llm/types.js';
import type { EventRecord, JsonValue } from '../store/types.js';
import type { ChatTurn } from './chat-extension.js';
import type { ActionContext, ConnectorClients, WaitSpec } from './types.js';

/**
 * The tools of a `chat` turn (docs/internal/chat-action.md, "Tools"). A tool is code over
 * the action context's ports; the model only chooses among the tools it is offered and
 * fills in their input. The runner validates the input, runs one call at a time, caps the
 * result, and hands an error the model can explain back to it instead of failing the run.
 */

/** Anthropic's rule for a tool name. */
const TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/;

/** What a result is cut to when the tool sets no cap of its own. */
export const DEFAULT_RESULT_CHARS = 8000;

/** What the wait a tool parked the run on came to, handed to the same call when the run resumes. */
export interface ToolResume {
  /** What the tool passed to `park`. */
  readonly data: JsonValue;
  readonly outcome: 'matched' | 'timeout';
  readonly event?: EventRecord | undefined;
}

export interface ChatToolContext {
  /** The run's action context: its ports, signal, log, secrets and state snapshot. */
  readonly action: ActionContext;
  readonly turn: ChatTurn;
  /** The model's id for this call. */
  readonly callId: string;
  /**
   * `chat:<run_id>:<tool_call_id>`. Every effect of the call carries it (an event's
   * `dedup_key`, a connector op's `ref`), so a call repeated after a retry or a restart
   * finds its first effect instead of making a second one.
   */
  readonly dedupKey: string;
  /** An earlier attempt already started this call: its effect may already have happened. */
  readonly repeat: boolean;
  /** Set when this call parked the run and the run resumed. */
  readonly resumed?: ToolResume | undefined;
  /**
   * Parks the run until an event matches `spec` or the wait times out, keeping the
   * conversation held; the turn then resumes and runs this call again with `resumed` set
   * to `{data, outcome, event}`. Return its promise: it never resolves.
   */
  park(spec: WaitSpec, data: JsonValue): Promise<never>;
}

/** A tool result: text as is, anything else as JSON. */
export type ToolOutput = string | JsonValue;

/**
 * A failure the model should hear about and explain (a refusal, a bad argument, something
 * not found): it goes back as a `refused` error result and the turn goes on. Any other error
 * a tool throws fails the attempt when the task's `retry` policy has another one and the
 * error is retryable; otherwise it goes back as an `error` result.
 */
export class ChatToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ChatToolError';
  }
}

export interface ChatTool {
  readonly name: string;
  /** What the model reads to decide when to call it. */
  readonly description: string;
  /** Validates the model's input; its JSON Schema is what the model is shown. */
  readonly input: z.ZodType<Record<string, unknown>>;
  /** Characters of the result kept; the rest is cut with a marker. */
  readonly maxResultChars: number;
  execute(input: Record<string, unknown>, ctx: ChatToolContext): Promise<ToolOutput>;
}

/** A tool with its input typed by its schema. Throws on a name the providers would refuse. */
export function defineChatTool<S extends z.ZodType<Record<string, unknown>>>(tool: {
  name: string;
  description: string;
  input: S;
  maxResultChars?: number | undefined;
  execute(input: z.output<S>, ctx: ChatToolContext): Promise<ToolOutput>;
}): ChatTool {
  if (!TOOL_NAME.test(tool.name)) {
    throw new Error(`chat tool name "${tool.name}" must match ${String(TOOL_NAME)}`);
  }
  return {
    name: tool.name,
    description: tool.description,
    input: tool.input,
    maxResultChars: tool.maxResultChars ?? DEFAULT_RESULT_CHARS,
    execute: (input, ctx) => tool.execute(input as z.output<S>, ctx),
  };
}

/** The definition the model is sent: name, description and the input's JSON Schema. */
export function toolDefinition(tool: ChatTool): ToolDefinition {
  const { $schema: _, ...schema } = z.toJSONSchema(tool.input, { io: 'input' }) as Record<
    string,
    unknown
  >;
  return { name: tool.name, description: tool.description, inputSchema: schema };
}

/** `text` cut to `max` characters, with a marker saying how much was left out. */
export function capText(text: string, max: number): string {
  if (text.length <= max) {
    return text;
  }
  return `${text.slice(0, max)}\n[cut: ${String(text.length - max)} more characters]`;
}

/**
 * How a call ended, stored with its result entry (`content.outcome`): `ok`; `refused` (a
 * `ChatToolError`, or not run past `max_tool_calls`); `invalid` input; `unknown` tool (or
 * one gone after a reload); `error` (anything else the tool threw, on its last chance).
 */
export const TOOL_OUTCOMES = ['ok', 'refused', 'invalid', 'unknown', 'error'] as const;
export type ToolOutcomeKind = (typeof TOOL_OUTCOMES)[number];

/** What one call came to, as the model gets it back. */
export interface ToolCallOutcome {
  content: string;
  isError: boolean;
  kind: ToolOutcomeKind;
}

/**
 * Runs one call: an unknown tool (`unknown`) or an input its schema refuses (`invalid`)
 * comes back as an error result without running anything; a `ChatToolError` as `refused`;
 * a result capped to the tool's size. Any other error propagates: the runner decides.
 */
export async function runToolCall(
  tools: ReadonlyMap<string, ChatTool>,
  call: ToolCall,
  ctx: ChatToolContext,
): Promise<ToolCallOutcome> {
  const tool = tools.get(call.name);
  if (tool === undefined) {
    return {
      content: `unknown tool "${call.name}": it is not available in this turn`,
      isError: true,
      kind: 'unknown',
    };
  }
  const parsed = tool.input.safeParse(call.input);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `${i.path.length === 0 ? '' : `${i.path.join('.')}: `}${i.message}`)
      .join('; ');
    return capped(tool, `invalid input: ${issues}`, 'invalid');
  }
  try {
    const out = await tool.execute(parsed.data, ctx);
    return capped(tool, typeof out === 'string' ? out : JSON.stringify(out), 'ok');
  } catch (err) {
    if (err instanceof ChatToolError) {
      return capped(tool, errorMessage(err), 'refused');
    }
    throw err;
  }
}

function capped(tool: ChatTool, content: string, kind: ToolOutcomeKind): ToolCallOutcome {
  return { content: capText(content, tool.maxResultChars), isError: kind !== 'ok', kind };
}

/**
 * A connector op that waits up to `CONNECTOR_UP_MS` while the connector is down, so a turn
 * does not fail while its chat restarts. The supervisor itself makes an op wait for a
 * connector that is starting, as at a daemon start. Once the supervisor is stopping
 * (`ConnectorDownError.stopping`), nothing brings the connector back, so the error is
 * thrown at once: the executor gives the run back instead of holding the drain open. Other
 * errors pass through.
 */
export async function callConnector(
  clients: ConnectorClients,
  connector: string,
  op: string,
  args: Record<string, JsonValue>,
  opts: { signal: AbortSignal; timeoutMs?: number | undefined },
): Promise<JsonValue> {
  const until = Date.now() + CONNECTOR_UP_MS;
  for (;;) {
    try {
      return await clients.call(connector, op, args, opts);
    } catch (err) {
      // By name: the supervisor's module imports the config schema, which imports this one.
      if (
        (err as Error).name !== 'ConnectorDownError' ||
        (err as { stopping?: unknown }).stopping === true ||
        Date.now() >= until
      ) {
        throw err;
      }
      await sleep(250, undefined, { signal: opts.signal });
    }
  }
}
