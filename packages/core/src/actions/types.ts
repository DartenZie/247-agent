import type { ChatAnswerPort } from '../bus/chat-answer.js';
import type { ChatControlPort } from '../bus/chat-control.js';
import type { TaskConfig } from '../config/schema.js';
import type {
  AgentInfo,
  AgentSession,
  AgentSessionOptions,
  ToolKind,
} from '../connectors/acp-types.js';
import type { ChatGroupPort } from '../connectors/chat-group.js';
import type { ToolGrant } from '../connectors/mcp-bridge.js';
import type { InspectPort } from '../executor/inspect-port.js';
import { renderText, renderValue, type TemplateScope } from '../expr/template.js';
import type { LlmPort } from '../llm/types.js';
import type { Logger } from '../log.js';
import type { SkillsPort } from '../skills/skills.js';
import type { NotesPort } from '../store/chat-notes.js';
import type { ConversationsPort } from '../store/conversations.js';
import type { ModelInputsPort } from '../store/model-inputs.js';
import type { StateSnapshot } from '../store/state.js';
import type { TranscriptSink } from '../store/transcripts.js';
import type { EventRecord, JsonValue, RunRecord } from '../store/types.js';
import type { AgentDefaultsConfig } from './agent-config.js';
import type { ChatMetricsPort } from './chat-metrics.js';
import type { SandboxConfig, SandboxHost } from './sandbox.js';

/** An operation on a connector, as the `connector` action and sequences call it. */
export interface ConnectorClients {
  /** Names of the configured connectors. */
  names(): string[];
  call(
    connector: string,
    op: string,
    args: Record<string, JsonValue>,
    opts: { signal: AbortSignal; timeoutMs?: number | undefined },
  ): Promise<JsonValue>;
}

/** How the `agent` action opens a session: the ACP options plus the connector ops it may call as tools. */
export interface AgentOpenOptions extends AgentSessionOptions {
  /** `mcp_servers`: `stdio` connectors served to the session through the tool bridge (§6). */
  tools?: readonly ToolGrant[] | undefined;
  /**
   * The task's `tools`: the session is opened without the tools of each other kind that
   * the manifest's `session.without` names. Unset: every kind is granted.
   */
  granted?: readonly ToolKind[] | undefined;
}

/**
 * ACP agents (`transport: acp` connectors) as the `agent` action opens sessions on them
 * (docs/internal/agent-action.md). The supervisor implements it next to `ConnectorClients`.
 */
export interface AgentClients {
  /** `defaults.agent` from agent.yaml. */
  readonly defaults: AgentDefaultsConfig;
  /** Where run workspaces are created: `<workDir>/<run_id>`. */
  readonly workDir: string;
  /** Names of the configured acp connectors. */
  agentNames(): string[];
  /**
   * Throws `NonRetryableError` for an unknown or non-acp name (or a granted tool connector
   * that is unknown or serves no ops), `ConnectorDownError` when one of them is not up.
   */
  open(connector: string, opts: AgentOpenOptions): Promise<AgentSession>;
  /** What the agent said about itself at `initialize`; `undefined` until it is up. */
  info(connector: string): AgentInfo | undefined;
  /** Stops the agent process and starts it again: how a turn that ignores a cancel is ended. */
  restart(connector: string, reason: string): Promise<unknown>;
}

export type OutputStream = 'stdout' | 'stderr';

/**
 * Where a runner hands what its child processes printed (`ctx.output`). The executor keeps a
 * capped, secret-redacted tail per stream on the run's attempt (docs/internal/actions.md).
 */
export interface RunOutput {
  write(stream: OutputStream, text: string): void;
}

/** What a `wait` suspends the run for (docs/internal/actions.md). */
export interface WaitSpec {
  /** Event type pattern (`*` = one segment). */
  type: string;
  /** JMESPath over the incoming event, already rendered. */
  filter?: string | undefined;
  timeoutMs?: number | undefined;
  on_timeout: 'fail' | 'succeed';
}

/** Present on the context of a run that resumes after a wait. */
export interface ResumeInfo {
  /** What the suspending runner stored (a sequence's step index and earlier results). */
  readonly resume: JsonValue;
  readonly outcome: 'matched' | 'timeout';
  /** The matching event when `outcome` is `matched`. */
  readonly event?: EventRecord | undefined;
}

