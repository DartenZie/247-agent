import { setTimeout as sleep } from 'node:timers/promises';

import { workspacePath } from '../actions/agent-workspace.js';
import { bindChatMetrics } from '../actions/chat-metrics.js';
import {
  isRetryable,
  NonRetryableError,
  OutcomeUnknownError,
  processLost,
  withScope,
  type ActionContext,
  type ActionRunners,
  type AgentClients,
  type ConnectorClients,
  type ResumeInfo,
  type WaitSpec,
} from '../actions/types.js';
import type { SandboxConfig, SandboxHost } from '../actions/sandbox.js';
import { eventView } from '../actions/wait.js';
import { resolveChatTask, type ChatGroupPort } from '../connectors/chat-group.js';
import type { EventBus } from '../bus/bus.js';
import { bindChatAnswer } from '../bus/chat-answer.js';
import type { ChatControlPort } from '../bus/chat-control.js';
import { eventChain } from '../bus/chat-loop.js';
import { isChatTask, runOrigins } from '../bus/origin.js';
import {
  compileTask,
  MANUAL_RUN,
  taskSource,
  type CompiledConfig,
  type CompiledTask,
} from '../bus/matcher.js';
import type { Clock } from '../clock.js';
import { parseDuration } from '../config/duration.js';
import { pinnedTask } from '../config/aliases.js';
import { Retry, type EmitRuleConfig, type RetryConfig, type TaskConfig } from '../config/schema.js';
import { errorMessage } from '../errors.js';
import { isJmesTruthy } from '../expr/jmespath.js';
import { newId } from '../ids.js';
import {
  evaluateExpr,
  renderTemplate,
  renderText,
  renderValue,
  type TemplateScope,
} from '../expr/template.js';
import type { LlmPort } from '../llm/types.js';
import type { Logger } from '../log.js';
import { Metrics } from '../metrics.js';
import { redact, redactions } from '../secrets/redact.js';
import { SecretError, staticSecrets, type SecretsBackend } from '../secrets/secrets.js';
import type { SkillsPort } from '../skills/skills.js';
import { bindNotes } from '../store/chat-notes.js';
import { bindConversations } from '../store/conversations.js';
import { bindModelInputs } from '../store/model-inputs.js';
import type { Store } from '../store/store.js';
import { bindInspect } from './inspect-port.js';
import { OutputTail } from './output-tail.js';
import {
  ACTIVE_STATUSES,
  type EventRecord,
  type JsonValue,
  type NewEvent,
  type RunRecord,
  type RunStatus,
} from '../store/types.js';

export interface ExecutorOptions {
  store: Store;
  bus: EventBus;
  clock: Clock;
  log: Logger;
  /** Read on every run start so a reload applies to runs not yet started. */
  config: () => CompiledConfig;
  runners: ActionRunners;
  /** Runs in flight across all tasks. */
  workers?: number;
  /** For tasks without `timeout`. */
  defaultTimeout?: string;
  /** For tasks without `retry`. */
  defaultRetry?: RetryConfig;
  /** How long `stop()` lets runs in flight finish before aborting them; defaults to none. */
  stopGrace?: string;
  /** For `shell` actions without `sandbox`. */
  defaultSandbox?: SandboxConfig;
  /** What every sandbox hides and shows on this host (fixed for the process). */
  sandboxHost?: SandboxHost;
  /** Resolves `${secrets.<name>}`; defaults to a backend with no secrets. */
  secrets?: SecretsBackend;
  /** Connector ops for `connector` actions and sequence steps. */
  connectors?: ConnectorClients;
  /** What `connector: chat` stands for. */
  chatGroup?: ChatGroupPort | undefined;
  /** The `env` template scope; defaults to none. */
  env?: Record<string, string>;
  /**
   * What an unsandboxed child (a `shell` step, a `post` gate) starts from; defaults to
   * `secrets.scrub(process.env)`. The daemon passes its own environment scrubbed.
   */
  childEnv?: Record<string, string>;
  /**
   * Every secret name the configuration references (tasks, manifests, providers), current
   * after a reload: a `chat` run redacts their values from what it records.
   */
  configuredSecrets?: () => readonly string[];
  /** Model calls for `llm` actions. */
  llm?: LlmPort;
  /**
   * Binds the acting port of a `chat` run (`ctx.chatControl`), with the redaction pairs of
   * every configured secret (`ctx.redactions`).
   */
  chatControl?: (
    run: RunRecord,
    task: TaskConfig,
    hide: readonly (readonly [string, string])[],
  ) => ChatControlPort;
  /** The skills port of `chat` actions. */
  skills?: SkillsPort;
  /** ACP sessions for `agent` actions; its `workDir` names `${run.workspace}`. */
  agents?: AgentClients;
  /** When a task's cron job fires next, for a chat's `list_tasks`; none without it. */
  nextFire?: (task: string) => Date | null;
  metrics?: Metrics | undefined;
  /**
   * How often a running executor looks in the store for `queued` runs it was never handed
   * (#104); defaults to 10 s.
   */
  adoptIntervalMs?: number;
}

/** What a reload may change on a running executor; applies to runs not yet started. */
export interface ExecutorSettings {
  workers?: number | undefined;
  defaultTimeout?: string | undefined;
  defaultRetry?: RetryConfig | undefined;
  defaultSandbox?: SandboxConfig | undefined;
  stopGrace?: string | undefined;
}

export interface RecoveryResult {
  /** Runs found `running` at startup and failed as interrupted (no attempts left). */
  interrupted: number;
  /** Runs found `queued` or `running` at startup and taken over. */
  resumed: number;
  /** Runs found `waiting` at startup whose wait is still armed. */
  waiting: number;
}

/** Why the executor aborted a run's signal; runners rethrow it so the executor can tell. */
export class RunTimeoutError extends Error {
  constructor(readonly timeout: string) {
    super(`timed out after ${timeout}`);
    this.name = 'RunTimeoutError';
  }
}

export class RunStoppedError extends Error {
  constructor() {
    super('daemon stopping');
    this.name = 'RunStoppedError';
  }
}

