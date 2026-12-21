import { isAbsolute } from 'node:path';

import { z } from 'zod';

import { validateJmespath } from '../config/validators.js';
import {
  PERMISSION_CANCELLED,
  TOOL_KINDS,
  type AgentSession,
  type AgentStop,
} from '../connectors/acp-types.js';
import { errorMessage } from '../errors.js';
import { isJmesTruthy } from '../expr/jmespath.js';
import { evaluateExpr } from '../expr/template.js';
import { Budget } from '../llm/config.js';
import { BudgetExceededError, UnpricedModelError } from '../llm/errors.js';
import type { LlmCallContext, LlmPort } from '../llm/types.js';
import { parseJsonText } from '../parse-text.js';
import type { JsonValue } from '../store/types.js';
import {
  decidePermission,
  policyInstructions,
  policyViolation,
  type AgentPolicy,
  type JudgedCall,
  type PermissionDecision,
} from './agent-policy.js';
import {
  DEFAULT_RESULT_PATH,
  readAgentResult,
  resultInstructions,
  type AgentResult,
} from './agent-result.js';
import { applySessionSettings } from './agent-session-config.js';
import { TranscriptWriter } from './agent-transcript.js';
import {
  createWorkspace,
  gitNoProgramsEnv,
  Workspace,
  type WorkspaceHandle,
} from './agent-workspace.js';
import { runShell, SandboxStartError, ShellError } from './shell.js';
import { NonRetryableError, withScope, type ActionContext } from './types.js';

const NAME = /^[a-z][a-z0-9_-]*$/;

/** One deterministic gate after a `done` result: argv run in the workspace, templated over `result`. */
const PostGate = z
  .strictObject({
    shell: z.array(z.string().min(1)).min(1),
    env: z.record(z.string(), z.string()).optional(),
    /** JMESPath over `{event, result, state, env, run}`; a falsy value skips the gate. */
    when: z.string().min(1).optional(),
  })
  .superRefine((g, ctx) => {
    if (g.when !== undefined) {
      const err = validateJmespath(g.when);
      if (err !== null) {
        ctx.addIssue({ code: 'custom', path: ['when'], message: `invalid JMESPath: ${err}` });
      }
    }
  });

/**
 * One `mcp_servers` entry, normalised to `{connector, ops}` (`ops: []` = every op the
 * manifest allows). Parsing the normalised form again yields it unchanged, as the executor
 * re-parses stored actions.
 */
const McpGrant = z.union([
  z
    .string()
    .regex(NAME, 'connector names are [a-z][a-z0-9_-]*')
    .transform((connector) => ({ connector, ops: [] as string[] })),
  z.strictObject({
    connector: z.string().regex(NAME, 'connector names are [a-z][a-z0-9_-]*'),
    ops: z.array(z.string().min(1)).default([]),
  }),
]);

/**
 * docs/internal/agent-action.md: one prompt turn on an ACP agent (`connector`, a `transport: acp`
 * manifest) in a fresh workspace, under a tool-kind allowlist, a shell-command allowlist,
 * a tool-call cap and a budget, ending in a RESULT.json that `emit` rules route on.
 */