/**
 * What every action runner receives. `event` is the triggering event as the action should
 * see it: for a `manual.run` trigger with `payload.event`, that inner event (with the
 * `manual.run` event's ids and correlation), otherwise the trigger event itself.
 */
export interface ActionContext {
  readonly run: RunRecord;
  /**
   * `retry.attempts` of the run's policy: `run.attempt` equal to it is the last attempt, whose
   * failure ends the run. Absent (a context built outside the executor) counts as 1.
   */
  readonly attempts?: number | undefined;
  /**
   * For a `chat` run only: `[value, "[secret:<name>]"]` for every secret the configuration
   * names (tasks, connector manifests, providers) that resolves, longest first. What the
   * runner records or shows the model passes `redact()` with it. Never log it.
   */
  readonly redactions?: readonly (readonly [string, string])[] | undefined;
  readonly event: EventRecord;
  readonly task: TaskConfig;
  /** Aborted on task timeout or daemon shutdown; runners must stop what they started. */
  readonly signal: AbortSignal;
  /** Already carries `run_id`, `task` and `correlation_id`. */
  readonly log: Logger;
  /** The KV store as of the run's start. */
  readonly state: StateSnapshot;
  /** The secrets this task's templates name, resolved for this run. Never log them. */
  readonly secrets: Readonly<Record<string, string>>;
  /** `{event, state, secrets, env, run}`, plus `steps` inside a sequence. */
  readonly scope: TemplateScope;
  /** Renders every `${…}` in a value against `scope` (`renderValue`). */
  render(value: unknown): unknown;
  /** Renders one string to a string. */
  renderText(text: string): string;
  /** Connector ops; absent when the core runs without a connector supervisor. */
  readonly connectors?: ConnectorClients | undefined;
  /** What `connector: chat` stands for (docs/internal/chat-group.md). */
  readonly chatGroup?: ChatGroupPort | undefined;
  /**
   * What an unsandboxed child process (a `shell` step, a `post` gate, the workspace git)
   * starts from: the daemon's environment minus what the secrets backend reads through
   * (`SecretsBackend.scrub`). The executor builds it from the configured backend; a runner
   * never falls back to `process.env`, scrubbed or not, since a fallback would not know the
   * configured prefix.
   */
  readonly childEnv: Readonly<Record<string, string>>;
  /** `defaults.sandbox` from agent.yaml, for `shell` actions without their own. */
  readonly sandbox?: SandboxConfig | undefined;
  /** What every sandbox hides (config, db) and shows (the install); absent = nothing. */
  readonly sandboxHost?: SandboxHost | undefined;
  /** Model calls for `llm` actions; absent when the core runs without `providers`. */
  readonly llm?: LlmPort | undefined;
  /** ACP sessions for `agent` actions; absent when the core runs without a supervisor. */
  readonly agents?: AgentClients | undefined;
  /** Where `agent` actions persist their session transcript (the store's `transcripts`). */
  readonly transcripts?: TranscriptSink | undefined;
  /**
   * Conversations of the `chat` action, bound to this run: hold one, read its chat events,
   * append entries, search them (docs/internal/store.md).
   */
  readonly conversations?: ConversationsPort | undefined;
  /**
   * For a `chat` run only: how its turn starts tasks, publishes events and cancels runs,
   * within what its action allows (`bus/chat-control.ts`).
   */
  readonly chatControl?: ChatControlPort | undefined;
  /**
   * For a `chat` run only: the open questions of its chat, and answering one for the person
   * the turn answers (`bus/chat-answer.ts`).
   */
  readonly chatAnswer?: ChatAnswerPort | undefined;
  /**
   * Records what each model call of the run sends, kept with the run (`chat` runs; the
   * store's `model_inputs`, docs/internal/store.md). Redacts and never throws.
   */
  readonly modelInputs?: ModelInputsPort | undefined;
  /** The daemon's chat metrics, bound to the run's task (`chat` runs only). */
  readonly chatMetrics?: ChatMetricsPort | undefined;
  /**
   * The skills of a `chat` action: their index, instructions and files, every path checked
   * on the file opened (`skills/skills.ts`). Absent when the core runs without providers.
   */
  readonly skills?: SkillsPort | undefined;
  /**
   * For a `chat` run only: the configured tasks and the stored runs, read-only, for the
   * read tools (`executor/inspect-port.ts`). It hides nothing; the tools apply `inspect`.
   */
  readonly inspect?: InspectPort | undefined;
  /** For a `chat` run only: the conversations' remembered notes in the state KV. */
  readonly notes?: NotesPort | undefined;
  /** The attempt's output tail; a `shell` step writes its stdout and stderr here. */
  readonly output?: RunOutput | undefined;
  /**
   * Parks the run in `waiting` until an event matches `spec` or it times out; the executor
   * then starts the runner again with `resume` set. The returned promise never resolves:
   * it rejects with the executor's suspension signal, which the runner lets propagate.
   */
  suspend(spec: WaitSpec, resume: JsonValue): Promise<never>;
  /** Set when the run continues after a wait. */
  readonly resume?: ResumeInfo | undefined;
  /**
   * Records how far this attempt got, in the store, so the run's next attempt (a retry, or
   * a recovery after a restart) can skip finished work. A sequence saves after each step.
   */
  saveProgress(progress: JsonValue): void;
  /** What an earlier attempt of this run saved with `saveProgress`. */
  readonly progress?: JsonValue | undefined;
}