/** Why `cancel()` aborted a run's signal: the run ends `cancelled`. */
export class RunCancelledError extends Error {
  constructor() {
    super('run cancelled');
    this.name = 'RunCancelledError';
  }
}

/** `cancel()` of a run that has already finished. */
export class RunNotActiveError extends Error {
  constructor(readonly run: RunRecord) {
    super(`run "${run.id}" is already ${run.status}`);
    this.name = 'RunNotActiveError';
  }
}

/** The signal `ctx.suspend()` rejects with; runners let it propagate. */
export class RunSuspendedError extends Error {
  constructor() {
    super('run suspended');
    this.name = 'RunSuspendedError';
  }
}

type Outcome = { ok: true; result: JsonValue } | { ok: false; error: string; retryable: boolean };

/**
 * An attempt that failed during a stop because a process it depended on went away
 * (`processLost`): handled like one the stop aborted. `casualty` names the process.
 */
interface StopCasualty {
  casualty: string;
}

type Performed = Outcome | StopCasualty | 'stopped' | 'cancelled' | 'suspended';

function isCasualty(p: Performed): p is StopCasualty {
  return typeof p === 'object' && 'casualty' in p;
}

const INTERRUPTED = 'interrupted: the daemon restarted while the run was in progress';
/**
 * What `executor.children_killed` tells the operator: what was seen and what to check. Not
 * that `KillMode=mixed` is missing: a connector may also exit on its own during a stop.
 */
const KILL_MODE_HINT =
  'processes these runs depended on ended during the stop, as if the stop signal had reached them too; under systemd, check that the unit sets KillMode=mixed, so that a stop signals the daemon alone';
const CANCELLED = 'cancelled on request';
/** How long `cancel()` waits for an aborted attempt to settle before it answers. */
const CANCEL_SETTLE_MS = 5000;
/** How often, and how many oldest `queued` runs, the adoption sweep looks at (#104). */
const ADOPT_INTERVAL_MS = 10_000;
const ADOPT_BATCH = 1000;
const NO_SECRETS = staticSecrets({});

/**
 * The action context's `event` for a run (docs/internal/architecture.md, `manual`): a `manual.run`
 * event with `payload.event` presents that event's type and payload under the
 * `manual.run` event's own ids, so correlation and depth are unchanged.
 */
export function contextEvent(trigger: EventRecord): EventRecord {
  if (trigger.type !== MANUAL_RUN) {
    return trigger;
  }
  const p = trigger.payload;
  if (p === null || typeof p !== 'object' || Array.isArray(p)) {
    return trigger;
  }
  const inner = p.event;
  if (inner === null || inner === undefined || typeof inner !== 'object' || Array.isArray(inner)) {
    return trigger;
  }
  return {
    ...trigger,
    type: typeof inner.type === 'string' ? inner.type : trigger.type,
    payload: inner.payload ?? null,
  };
}

/** Milliseconds to wait before attempt `attempt + 1`. */
export function backoffDelay(policy: RetryConfig, attempt: number): number {
  const base = parseDuration(policy.base);
  if (policy.backoff === 'fixed') {
    return base;
  }
  return Math.min(base * 2 ** Math.max(0, attempt - 1), parseDuration(policy.max));
}

/**
 * Renders a task's `emit` rules (docs/internal/actions.md) into events to publish. Each item
 * of an `each` rule starts its own correlation from `newCorrelation()`; the other rules
 * inherit the trigger's. `origin` marks every event (a `chat` run's, `bus/origin.ts`);
 * without it they inherit the trigger's. Throws `NonRetryableError` when a rule cannot be
 * rendered.
 */
export function renderEmits(
  rules: readonly EmitRuleConfig[],
  scope: TemplateScope,
  source: string,
  parentId: string,
  newCorrelation: () => string,
  origin?: string,
): NewEvent[] {
  const out: NewEvent[] = [];
  rules.forEach((rule, i) => {
    try {
      if (rule.when !== undefined && !isJmesTruthy(evaluateExpr(rule.when, scope))) {
        return;
      }
      let items: unknown[] = [undefined];
      if (rule.each !== undefined) {
        const rendered = renderTemplate(rule.each, scope);
        if (rendered === null) {
          return; // nothing to fan out
        }
        if (!Array.isArray(rendered)) {
          throw new Error(`each did not render to an array (got ${typeof rendered})`);
        }
        items = rendered;
      }
      for (const item of items) {
        const s: TemplateScope = item === undefined ? scope : { ...scope, item };
        out.push({
          type: rule.type,
          source,
          parent_id: parentId,
          correlation_id: rule.each === undefined ? undefined : newCorrelation(),
          dedup_key: rule.dedup_key === undefined ? undefined : renderText(rule.dedup_key, s),
          payload: rule.payload === undefined ? null : (renderValue(rule.payload, s) as JsonValue),
          origin,
        });
      }
    } catch (err) {
      throw new NonRetryableError(`emit[${String(i)}] (${rule.type}): ${errorMessage(err)}`, {
        cause: err,
      });
    }
  });
  return out;
}

/** Renders `state_updates` into `(namespace, key, value)` triples. */
export function renderStateUpdates(
  updates: Readonly<Record<string, unknown>> | undefined,
  scope: TemplateScope,
): { namespace: string; key: string; value: JsonValue }[] {
  if (updates === undefined) {
    return [];
  }
  return Object.entries(updates).map(([path, template]) => {
    const dot = path.indexOf('.');
    try {
      return {
        namespace: path.slice(0, dot),
        key: path.slice(dot + 1),
        value: renderValue(template, scope) as JsonValue,
      };
    } catch (err) {
      throw new NonRetryableError(`state_updates.${path}: ${errorMessage(err)}`, { cause: err });
    }
  });
}

interface Slot {
  /**
   * Aborted by `stop()` (`RunStoppedError`) and `cancel()` (`RunCancelledError`); attempts
   * combine it with their own timeout signal.
   */
  readonly stop: AbortController;
  /** Resolved when the run leaves the pool. */
  readonly settled: Promise<void>;
  readonly settle: () => void;
}

function isActive(status: RunStatus): boolean {
  return (ACTIVE_STATUSES as readonly RunStatus[]).includes(status);
}