export const AgentAction = z
  .strictObject({
    kind: z.literal('agent'),
    /** An acp connector; default `defaults.agent.connector`. */
    connector: z.string().regex(NAME, 'connector names are [a-z][a-z0-9_-]*').optional(),
    /**
     * The session's model, set through the agent's `model` config option (an alias the
     * agent resolves is fine); also prices the reported tokens when the agent reports no
     * cost. Unset: the agent program's own default.
     */
    model: z.string().min(1).optional(),
    /** The session's effort, set through the agent's `thought_level` config option (`low`, `high`, …). */
    effort: z.string().min(1).optional(),
    /** Tool calls allowed in one run before the session is cancelled; default `defaults.agent`. */
    max_tool_calls: z.number().int().positive().optional(),
    budget: Budget.optional(),
    workspace: Workspace,
    /** ACP tool kinds the agent may use; the permission policy refuses the rest. */
    tools: z.array(z.enum(TOOL_KINDS)).min(1),
    /** Commands a tool call may run, whatever kind the agent reports: each segment of a linear chain must be one of these or start with one followed by a space. */
    bash_allow: z.array(z.string().min(1)).default([]),
    /**
     * A call the agent ran without asking: `judge` checks its command against
     * `bash_allow` after the fact (Claude Code asks for everything else); `sandboxed` trusts
     * the agent's own OS sandbox for it and judges only kind and paths (Codex runs sandboxed
     * commands without asking and asks for every escape). Calls that ask are always judged.
     */
    unasked_execute: z.enum(['judge', 'sandboxed']).default('judge'),
    /**
     * Connector ops the agent may call as MCP tools, through the core's tool bridge (the
     * agent never gets the connector's secrets): a `stdio` connector's name for every op
     * its manifest allows, or `{connector, ops}` for some of them.
     */
    mcp_servers: z.array(McpGrant).default([]),
    /** Static text prepended to the prompt (ACP has no separate system channel); relative to agent.yaml. */
    system_file: z.string().min(1).optional(),
    /** Templated; the task itself. */
    prompt: z.string().min(1),
    result: z
      .strictObject({
        /** Relative to the workspace; cannot leave it. */
        path: z
          .string()
          .min(1)
          .refine(
            (p) => !isAbsolute(p) && !p.split(/[\\/]/).includes('..'),
            'result.path is relative to the workspace and cannot leave it',
          )
          .default(DEFAULT_RESULT_PATH),
        /** A JSON Schema file relative to agent.yaml, checked on top of the baseline `{status, summary}`. */
        schema: z.string().min(1).optional(),
      })
      .prefault({}),
    post: z.array(PostGate).default([]),
  })
  .superRefine((a, ctx) => {
    const seen = new Set<string>();
    for (const [i, g] of a.mcp_servers.entries()) {
      if (seen.has(g.connector)) {
        ctx.addIssue({
          code: 'custom',
          path: ['mcp_servers', i],
          message: `connector "${g.connector}" is listed twice`,
        });
      }
      seen.add(g.connector);
    }
    if (a.system_file?.includes('${') === true) {
      ctx.addIssue({
        code: 'custom',
        path: ['system_file'],
        message: 'system_file is a static path; put dynamic content in "prompt"',
      });
    }
  });

export type AgentActionConfig = z.infer<typeof AgentAction>;

/** How long after `session/cancel` the runner waits for the agent to stop before restarting it. */
const CANCEL_GRACE_MS = 15_000;
const STUCK = `the agent did not stop within ${String(CANCEL_GRACE_MS)}ms of cancel`;
/** Characters of the agent's last message kept for the log. */
const TEXT_KEEP = 2000;

type CancelReason = 'budget' | 'tool_calls' | 'policy' | 'abort';

interface TurnOutcome {
  /**
   * How the turn ended: with the agent's stop, with an error (the process died, the
   * connection broke), or not at all within `CANCEL_GRACE_MS` of a cancel.
   */
  end: { kind: 'stop'; stop: AgentStop } | { kind: 'error'; error: unknown } | { kind: 'stuck' };
  cancelReason: CancelReason | undefined;
  /** What the policy check found when `cancelReason` is `policy`. */
  violation: string | undefined;
  /** The cap the turn's reported cost broke when `cancelReason` is `budget`. */
  budget: BudgetExceededError | undefined;
  /** Cumulative session cost the agent reported, if any. */
  costUsd: number | undefined;
  /** The currency of a cost the agent reported in other than USD, if any. */
  currency: string | undefined;
  text: string;
}

/**
 * The policy applied to tool calls the agent runs *without* asking: `judged` holds the ids
 * that went through `session/request_permission` (the handler adds them), `calls` what each
 * id has reported so far, since agents often send the command or paths in a later update.
 */