/**
 * One runner per action kind, in its own file. The runner narrows `action` with its own
 * zod schema, does the work and returns the JSON result the core stores and routes.
 * A thrown error (or rejection) fails the run with the error's message.
 */
export type ActionRunner = (action: unknown, ctx: ActionContext) => Promise<JsonValue>;

export type ActionKind = TaskConfig['action']['kind'];

export type ActionRunners = Partial<Record<ActionKind, ActionRunner>>;

/** A copy of `ctx` whose scope gains `extra` (a sequence adds `steps`); rendering follows. */
export function withScope(ctx: ActionContext, extra: TemplateScope): ActionContext {
  const scope: TemplateScope = { ...ctx.scope, ...extra };
  return {
    ...ctx,
    scope,
    render: (value) => renderValue(value, scope),
    renderText: (text) => renderText(text, scope),
  };
}

/** Marks an error the executor must not retry (a wait timeout, a config problem). */
export class NonRetryableError extends Error {
  readonly retryable = false as const;
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'NonRetryableError';
  }
}

/**
 * The action may have had its effect, or may still be having it, but no answer came: a
 * connector op past its timeout or whose connector exited mid-call. Never retried, even
 * when the attempt timed out, since a retry could repeat a side effect such as a sent mail.
 */
export class OutcomeUnknownError extends NonRetryableError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'OutcomeUnknownError';
  }
}

export function isRetryable(err: unknown): boolean {
  return !(err instanceof Error && 'retryable' in err && err.retryable === false);
}

/**
 * Carried by an error that says a process the action depended on went away under it: a
 * `shell` child killed by a signal, a connector or agent program that exited mid-call or
 * was not running. The value names which, for the log. Outside a stop such an error is an
 * ordinary failure; during one the stop's own signal may have reached that process (a
 * systemd unit with `KillMode=control-group`), so the executor gives the attempt back
 * (docs/internal/architecture.md).
 */
export interface ProcessLost {
  readonly processLost: string | undefined;
}

/**
 * The first `processLost` on `err` or along its `cause` chain (an agent `post` gate wraps its
 * `ShellError`). The walk stops at an error that is not retryable (`isRetryable`) and carries
 * no mark itself: a deliberate "never retry" (an agent whose retry could not be budgeted) wins
 * over the lost process under it, since giving the attempt back would retry it.
 */
export function processLost(err: unknown): string | undefined {
  let e: unknown = err;
  for (let depth = 0; depth < 10 && e instanceof Error; depth++) {
    const mark: unknown = (e as Partial<ProcessLost>).processLost;
    if (typeof mark === 'string') {
      return mark;
    }
    if (!isRetryable(e)) {
      return undefined;
    }
    e = e.cause;
  }
  return undefined;
}