function cancelRequested(slot: Slot): boolean {
  return slot.stop.signal.reason instanceof RunCancelledError;
}

function newSlot(): Slot {
  let settle = (): void => undefined;
  const settled = new Promise<void>((resolve) => {
    settle = resolve;
  });
  return { stop: new AbortController(), settled, settle };
}

/**
 * Worker pool over queued runs (docs/internal/architecture.md). The dispatcher hands runs over via
 * `bus.onQueued`; on `start()` the executor also adopts whatever is `queued` in the store
 * and recovers whatever was left `running` or `waiting` by a previous process. Per-task
 * `concurrency` and the global `workers` cap are enforced here, never by the dispatcher.
 *
 * Per run: secrets named by the task's templates are resolved, the action runs with a
 * timeout per attempt, failures are retried per `retry` with backoff (which frees the
 * worker slot but keeps the task's `concurrency`), and on success
 * `state_updates` are applied and `emit` events published in one transaction with the
 * `task.<name>.succeeded` event (`source: task:<name>`, the trigger event as parent).
 * `task.<name>.failed` fires after the last attempt only. A `wait` parks the run in
 * `waiting` (freeing its worker slot); the dispatcher re-queues it when the awaited event
 * arrives or the wait expires, and the runner is started again with `ctx.resume`.
 * `cancel()` ends a queued, running or waiting run as `cancelled`.
 */
export class Executor {
  private readonly store: Store;
  private readonly bus: EventBus;
  private readonly clock: Clock;
  private readonly log: Logger;
  private readonly config: () => CompiledConfig;
  private readonly runners: ActionRunners;
  private readonly metrics: Metrics;
  private workers: number;
  private defaultTimeout: string;
  private defaultSandbox: SandboxConfig | undefined;
  private readonly sandboxHost: SandboxHost | undefined;
  private defaultRetry: RetryConfig;
  private stopGrace: string;
  private readonly configuredSecrets: () => readonly string[];
  private readonly secrets: SecretsBackend;
  private readonly connectors: ConnectorClients | undefined;
  private readonly chatGroup: ChatGroupPort | undefined;
  private readonly llm: LlmPort | undefined;
  private readonly chatControl: ExecutorOptions['chatControl'];
  private readonly skills: SkillsPort | undefined;
  private readonly agents: AgentClients | undefined;
  private readonly nextFire: ((task: string) => Date | null) | undefined;
  private readonly env: Record<string, string>;
  private readonly childEnv: Record<string, string>;

  private readonly pending: RunRecord[] = [];
  private readonly known = new Set<string>();
  private readonly inFlight = new Map<string, Slot>();
  /** Runs in flight that wait out a retry backoff and hold no worker (#37). */
  private readonly backingOff = new Set<string>();
  /** Runs whose backoff is over, in order, waiting for a worker for their next attempt. */
  private readonly retryReady: { id: string; resume: () => void }[] = [];
  private readonly perTask = new Map<string, number>();
  private readonly idleWaiters: (() => void)[] = [];
  private unsubscribe: (() => void) | undefined;
  private readonly adoptIntervalMs: number;
  private adoptTimer: NodeJS.Timeout | undefined;
  private stopping = false;
  /** Attempts given back as stop casualties since `start()`; reported once by `stop()`. */
  private casualties = 0;
  /** Open `hold()`s; while any is open, `pump` starts nothing. */
  private holds = 0;

  constructor(opts: ExecutorOptions) {
    this.store = opts.store;
    this.bus = opts.bus;
    this.clock = opts.clock;
    this.log = opts.log;
    this.config = opts.config;
    this.runners = opts.runners;
    this.workers = opts.workers ?? 4;
    this.defaultTimeout = opts.defaultTimeout ?? '15m';
    this.defaultSandbox = opts.defaultSandbox;
    this.sandboxHost = opts.sandboxHost;
    this.defaultRetry = opts.defaultRetry ?? Retry.parse({});
    this.stopGrace = opts.stopGrace ?? '0s';
    this.configuredSecrets = opts.configuredSecrets ?? (() => []);
    this.secrets = opts.secrets ?? NO_SECRETS;
    this.connectors = opts.connectors;
    this.chatGroup = opts.chatGroup;
    this.llm = opts.llm;
    this.chatControl = opts.chatControl;
    this.skills = opts.skills;
    this.agents = opts.agents;
    this.nextFire = opts.nextFire;
    this.env = opts.env ?? {};
    this.childEnv = opts.childEnv ?? this.secrets.scrub(process.env);
    this.metrics = opts.metrics ?? new Metrics();
    this.adoptIntervalMs = opts.adoptIntervalMs ?? ADOPT_INTERVAL_MS;
    parseDuration(this.defaultTimeout); // fail fast on a bad default
    parseDuration(this.stopGrace);
  }

  /** Reload seam: new defaults for runs that start from now on; a bigger pool is used at once. */
  configure(settings: ExecutorSettings): void {
    if (settings.defaultTimeout !== undefined) {
      parseDuration(settings.defaultTimeout);
      this.defaultTimeout = settings.defaultTimeout;
    }
    if (settings.workers !== undefined) {
      this.workers = settings.workers;
    }
    if (settings.defaultRetry !== undefined) {
      this.defaultRetry = settings.defaultRetry;
    }
    if ('defaultSandbox' in settings) {
      this.defaultSandbox = settings.defaultSandbox;
    }
    if (settings.stopGrace !== undefined) {
      parseDuration(settings.stopGrace);
      this.stopGrace = settings.stopGrace;
    }
    this.pump();
  }