interface PolicyWatch {
  policy: AgentPolicy;
  judged: Set<string>;
  calls: Map<string, JudgedCall>;
  /**
   * Counts a tool call toward `max_tool_calls` the first time its id shows up, whether in
   * a `tool_call`, a `tool_call_update` or a permission request: an agent that skips the
   * announcement must not escape the cap. `seen` is what the message itself reported, for
   * the log. Returns false once the turn is cancelling, or between turns, so the permission
   * handler answers `cancelled` instead of letting the call run. Set by the running turn.
   */
  count: (id: string, seen: Seen) => boolean;
  /** The ids already counted in this run. */
  counted: Set<string>;
}

/** What one message reported about a tool call. */
interface Seen {
  title: string | undefined;
  toolKind: string | undefined;
  command: string | undefined;
  locations: readonly string[] | undefined;
}

interface TurnLimits {
  maxToolCalls: number;
  /** The cap, if any, that the reported cost not yet in the ledger breaks (`LlmPort.overBudget`). */
  overBudget: (pendingUsd: number) => BudgetExceededError | undefined;
  /** Cumulative session cost already in the ledger from earlier turns. */
  chargedUsd: number;
  /** Tool calls already made in earlier turns of this run. */
  toolCallsBefore: number;
  watch: PolicyWatch;
  transcript: TranscriptWriter;
}

/** Statuses at which the tool has run or is running, so asking is no longer possible. */
const STARTED: readonly (string | undefined)[] = ['in_progress', 'completed', 'failed'];

/**
 * Drives one prompt turn: counts tool calls, watches the reported cost, checks tool calls
 * the agent ran without asking against the policy, cancels the session past a limit or on
 * the run's abort, and returns how the turn ended with what it saw. It does not throw, so
 * the caller can ledger the cost of a turn that failed.
 */