  /** Subscribes to the dispatcher, recovers store state, starts running. Idempotent. */
  start(): RecoveryResult {
    this.stopping = false;
    this.casualties = 0;
    this.unsubscribe ??= this.bus.onQueued((runs) => {
      this.enqueue(runs);
    });
    let interrupted = 0;
    let resumed = 0;
    let waiting = 0;
    const config = this.config();
    for (const run of this.store.runs.listByStatus('running', 1_000_000)) {
      if (this.inFlight.has(run.id)) {
        continue; // ours: start() after stop() in the same process
      }
      const task = this.pinned(run, config.byName.get(run.task));
      const log = this.log.child(runFields(run));
      this.metrics.runsInterrupted.inc({ task: run.task });
      if (task !== undefined && run.attempt < this.retryFor(task).attempts) {
        log.warn('run.recovered', { attempt: run.attempt });
        this.store.attempts.closeOpen(run.id, {
          status: 'interrupted',
          finished_at: this.clock.now().toISOString(),
          error: INTERRUPTED,
        });
        resumed += this.enqueue([run]);
        continue;
      }
      if (this.finishOnStart(run, { ok: false, error: INTERRUPTED, retryable: false }, task, log)) {
        interrupted++;
      }
    }
    for (const run of this.store.runs.listByStatus('waiting', 1_000_000)) {
      const wait = this.store.waits.get(run.id);
      const log = this.log.child(runFields(run));
      if (wait === undefined) {
        const task = config.byName.get(run.task);
        const outcome = fatal('waiting run has no wait record');
        if (this.finishOnStart(run, outcome, task, log)) {
          interrupted++;
        }
      } else if (wait.outcome !== null) {
        this.store.runs.setStatus(run.id, 'queued');
        resumed += this.enqueue([{ ...run, status: 'queued' }]);
      } else {
        waiting++;
      }
    }
    resumed += this.enqueue(this.store.runs.listByStatus('queued', 1_000_000));
    if (this.adoptTimer === undefined) {
      this.adoptTimer = setInterval(() => {
        this.adopt();
      }, this.adoptIntervalMs);
      this.adoptTimer.unref();
    }
    this.log.info('executor.started', { workers: this.workers, interrupted, resumed, waiting });
    return { interrupted, resumed, waiting };
  }

  /**
   * `finish` for a run that recovery ends. A store failure leaves the run as it was for the
   * next start instead of failing `start()`. Returns whether the run finished.
   */
  private finishOnStart(
    run: RunRecord,
    outcome: Outcome,
    task: CompiledTask | undefined,
    log: Logger,
  ): boolean {
    try {
      this.finish(run, outcome, task, log);
      return true;
    } catch (err) {
      log.error('run.bookkeeping_failed', { error: errorMessage(err) });
      return false;
    }
  }

  /**
   * Safety net for a hand-off that never arrived (#104): takes over the `queued` runs in the
   * store that the executor does not hold, oldest first. A hand-off happens after the
   * dispatcher commits, so a run committed while the executor was not subscribed, or one a
   * store failure left `queued` before its first status change, would otherwise wait for the next start. A store failure
   * here is logged; the next sweep tries again.
   */
  private adopt(): void {
    if (this.stopping) {
      return;
    }
    let orphans: RunRecord[];
    try {
      orphans = this.store.runs
        .listByStatus('queued', ADOPT_BATCH)
        .filter((run) => !this.known.has(run.id));
    } catch (err) {
      this.log.error('executor.adopt_failed', { error: errorMessage(err) });
      return;
    }
    for (const run of orphans) {
      this.log.child(runFields(run)).warn('run.adopted');
      this.metrics.runsAdopted.inc({ task: run.task });
    }
    this.enqueue(orphans);
  }

  /** Takes runs from the dispatcher. Returns how many were new to the executor. */
  enqueue(runs: readonly RunRecord[]): number {
    let added = 0;
    for (const run of runs) {
      if (this.known.has(run.id)) {
        continue;
      }
      this.known.add(run.id);
      this.pending.push(run);
      added++;
    }
    this.pump();
    return added;
  }

  /**
   * The synchronous start of `stop()`, for the moment the stop signal arrives (#348): takes
   * no more runs (runs still `queued` are left for the next start), abandons the runs
   * waiting out a retry backoff, and from now on gives back an attempt whose process was
   * lost (`processLost`) instead of failing it. Idempotent; `start()` ends it.
   */
  beginStop(): void {
    this.stopping = true;
    clearInterval(this.adoptTimer);
    this.adoptTimer = undefined;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    for (const run of this.pending.splice(0)) {
      this.known.delete(run.id);
    }
    for (const id of this.backingOff) {
      this.inFlight.get(id)?.stop.abort(new RunStoppedError());
    }
  }