async function runTurn(
  session: AgentSession,
  text: string,
  limits: TurnLimits,
  ctx: ActionContext,
): Promise<TurnOutcome & { toolCalls: number }> {
  const { watch, transcript } = limits;
  transcript.begin(text);
  const gen = session.prompt(text);
  let toolCalls = limits.toolCallsBefore;
  let costUsd: number | undefined;
  let currency: string | undefined;
  let kept = '';
  let cancelReason: CancelReason | undefined;
  let violation: string | undefined;
  let budget: BudgetExceededError | undefined;
  let grace: Promise<'stuck'> | undefined;
  const cancel = (reason: CancelReason): void => {
    if (cancelReason !== undefined) {
      return;
    }
    cancelReason = reason;
    ctx.log.warn('agent.cancelling', { reason, tool_calls: toolCalls, cost_usd: costUsd ?? null });
    transcript.cancel(reason, reason === 'policy' ? violation : undefined);
    grace = new Promise((resolve) => {
      setTimeout(() => {
        resolve('stuck');
      }, CANCEL_GRACE_MS).unref();
    });
    session.cancel().catch((err: unknown) => {
      ctx.log.warn('agent.cancel_failed', {
        error: errorMessage(err),
      });
    });
  };
  const onAbort = (): void => {
    cancel('abort');
  };
  /**
   * A call that has started without a permission request is judged as if it had asked,
   * on every update (a later one may bring the command or the paths).
   */
  const unasked = (id: string, status: string | undefined): void => {
    if (watch.judged.has(id) || !STARTED.includes(status)) {
      return;
    }
    const call = watch.calls.get(id);
    const found =
      call === undefined ? undefined : policyViolation(watch.policy, call, { asked: false });
    if (found !== undefined) {
      violation = found;
      ctx.log.warn('agent.policy_violation', { id, reason: found });
      cancel('policy');
    }
  };
  watch.count = (id, seen): boolean => {
    if (!watch.counted.has(id)) {
      watch.counted.add(id);
      toolCalls++;
      ctx.log.info('agent.tool_call', {
        id,
        tool_kind: seen.toolKind ?? null,
        title: seen.title?.slice(0, 200) ?? null,
        command: seen.command?.slice(0, 200) ?? null,
        locations: seen.locations?.slice(0, 20).join(' ') ?? '',
        n: toolCalls,
      });
      if (toolCalls > limits.maxToolCalls) {
        cancel('tool_calls');
      }
    }
    return cancelReason === undefined;
  };
  ctx.signal.addEventListener('abort', onAbort, { once: true });
  if (ctx.signal.aborted) {
    onAbort();
  }
  const ended = (end: TurnOutcome['end']): TurnOutcome & { toolCalls: number } => ({
    end,
    cancelReason,
    violation,
    budget,
    costUsd,
    currency,
    text: kept,
    toolCalls,
  });
  try {
    for (;;) {
      const next = grace === undefined ? await gen.next() : await Promise.race([gen.next(), grace]);
      if (next === 'stuck') {
        return ended({ kind: 'stuck' });
      }
      if (next.done) {
        transcript.stop(next.value);
        return ended({ kind: 'stop', stop: next.value });
      }
      const u = next.value;
      transcript.update(u);
      switch (u.kind) {
        case 'text':
          if (kept.length < TEXT_KEEP) {
            kept += u.text.slice(0, TEXT_KEEP - kept.length);
          }
          break;
        case 'tool_call':
          watch.calls.set(u.id, {
            toolKind: u.toolKind,
            command: u.command,
            locations: u.locations,
          });
          watch.count(u.id, u);
          unasked(u.id, u.status);
          break;
        case 'tool_call_update': {
          ctx.log.debug('agent.tool_call_update', { id: u.id, status: u.status ?? null });
          const known = watch.calls.get(u.id);
          if (known !== undefined) {
            watch.calls.set(u.id, {
              toolKind: u.toolKind ?? known.toolKind,
              command: u.command ?? known.command,
              locations: u.locations ?? known.locations,
            });
          } else if (u.toolKind !== undefined) {
            // Never announced: judge it on what the update reports.
            watch.calls.set(u.id, {
              toolKind: u.toolKind,
              command: u.command,
              locations: u.locations ?? [],
            });
          }
          watch.count(u.id, { ...u, title: undefined });
          unasked(u.id, u.status);
          break;
        }
        case 'usage':
          if (u.currency !== undefined && u.costUsd === undefined && currency === undefined) {
            // No exchange rate in the core: the turn is priced by its tokens instead.
            currency = u.currency;
            ctx.log.warn('agent.cost_currency', { currency });
          }
          costUsd = u.costUsd ?? costUsd;
          ctx.log.debug('agent.usage', { used: u.used, size: u.size, cost_usd: u.costUsd ?? null });
          if (costUsd !== undefined && cancelReason === undefined) {
            budget = limits.overBudget(Math.max(0, costUsd - limits.chargedUsd));
            if (budget !== undefined) {
              cancel('budget');
            }
          }
          break;
        case 'thought':
        case 'other':
          break;
      }
    }
  } catch (error) {
    return ended({ kind: 'error', error });
  } finally {
    // Not `gen.return()`: a generator parked on `nextUpdate()` would only return once that
    // resolves. `session.close()` disposes the queue, which ends the generator.
    ctx.signal.removeEventListener('abort', onAbort);
    watch.count = betweenTurns;
    transcript.flush();
  }
}

/** No turn is running, so no tool call may start. */
const betweenTurns = (): boolean => false;

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('cancelled');
}

function parseSchema(text: string, file: string): Record<string, unknown> {
  let doc: unknown;
  try {
    doc = parseJsonText(text);
  } catch (err) {
    throw new NonRetryableError(`result.schema ${file}: ${errorMessage(err)}`);
  }
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new NonRetryableError(`result.schema ${file} must be a JSON Schema object`);
  }
  return doc as Record<string, unknown>;
}

/** How much of the previous attempt's error goes into a retry's prompt. */
const PREVIOUS_ERROR_MAX = 2000;

/**
 * On a retry (§10), what the previous attempt failed with: the agent starts in a fresh
 * workspace, so without this it would repeat the same mistake. `undefined` on attempt 1.
 */