  /**
   * `beginStop()`, then gives the runs in flight the stop grace window to finish, aborts
   * the rest and waits for them to settle (#39). An aborted attempt is not spent: the run
   * stays `running` with its attempt given back, and the next `start()` runs that attempt
   * again. `grace: false` aborts at once (the crash path).
   */
  async stop(opts: { grace?: boolean } = {}): Promise<void> {
    this.beginStop();
    const grace = opts.grace === false ? 0 : parseDuration(this.stopGrace);
    if (grace > 0 && this.inFlight.size > 0) {
      this.log.info('executor.draining', { in_flight: this.inFlight.size, grace_ms: grace });
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        this.idle(),
        new Promise((resolve) => {
          timer = setTimeout(resolve, grace);
        }),
      ]);
      clearTimeout(timer);
    }
    for (const slot of this.inFlight.values()) {
      slot.stop.abort(new RunStoppedError());
    }
    await this.idle();
    if (this.casualties > 0) {
      // One line per stop, not per run: the cause is the unit, not the runs.
      this.log.warn('executor.children_killed', { runs: this.casualties, hint: KILL_MODE_HINT });
      this.casualties = 0;
    }
  }

  /** Resolves once nothing is pending or in flight. Mainly for tests. */
  idle(): Promise<void> {
    if (this.pending.length === 0 && this.inFlight.size === 0) {
      return Promise.resolve();
    }
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  /**
   * `oa runs cancel`: ends a queued, running or waiting run as `cancelled` and publishes
   * `task.<name>.cancelled`. A run in flight has its signal aborted and is awaited for up to
   * `settleMs`; the run returned is then still `running` when its action has not stopped yet,
   * and it ends `cancelled` once it does (or as it finished, if it finished first).
   * `undefined` for an unknown run; throws `RunNotActiveError` for a finished one.
   */
  async cancel(id: string, settleMs = CANCEL_SETTLE_MS): Promise<RunRecord | undefined> {
    const run = this.store.runs.getById(id);
    if (run === undefined) {
      return undefined;
    }
    if (!isActive(run.status)) {
      throw new RunNotActiveError(run);
    }
    const slot = this.inFlight.get(id);
    if (slot === undefined) {
      // Queued (in the pool or not), waiting, or left `running` by a stop: nothing executes it.
      // Forget it only once the cancel committed, so a store failure leaves it to run (#87).
      this.finishCancelled(run, this.log.child(runFields(run)));
      const i = this.pending.findIndex((r) => r.id === id);
      if (i >= 0) {
        this.pending.splice(i, 1);
      }
      this.known.delete(id);
      this.notifyIdle();
      return this.store.runs.getById(id);
    }
    slot.stop.abort(new RunCancelledError());
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      slot.settled,
      new Promise((resolve) => {
        timer = setTimeout(resolve, settleMs);
      }),
    ]);
    clearTimeout(timer);
    return this.store.runs.getById(id);
  }

  stats(): { pending: number; in_flight: number } {
    return { pending: this.pending.length, in_flight: this.busyWorkers() };
  }

  /**
   * The task a run runs under: the definition its first attempt started with, so a reload
   * changes only runs not yet started (#38). `undefined` when the task is no longer
   * configured.
   */
  private pinned(run: RunRecord, task: CompiledTask | undefined): CompiledTask | undefined {
    if (task === undefined) {
      return undefined;
    }
    const config = this.store.runs.config(run.id);
    // Pinned by an older build, it may use older field names (`config/aliases.ts`).
    return config === undefined ? task : compileTask(pinnedTask(config) as TaskConfig);
  }

  /** A `chat` task on the chat group as this run runs it: on one connector (`resolveChatTask`). */
  private onOneChat(run: RunRecord, task: CompiledTask): CompiledTask {
    const trigger = this.store.events.getById(run.event_id);
    if (trigger === undefined || !isChatTask(task.config)) {
      return task;
    }
    const root = eventChain(this.store, trigger).at(-1) ?? trigger;
    const config = resolveChatTask(
      task.config,
      this.config().chatGroup,
      trigger,
      root,
      (connector, chat_id) => this.store.conversations.find({ connector, chat_id }) !== undefined,
    );
    return config === task.config ? task : compileTask(config);
  }

  private retryFor(task: CompiledTask | undefined): RetryConfig {
    return task?.config.retry ?? this.defaultRetry;
  }

  /**
   * Starts no run, and hands no backed-off retry a worker, until the returned release is
   * called: a reload holds runs while it applies, so none starts under half the new config
   * (#77). Queued runs stay queued. Holds nest; releasing twice is harmless.
   */
  hold(): () => void {
    this.holds += 1;
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      this.holds -= 1;
      this.pump();
    };
  }

  private pump(): void {
    if (this.stopping || this.holds > 0) {
      return;
    }
    // A retry waits for a free worker like a new run, but goes first.
    for (let next = this.retryReady[0]; next !== undefined; next = this.retryReady[0]) {
      if (this.busyWorkers() >= this.workers) {
        return;
      }
      this.retryReady.shift();
      this.backingOff.delete(next.id);
      next.resume();
    }
    const config = this.config();
    for (let i = 0; i < this.pending.length && this.busyWorkers() < this.workers;) {
      const run = this.pending[i];
      if (run === undefined) {
        break;
      }
      const task = config.byName.get(run.task);
      const limit = task?.config.concurrency ?? 1;
      if ((this.perTask.get(run.task) ?? 0) >= limit) {
        i++;
        continue;
      }
      this.pending.splice(i, 1);
      void this.execute(run, task);
    }
  }

  private busyWorkers(): number {
    return this.inFlight.size - this.backingOff.size;
  }

  /** Resolves when `pump` hands the backed-off run `id` a worker; rejects on `signal`. */
  private workerFor(id: string, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason as Error);
        return;
      }
      const onAbort = (): void => {
        const i = this.retryReady.findIndex((r) => r.id === id);
        if (i >= 0) {
          this.retryReady.splice(i, 1);
        }
        reject(signal.reason as Error);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.retryReady.push({
        id,
        resume: () => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        },
      });
      this.pump();
    });
  }

  private async execute(run: RunRecord, current: CompiledTask | undefined): Promise<void> {
    const log = this.log.child(runFields(run));
    let task = this.pinned(run, current);
    const slot = newSlot();
    this.inFlight.set(run.id, slot);
    this.perTask.set(run.task, (this.perTask.get(run.task) ?? 0) + 1);
    let suspended = false;
    try {
      // A run re-queued by the dispatcher after its wait ended continues its attempt.
      const wait = this.store.waits.get(run.id);
      const resume = wait?.outcome === null || wait === undefined ? undefined : wait;
      // Only the first pass continues the parked attempt; a retry is a new attempt.
      let resuming = resume !== undefined && run.status === 'queued';
      let attempt = run.attempt + (resuming ? 0 : 1);
      const policy = this.retryFor(task);
      // What the previous attempt failed with (from the store after a recovery), handed to
      // the runner as `ctx.run.error` so an `agent` retry can tell the agent (§10).
      let lastError = attempt > 1 ? run.error : null;
      // Not pinned yet: this is the run's first start, so pin what it starts with.
      if (task !== undefined && task === current) {
        task = this.onOneChat(run, task);
        this.store.runs.setConfig(run.id, task.config);
      }
      for (;;) {
        const current: RunRecord = { ...run, attempt, status: 'running', error: lastError };
        const startedAt = this.clock.now().toISOString();
        this.store.runs.setStatus(run.id, 'running', { started_at: startedAt, attempt });
        this.store.attempts.start(run.id, attempt, startedAt, { resume: resuming });
        // A resumed attempt goes on from what it printed before its wait.
        const output = new OutputTail(
          resuming ? this.store.attempts.get(run.id, attempt) : undefined,
        );
        log.info(resuming ? 'run.resumed' : 'run.started', { attempt, event_id: run.event_id });
        if (!resuming) {
          this.metrics.runAttempts.inc({ task: run.task });
        }
        const resumeInfo: ResumeInfo | undefined =
          resume === undefined
            ? undefined
            : {
                resume: resume.resume,
                outcome: resume.outcome ?? 'timeout',
                event:
                  resume.event_id === null ? undefined : this.store.events.getById(resume.event_id),
              };
        const performed = await this.perform(
          current,
          task,
          slot,
          resumeInfo,
          log,
          output,
          policy.attempts,
        );
        this.store.attempts.setOutput(run.id, attempt, output.snapshot());
        if (performed === 'cancelled') {
          this.finishCancelled(current, log);
          return;
        }
        if (performed === 'stopped' || isCasualty(performed)) {
          // Give the attempt back: the next start runs it again instead of failing the run
          // as interrupted (#39), also when the stop's signal killed what it ran (#348).
          this.store.runs.setStatus(run.id, 'running', { attempt: attempt - 1 });
          this.endAttempt(run.id, attempt, 'interrupted', null);
          if (isCasualty(performed)) {
            this.casualties++;
          }
          log.warn(
            'run.abandoned',
            isCasualty(performed) ? { attempt, reason: performed.casualty } : { attempt },
          );
          return;
        }
        if (performed === 'suspended') {
          this.store.attempts.end(run.id, attempt, {
            status: 'waiting',
            finished_at: null,
            error: null,
          });
          if (cancelRequested(slot)) {
            // Parked after the cancel: end the wait it just armed.
            const parked = this.store.runs.getById(run.id);
            if (parked !== undefined && isActive(parked.status)) {
              this.finishCancelled(parked, log);
            }
            return;
          }
          suspended = true;
          return;
        }
        const outcome = performed;
        if (outcome.ok || !outcome.retryable || attempt >= policy.attempts) {
          this.finish(current, outcome, task, log);
          return;
        }
        if (this.stopping) {
          // Failed during a stop's grace window: the next start makes the next attempt.
          this.store.runs.setStatus(run.id, 'running', { error: outcome.error });
          this.endAttempt(run.id, attempt, 'failed', outcome.error);
          log.warn('run.abandoned', { attempt, error: outcome.error });
          return;
        }
        const delay = backoffDelay(policy, attempt);
        log.warn('run.retry', {
          attempt,
          attempts: policy.attempts,
          delay_ms: delay,
          error: outcome.error,
        });
        this.store.runs.setStatus(run.id, 'running', { error: outcome.error });
        this.endAttempt(run.id, attempt, 'failed', outcome.error);
        lastError = outcome.error;
        // The backoff holds the task's `concurrency` but not a worker.
        this.backingOff.add(run.id);
        this.pump();
        try {
          await sleep(delay, undefined, { signal: slot.stop.signal });
          await this.workerFor(run.id, slot.stop.signal);
        } catch {
          if (cancelRequested(slot)) {
            this.finishCancelled({ ...current, error: lastError }, log);
            return;
          }
          log.warn('run.abandoned', { attempt });
          return; // stopping: stays `running`, recovered on the next start
        }
        attempt++;
        resuming = false;
      }
    } catch (err) {
      // Bookkeeping failure (store, bus); the run itself already went through `perform`.
      log.error('run.bookkeeping_failed', { error: errorMessage(err) });
    } finally {
      this.inFlight.delete(run.id);
      this.backingOff.delete(run.id);
      this.known.delete(run.id);
      const n = (this.perTask.get(run.task) ?? 1) - 1;
      if (n <= 0) {
        this.perTask.delete(run.task);
      } else {
        this.perTask.set(run.task, n);
      }
      if (suspended && !this.stopping) {
        // The wait may have ended while we were still cleaning up; the dispatcher's hand-off
        // was then refused because the run was still known. Pick it up from the store.
        // While stopping, the run stays `queued` for the next start.
        const fresh = this.store.runs.getById(run.id);
        if (fresh?.status === 'queued') {
          this.enqueue([fresh]);
        }
      }
      this.pump();
      slot.settle();
      this.notifyIdle();
    }
  }

  private notifyIdle(): void {
    if (this.pending.length === 0 && this.inFlight.size === 0) {
      for (const resolve of this.idleWaiters.splice(0)) {
        resolve();
      }
    }
  }

  /**
   * Never throws: any failure is an outcome. `stopped` = aborted by `stop()`, `cancelled` =
   * aborted by `cancel()`, a `StopCasualty` = lost its process during a stop.
   */
  private async perform(
    run: RunRecord,
    task: CompiledTask | undefined,
    slot: Slot,
    resume: ResumeInfo | undefined,
    log: Logger,
    output: OutputTail,
    attempts: number,
  ): Promise<Performed> {
    if (task === undefined) {
      return fatal(`task "${run.task}" is no longer configured`);
    }
    const kind = task.config.action.kind;
    const runner = this.runners[kind];
    if (runner === undefined) {
      return fatal(`action kind "${kind}" has no runner`);
    }
    const trigger = this.store.events.getById(run.event_id);
    if (trigger === undefined) {
      return fatal(`trigger event "${run.event_id}" not found`);
    }
    let secrets: Record<string, string>;
    try {
      secrets = this.secrets.resolve(task.secretNames);
    } catch (err) {
      if (err instanceof SecretError) {
        return { ok: false, error: err.message, retryable: false };
      }
      return { ok: false, error: errorMessage(err), retryable: true };
    }
    output.addSecrets(secrets);
    // An error message can quote what the command printed (a shell step's stderr tail).
    const hide = redactions(secrets);
    // A chat turn has a timeout of its own by default (`defaults.chat.timeout`).
    const timeout =
      task.config.timeout ??
      (isChatTask(task.config) ? this.llm?.chatDefaults.timeout : undefined) ??
      this.defaultTimeout;
    const attemptController = new AbortController();
    const timer = setTimeout(() => {
      attemptController.abort(new RunTimeoutError(timeout));
    }, parseDuration(timeout));
    const signal = AbortSignal.any([slot.stop.signal, attemptController.signal]);
    const event = contextEvent(trigger);
    const scope: TemplateScope = {
      event: eventView(event),
      state: this.store.state.snapshot(),
      secrets,
      env: this.env,
      run: this.runView(run),
    };
    const chatTask = isChatTask(task.config);
    const chatHide = chatTask ? this.chatRedactions() : undefined;
    const base: ActionContext = {
      run,
      attempts,
      ...(chatHide !== undefined ? { redactions: chatHide } : {}),
      event,
      task: task.config,
      signal,
      log,
      state: scope.state as ActionContext['state'],
      secrets,
      scope,
      childEnv: this.childEnv,
      render: () => null,
      renderText: () => '',
      connectors: this.connectors,
      chatGroup: this.chatGroup,
      sandbox: this.defaultSandbox,
      sandboxHost: this.sandboxHost,
      llm: this.llm,
      skills: this.skills,
      agents: this.agents,
      transcripts: this.store.transcripts,
      conversations: bindConversations(this.store.conversations, run, {
        connectorNames: () => this.connectors?.names() ?? [],
        now: () => this.clock.now().toISOString(),
      }),
      ...(chatTask
        ? {
            modelInputs: bindModelInputs(this.store.modelInputs, run.id, {
              hide: () => [...(chatHide ?? []), ...hide].sort((a, b) => b[0].length - a[0].length),
              now: () => this.clock.now().toISOString(),
              onError: (err) => {
                log.warn('chat.input_not_recorded', { error: redact(errorMessage(err), hide) });
              },
            }),
            chatMetrics: bindChatMetrics(this.metrics, run.task),
            inspect: bindInspect(this.store, this.config, this.nextFire),
            notes: bindNotes(this.store.state, () => this.clock.now().toISOString()),
            ...this.chatPorts(run, task.config, chatHide ?? []),
          }
        : {}),
      output,
      suspend: (spec, data) => this.suspend(run, trigger, spec, data, log),
      resume,
      saveProgress: (progress) => {
        this.store.runs.setProgress(run.id, progress);
      },
      progress: this.store.runs.progress(run.id),
    };
    const ctx = withScope(base, {});
    try {
      slot.stop.signal.throwIfAborted(); // cancelled before the attempt started
      const result = await runner(task.config.action, ctx);
      return { ok: true, result };
    } catch (err) {
      if (err instanceof RunSuspendedError) {
        return 'suspended';
      }
      if (slot.stop.signal.aborted) {
        return cancelRequested(slot) ? 'cancelled' : 'stopped';
      }
      // Not the daemon's abort, but during a stop: the signal that stops the daemon may
      // have reached the child or connector too (#348).
      const lost = this.stopping ? processLost(err) : undefined;
      if (lost !== undefined) {
        return { casualty: lost };
      }
      if (attemptController.signal.aborted && !(err instanceof OutcomeUnknownError)) {
        return {
          ok: false,
          error: (attemptController.signal.reason as Error).message,
          retryable: true,
        };
      }
      return { ok: false, error: redact(errorMessage(err), hide), retryable: isRetryable(err) };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The redaction pairs of every configured secret that resolves. A name that does not
   * resolve is skipped; the error, which may describe the backend, is not kept.
   */
  private chatRedactions(): [string, string][] {
    const values: Record<string, string> = {};
    for (const name of this.configuredSecrets()) {
      try {
        Object.assign(values, this.secrets.resolve([name]));
      } catch {
        // not resolvable now: nothing to redact under that name
      }
    }
    return redactions(values);
  }

  /** The acting and answering ports of a `chat` run; none without the acting binder. */
  private chatPorts(
    run: RunRecord,
    task: TaskConfig,
    hide: readonly (readonly [string, string])[],
  ): Pick<ActionContext, 'chatControl' | 'chatAnswer'> {
    if (this.chatControl === undefined) {
      return {};
    }
    const chatControl = this.chatControl(run, task, hide);
    const chatAnswer = bindChatAnswer(
      { store: this.store, bus: this.bus, config: this.config, connectors: this.connectors },
      run,
      task,
      chatControl,
    );
    return { chatControl, chatAnswer };
  }

  /**
   * `ctx.suspend`: records the wait and parks the run. Events published since the run's
   * trigger are checked right away, so a reply that arrived while the asking step was still
   * running is not missed. The check skips the events that ended the run's earlier waits,
   * so one reply never ends two waits (#12). Always rejects with `RunSuspendedError`.
   */
  private suspend(
    run: RunRecord,
    trigger: EventRecord,
    spec: WaitSpec,
    resume: JsonValue,
    log: Logger,
  ): Promise<never> {
    const now = this.clock.now();
    const expiresAt =
      spec.timeoutMs === undefined ? null : new Date(now.getTime() + spec.timeoutMs).toISOString();
    this.store.transaction(() => {
      const previous = this.store.waits.get(run.id);
      const consumed = [...(previous?.consumed ?? [])];
      const endedBy = previous?.event_id ?? null;
      if (endedBy !== null && !consumed.includes(endedBy)) {
        consumed.push(endedBy);
      }
      this.store.waits.insert({
        run_id: run.id,
        task: run.task,
        type: spec.type,
        filter: spec.filter ?? null,
        expires_at: expiresAt,
        on_timeout: spec.on_timeout,
        resume,
        created_at: now.toISOString(),
        consumed,
      });
      this.store.runs.setStatus(run.id, 'waiting');
      const matched = this.bus.dispatcher.matchWaitAgainstBacklog(run.id, trigger.seq);
      log.info('run.waiting', {
        wait_type: spec.type,
        expires_at: expiresAt,
        matched_event_id: matched?.id ?? null,
      });
    });
    return Promise.reject(new RunSuspendedError());
  }

  /** Persists the terminal status, applies routing and publishes the lifecycle event. */
  private finish(
    run: RunRecord,
    outcome: Outcome,
    task: CompiledTask | undefined,
    log: Logger,
  ): void {
    const source = taskSource(run.task);
    const trigger = this.store.events.getById(run.event_id);
    const origins = runOrigins(task?.config, this.waitOrigin(run, trigger));
    let emitted: NewEvent[] = [];
    let updates: ReturnType<typeof renderStateUpdates> = [];
    let final = outcome;
    if (outcome.ok && task !== undefined) {
      try {
        const scope: TemplateScope = {
          event: trigger === undefined ? null : eventView(contextEvent(trigger)),
          result: outcome.result,
          state: this.store.state.snapshot(),
          env: this.env,
          run: this.runView(run),
        };
        emitted = renderEmits(
          task.config.emit ?? [],
          scope,
          source,
          run.event_id,
          () => newId('cor', this.clock.now()),
          origins.emit,
        );
        updates = renderStateUpdates(task.config.state_updates, scope);
      } catch (err) {
        final = { ok: false, error: errorMessage(err), retryable: false };
      }
    }
    const finishedAt = this.clock.now().toISOString();
    this.store.transaction(() => {
      this.store.waits.delete(run.id);
      this.store.runs.setProgress(run.id, null);
      this.store.runs.setConfig(run.id, null);
      if (final.ok) {
        this.store.runs.setStatus(run.id, 'succeeded', {
          finished_at: finishedAt,
          result: final.result,
          error: null, // an earlier attempt's failure is not the run's
        });
        this.store.attempts.closeOpen(run.id, {
          status: 'succeeded',
          finished_at: finishedAt,
          error: null,
        });
        for (const u of updates) {
          this.store.state.put(u.namespace, u.key, u.value, finishedAt);
        }
        this.publish({
          type: `task.${run.task}.succeeded`,
          source,
          parent_id: run.event_id,
          origin: origins.lifecycle,
          payload: { run_id: run.id, task: run.task, result: final.result },
        });
        for (const e of emitted) {
          this.publish(e);
        }
      } else {
        this.store.runs.setStatus(run.id, 'failed', {
          finished_at: finishedAt,
          error: final.error,
        });
        this.store.attempts.closeOpen(run.id, {
          status: 'failed',
          finished_at: finishedAt,
          error: final.error,
        });
        this.publish({
          type: `task.${run.task}.failed`,
          source,
          parent_id: run.event_id,
          origin: origins.lifecycle,
          payload: { run_id: run.id, task: run.task, error: final.error, attempt: run.attempt },
        });
      }
    });
    // Only once committed: a store failure above leaves the run unfinished (#87).
    this.countFinished(run, final.ok ? 'succeeded' : 'failed', finishedAt);
    if (final.ok) {
      log.info('run.succeeded', { emitted: emitted.length, state_updates: updates.length });
    } else {
      log.error('run.failed', { error: final.error, attempt: run.attempt });
    }
  }

  /**
   * Ends an active run as `cancelled`: drops its wait, progress and pinned config, and
   * publishes `task.<name>.cancelled` with the status it was cancelled from. No `emit` rule
   * and no `state_updates` apply.
   */
  private finishCancelled(run: RunRecord, log: Logger): void {
    const finishedAt = this.clock.now().toISOString();
    // Read before the pin is cleared below; a queued run has none yet.
    const stored = this.store.runs.config(run.id);
    const pinned = stored === undefined ? undefined : (pinnedTask(stored) as TaskConfig);
    const origins = runOrigins(
      pinned ?? this.config().byName.get(run.task)?.config,
      this.waitOrigin(run, this.store.events.getById(run.event_id)),
    );
    this.store.transaction(() => {
      this.store.waits.delete(run.id);
      this.store.runs.setProgress(run.id, null);
      this.store.runs.setConfig(run.id, null);
      this.store.runs.setStatus(run.id, 'cancelled', {
        finished_at: finishedAt,
        error: CANCELLED,
      });
      this.store.attempts.closeOpen(run.id, {
        status: 'cancelled',
        finished_at: finishedAt,
        error: CANCELLED,
      });
      this.publish({
        type: `task.${run.task}.cancelled`,
        source: taskSource(run.task),
        parent_id: run.event_id,
        origin: origins.lifecycle,
        payload: {
          run_id: run.id,
          task: run.task,
          previous_status: run.status,
          attempt: run.attempt,
        },
      });
    });
    this.countFinished(run, 'cancelled', finishedAt);
    log.warn('run.cancelled', { previous_status: run.status, attempt: run.attempt });
  }

  /** Ends one attempt that is not the run's last: a retry follows, or a stop gave it back. */
  private endAttempt(
    runId: string,
    attempt: number,
    status: 'failed' | 'interrupted',
    error: string | null,
  ): void {
    this.store.attempts.end(runId, attempt, {
      status,
      finished_at: this.clock.now().toISOString(),
      error,
    });
  }

  private countFinished(
    run: RunRecord,
    status: 'succeeded' | 'failed' | 'cancelled',
    finishedAt: string,
  ): void {
    this.metrics.runsFinished.inc({ task: run.task, status });
    if (status === 'succeeded') {
      this.metrics.recordSuccess(run.task, Date.parse(finishedAt) / 1000);
    }
    const queuedAt = Date.parse(run.created_at);
    if (!Number.isNaN(queuedAt)) {
      this.metrics.runDuration.observe(
        { task: run.task },
        Math.max(0, (Date.parse(finishedAt) - queuedAt) / 1000),
      );
    }
  }

  /**
   * The origin a chat-origin event that ended one of the run's waits gave it, when its
   * trigger has none (`runOrigins`); kept in `runs.wait_origin` across waits, retries and
   * restarts.
   */
  private waitOrigin(run: RunRecord, trigger: EventRecord | undefined): string | undefined {
    return trigger === undefined || trigger.origin === null
      ? this.store.runs.waitOrigin(run.id)
      : undefined;
  }

  /** The `run` template scope: ids, attempt, and where an `agent` run's workspace is. */
  private runView(run: RunRecord): Record<string, JsonValue> {
    return {
      id: run.id,
      task: run.task,
      attempt: run.attempt,
      event_id: run.event_id,
      correlation_id: run.correlation_id,
      workspace: this.agents === undefined ? null : workspacePath(this.agents.workDir, run.id),
    };
  }

  /**
   * Publishes inside the caller's finishing transaction. A store error propagates, so the
   * transaction rolls back and the run stays unfinished for the next start (#87).
   */
  private publish(event: NewEvent): void {
    const r = this.bus.publish(event);
    if (r.status === 'duplicate') {
      this.log.debug('run.emit_duplicate', { event_type: event.type, dedup_key: r.dedup_key });
    }
  }
}

function fatal(error: string): Outcome {
  return { ok: false, error, retryable: false };
}

function runFields(run: RunRecord): { run_id: string; task: string; correlation_id: string } {
  return { run_id: run.id, task: run.task, correlation_id: run.correlation_id };
}