export function previousFailure(run: ActionContext['run']): string | undefined {
  if (run.attempt <= 1 || run.error === null || run.error === '') {
    return undefined;
  }
  const error =
    run.error.length <= PREVIOUS_ERROR_MAX
      ? run.error
      : run.error.slice(0, PREVIOUS_ERROR_MAX) + '…';
  return [
    `This is attempt ${String(run.attempt)}. The previous attempt failed with this error:`,
    error,
    'Its changes were discarded: you are starting again from a fresh working directory.',
    'Avoid what caused that failure.',
  ].join('\n');
}

function nudge(path: string, schema: Record<string, unknown> | undefined): string {
  return (
    `You have not written ${path}. Write it now and do nothing else.\n` +
    resultInstructions(path, schema)
  );
}

async function runPostGates(
  gates: AgentActionConfig['post'],
  ws: WorkspaceHandle,
  result: AgentResult,
  ctx: ActionContext,
): Promise<void> {
  if (gates.length === 0) {
    return;
  }
  // A gate runs in the workspace as the daemon user: nothing the agent left there may
  // decide what runs. Git hooks and programs are off, and a swapped `.git` fails the run.
  ws.assertIntact();
  const scoped = withScope(ctx, { result });
  for (const [i, gate] of gates.entries()) {
    const label = `post[${String(i)}] (${gate.shell.join(' ').slice(0, 80)})`;
    if (gate.when !== undefined && !isJmesTruthy(evaluateExpr(gate.when, scoped.scope))) {
      ctx.log.info('agent.post_gate', { index: i, skipped: true });
      continue;
    }
    const startedAt = Date.now();
    try {
      await runShell(
        {
          kind: 'shell',
          cmd: gate.shell,
          cwd: ws.path,
          env: { ...gitNoProgramsEnv(), ...gate.env },
        },
        scoped,
      );
    } catch (err) {
      if (err instanceof ShellError) {
        // Retryable: `retry` repeats the run in a fresh workspace with this error (and the
        // gate's stderr tail) in the prompt, so the agent can fix what the gate caught.
        throw new Error(`${label} failed: ${err.message}`, { cause: err });
      }
      if (err instanceof SandboxStartError) {
        // Not retried: the gate never ran, and another agent turn would not change that.
        throw new NonRetryableError(`${label} failed: ${err.message}`, { cause: err });
      }
      throw err;
    }
    ctx.log.info('agent.post_gate', {
      index: i,
      skipped: false,
      duration_ms: Date.now() - startedAt,
    });
  }
}

export async function runAgent(action: unknown, ctx: ActionContext): Promise<JsonValue> {
  const cfg = AgentAction.parse(action);
  const agents = ctx.agents;
  if (agents === undefined) {
    throw new NonRetryableError(
      'no connector supervisor is configured: agent actions need an acp connector',
    );
  }
  const llm: LlmPort | undefined = ctx.llm;
  if (llm === undefined) {
    throw new NonRetryableError('no llm service is configured');
  }
  const connector = cfg.connector ?? agents.defaults.connector;
  if (connector === undefined) {
    throw new NonRetryableError('no connector: set action.connector or defaults.agent.connector');
  }
  if (!agents.agentNames().includes(connector)) {
    throw new NonRetryableError(`unknown acp connector "${connector}"`);
  }
  const maxToolCalls = cfg.max_tool_calls ?? agents.defaults.max_tool_calls;
  const own = cfg.budget?.max_usd ?? agents.defaults.budget?.max_usd;
  const caps = [own, ctx.task.budget?.max_usd].filter((x) => x !== undefined);
  const maxUsd = caps.length === 0 ? undefined : Math.min(...caps);
  const system = cfg.system_file === undefined ? undefined : llm.readSystemFile(cfg.system_file);
  const schema =
    cfg.result.schema === undefined
      ? undefined
      : parseSchema(llm.readSystemFile(cfg.result.schema), cfg.result.schema);
  const prompt = [
    system,
    ctx.renderText(cfg.prompt),
    previousFailure(ctx.run),
    policyInstructions({
      tools: cfg.tools,
      bashAllow: cfg.bash_allow,
      unaskedExecute: cfg.unasked_execute,
    }),
    resultInstructions(cfg.result.path, schema),
  ]
    .filter((s): s is string => s !== undefined)
    .join('\n\n');
  const cctx: LlmCallContext = {
    run: ctx.run,
    task: ctx.task.name,
    signal: ctx.signal,
    log: ctx.log,
  };

  llm.checkBudget({ maxUsd }, cctx);
  const ws = await createWorkspace(cfg.workspace, agents.workDir, ctx.run.id, ctx.childEnv);
  ctx.log.info('agent.workspace', { path: ws.path, kind: cfg.workspace.kind });
  let keep = false;
  try {
    const policy: AgentPolicy = {
      tools: cfg.tools,
      bashAllow: cfg.bash_allow,
      workspace: ws.path,
      unaskedExecute: cfg.unasked_execute,
    };
    const watch: PolicyWatch = {
      policy,
      judged: new Set(),
      calls: new Map(),
      count: betweenTurns,
      counted: new Set(),
    };
    const transcript = new TranscriptWriter({
      sink: ctx.transcripts,
      runId: ctx.run.id,
      secrets: ctx.secrets,
      log: ctx.log,
    });
    const session = await agents.open(connector, {
      cwd: ws.path,
      tools: cfg.mcp_servers,
      granted: cfg.tools,
      signal: ctx.signal,
      log: ctx.log,
      onPermission: (req) => {
        watch.judged.add(req.toolCall.id);
        // Past a limit or outside a turn, ACP answers `cancelled` (as after `session/cancel`).
        const d: PermissionDecision = watch.count(req.toolCall.id, req.toolCall)
          ? decidePermission(policy, req, watch.calls.get(req.toolCall.id))
          : { allow: false, optionId: PERMISSION_CANCELLED, reason: 'session cancelled' };
        transcript.permission(req, d);
        ctx.log.info('agent.permission', {
          id: req.toolCall.id,
          tool_kind: req.toolCall.toolKind,
          title: req.toolCall.title.slice(0, 200),
          allowed: d.allow,
          ...(d.allow ? {} : { reason: d.reason }),
        });
        return d.optionId;
      },
    });
    const model = cfg.model ?? agents.info(connector)?.name ?? connector;
    let toolCalls = 0;
    let chargedUsd = 0;
    const turn = async (text: string): Promise<AgentStop> => {
      const startedAt = Date.now();
      const out = await runTurn(
        session,
        text,
        {
          maxToolCalls,
          overBudget: (pendingUsd) => llm.overBudget({ maxUsd, pendingUsd }, cctx),
          chargedUsd,
          toolCallsBefore: toolCalls,
          watch,
          transcript,
        },
        ctx,
      );
      toolCalls = out.toolCalls;
      if (out.end.kind === 'stuck') {
        // The turn may still be running the model in the agent process; only stopping the
        // process ends it. Other sessions on the same agent fail with it and are retried.
        ctx.log.warn('agent.restarting', { reason: STUCK });
        await agents.restart(connector, STUCK).catch((err: unknown) => {
          ctx.log.warn('agent.restart_failed', {
            error: errorMessage(err),
          });
        });
      }
      const stop = out.end.kind === 'stop' ? out.end.stop : undefined;
      const reported =
        out.costUsd === undefined ? undefined : Math.max(0, out.costUsd - chargedUsd);
      if (out.costUsd !== undefined) {
        chargedUsd = out.costUsd;
      }
      // A turn that ended without a stop and before any cost has nothing to record: pricing
      // zero tokens would fail an unpriced model and hide why the turn ended. One that
      // reported its cost only in another currency spent an amount the core cannot convert:
      // its row keeps the turn in the ledger, and the run fails below without a retry.
      // A turn cancelled for budget already has its error; `record` must not replace it.
      const unbudgeted = stop === undefined && reported === undefined && out.currency !== undefined;
      const turn = {
        provider: connector,
        model,
        maxUsd: out.cancelReason === 'budget' ? undefined : maxUsd,
        usage: {
          input: stop?.usage?.input ?? 0,
          output: stop?.usage?.output ?? 0,
          cacheRead: stop?.usage?.cacheRead ?? 0,
          cacheWrite: stop?.usage?.cacheWrite ?? 0,
          reportedUsd: reported,
        },
      };
      let ledgered: ReturnType<typeof llm.record> | undefined;
      if (unbudgeted) {
        try {
          ledgered = llm.record(turn, cctx);
        } catch (err) {
          // The row is written; an unpriced model must not hide why the turn ended.
          if (!(err instanceof UnpricedModelError)) {
            throw err;
          }
          ctx.log.warn('agent.record_failed', { error: err.message });
        }
      } else if (stop !== undefined || reported !== undefined) {
        ledgered = llm.record(turn, cctx);
      }
      ctx.log.info('agent.turn_done', {
        stop_reason: stop?.stopReason ?? out.end.kind,
        tool_calls: toolCalls,
        usd: ledgered?.usd ?? 0,
        duration_ms: Date.now() - startedAt,
        text: out.text.slice(0, 500),
      });
      if (stop !== undefined && stop.usage === undefined && out.costUsd === undefined) {
        throw new NonRetryableError(
          `agent "${connector}" reported neither usage nor a cost in USD for the turn, so the run cannot be budgeted; it is in the ledger at $${(ledgered?.usd ?? 0).toFixed(4)}`,
        );
      }
      const cancelled =
        out.end.kind === 'stuck'
          ? `session cancelled; ${STUCK}, so it was restarted`
          : 'session cancelled';
      switch (out.cancelReason) {
        case 'abort':
          throw abortReason(ctx.signal);
        case 'budget':
          throw new BudgetExceededError(
            out.budget?.scope ?? 'task',
            `${out.budget?.message ?? 'over budget'}; ${cancelled}`,
          );
        case 'tool_calls':
          throw new NonRetryableError(
            `agent exceeded max_tool_calls (${String(maxToolCalls)}); ${cancelled}`,
          );
        case 'policy':
          throw new NonRetryableError(
            `agent ran a tool call outside the policy without asking (${out.violation ?? 'unknown'}); ${cancelled}`,
          );
        case undefined:
          break;
      }
      if (out.end.kind === 'error') {
        if (unbudgeted) {
          const why = errorMessage(out.end.error);
          throw new NonRetryableError(
            `agent "${connector}" reported its cost only in ${out.currency ?? ''} and the turn ended without a stop (${why}), so a retry could not be budgeted`,
            { cause: out.end.error },
          );
        }
        throw out.end.error;
      }
      if (stop === undefined) {
        throw new Error(STUCK); // unreachable: only a cancelled turn can be stuck
      }
      if (stop.stopReason === 'refusal') {
        throw new NonRetryableError('the agent refused the request');
      }
      if (stop.stopReason === 'cancelled') {
        throw new NonRetryableError('the agent cancelled the turn');
      }
      return stop;
    };
    try {
      await applySessionSettings(
        session,
        { model: cfg.model, effort: cfg.effort },
        connector,
        ctx.log,
      );
      await turn(prompt);
      let read = readAgentResult(ws.path, cfg.result.path, schema);
      if (!read.ok && read.missing) {
        ctx.log.warn('agent.result_missing', { path: cfg.result.path });
        // The first turn may have crossed a cap, unseen when it reported tokens but no cost.
        llm.checkBudget({ maxUsd }, cctx);
        await turn(nudge(cfg.result.path, schema));
        read = readAgentResult(ws.path, cfg.result.path, schema);
      }
      if (!read.ok) {
        // Retryable: `retry` repeats it in a fresh workspace with this error in the prompt.
        throw new Error(read.missing ? `the agent did not write ${cfg.result.path}` : read.error);
      }
      const result = read.result;
      transcript.result(result);
      ctx.log.info('agent.result', {
        status: result.status,
        summary: result.summary.slice(0, 500),
        tool_calls: toolCalls,
      });
      if (result.status === 'done') {
        await runPostGates(cfg.post, ws, result, ctx);
      }
      keep = true;
      return result;
    } finally {
      session.close();
    }
  } finally {
    if (!keep) {
      await ws.remove();
      ctx.log.info('agent.workspace_removed', { path: ws.path });
    }
  }
}
