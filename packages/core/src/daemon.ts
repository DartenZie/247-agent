import { dirname } from 'node:path';

import type { ActionRunners, AgentClients, ConnectorClients } from './actions/types.js';
import { createMetricsServer, formatListen, type MetricsServer } from './api/metrics-server.js';
import { createApiServer, type ApiServer } from './api/server.js';
import { systemClock, type Clock } from './clock.js';
import {
  loadAgentFile,
  protectedPaths,
  type AgentConfig,
  type AgentLoadResult,
} from './config/agent.js';
import { loadConnectors, type ConfigIssue } from './config/load.js';
import { retentionPolicy } from './config/retention.js';
import type { ApplyResult } from './connectors/supervisor.js';
import type { AgentDefaultsConfig } from './actions/agent-config.js';
import { sandboxHost, type SandboxConfig } from './actions/sandbox.js';
import type { RetentionPolicy } from './config/retention.js';
import type { RetryConfig } from './config/schema.js';
import { createCore, logConfigIssues, type Core, type CoreLlmOptions } from './core.js';
import { errorMessage } from './errors.js';
import { PricingError, resolvePricing, type PricingTable } from './llm/pricing.js';
import type { ProviderFactories } from './llm/types.js';
import { createLogger, type Logger, type LogLevel } from './log.js';
import { Metrics } from './metrics.js';
import { createSecretsBackend } from './secrets/secrets.js';
import { skillProtectedPaths } from './skills/skills.js';

export interface DaemonOptions {
  /** Path of `agent.yaml`. */
  configFile: string;
  /** Overrides `log.level` from the file. */
  logLevel?: LogLevel;
  /** Defaults to a JSON-lines logger on stdout at the configured level. */
  log?: Logger;
  clock?: Clock;
  runners?: ActionRunners;
  /** Replaces the connector supervisor (tests). */
  connectors?: ConnectorClients;
  /** Replaces the supervisor's agent sessions (tests). */
  agents?: AgentClients;
  /** The daemon's environment; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Replaces the built-in provider adapters (tests). */
  llmFactories?: ProviderFactories;
}

/** One config file as a reload saw it. */
export interface ReloadFile {
  file: string;
  ok: boolean;
  issues?: ConfigIssue[] | undefined;
}

/**
 * What `reload()` did (docs/internal/architecture.md, docs/internal/packaging.md). `ok: false` means nothing changed: the
 * files with issues are listed and the previous config stays active.
 */
export interface ReloadReport {
  ok: boolean;
  /** agent.yaml, then the manifests, then the tasks files. */
  files: ReloadFile[];
  /** Keys of agent.yaml that changed but only take effect on a restart (`db`, `socket`, `secrets`). */
  restart_required: string[];
  /** Connectors added, removed or respawned with a new manifest. */
  connectors?: ApplyResult | undefined;
  /** Tasks in the active config after the reload. */
  tasks: number;
  /** Why a valid config could not be applied; the previous config stays fully active. */
  error?: string | undefined;
}

export interface Daemon {
  /** The active agent config; a successful reload replaces it. */
  readonly config: AgentConfig;
  /** The daemon's logger; a reload applies a changed `log.level` to it. */
  readonly log: Logger;
  readonly core: Core;
  readonly api: ApiServer;
  /** The TCP scrape endpoint of `metrics.listen`; listens on nothing when it is unset. */
  readonly metricsServer: MetricsServer;
  /**
   * SIGHUP or `POST /v1/reload`: re-reads agent.yaml, the connector manifests and the
   * tasks files and applies them together, or nothing when any of them is invalid. `db`,
   * `socket` and `secrets` need a restart and are reported as such.
   */
  reload(): Promise<ReloadReport>;
  /**
   * Marks the stop as begun before it returns (`Core.beginStop`), then closes the socket,
   * lets runs in flight finish within `shutdown.grace` (`grace: false` skips it), aborts the
   * rest, closes the store. A second call returns the first stop.
   */
  stop(opts?: { grace?: boolean }): Promise<void>;
}

export class AgentConfigError extends Error {
  constructor(readonly result: Extract<AgentLoadResult, { ok: false }>) {
    super(
      `invalid agent config ${result.file}:\n` +
        result.issues.map((i) => `  ${i.path === '' ? '' : i.path + ': '}${i.message}`).join('\n'),
    );
    this.name = 'AgentConfigError';
  }
}

export class ConnectorConfigError extends Error {
  constructor(readonly result: ReturnType<typeof loadConnectors>) {
    super(
      'invalid connector config:\n' +
        result.files
          .flatMap((f) =>
            (f.issues ?? []).map(
              (i) => `  ${f.file}: ${i.path === '' ? '' : i.path + ': '}${i.message}`,
            ),
          )
          .join('\n'),
    );
    this.name = 'ConnectorConfigError';
  }
}

/** agent.yaml keys the core cannot swap while running. */
const FIXED_KEYS = ['db', 'socket', 'secrets'] as const;

/** Reads agent.yaml and resolves its pricing; both failures come back as an issue list. */
function readAgentConfig(
  path: string,
):
  | { ok: true; config: AgentConfig; pricing: PricingTable }
  | Extract<AgentLoadResult, { ok: false }> {
  const loaded = loadAgentFile(path);
  if (!loaded.ok) {
    return loaded;
  }
  try {
    return { ok: true, config: loaded.config, pricing: resolvePricing(loaded.config.pricing) };
  } catch (err) {
    if (err instanceof PricingError) {
      return {
        ok: false,
        file: loaded.config.file,
        issues: [{ path: `pricing.${err.model}`, message: err.message }],
      };
    }
    throw err;
  }
}

/** Everything the core takes from agent.yaml that a reload may change. */
interface CoreSettings {
  tasksFiles: string[];
  /** `chat.connectors`; undefined for every chat connector. */
  chatConnectors: readonly string[] | undefined;
  workers: number;
  maxEventDepth: number;
  maxChainRuns: number;
  defaultTimeout: string;
  defaultRetry: RetryConfig;
  defaultSandbox: SandboxConfig;
  stopGrace: string;
  agents: { defaults: AgentDefaultsConfig; workDir: string };
  llm: CoreLlmOptions;
  retention: RetentionPolicy;
}

function coreSettings(
  config: AgentConfig,
  pricing: PricingTable,
  factories: ProviderFactories | undefined,
): CoreSettings {
  return {
    tasksFiles: config.tasks,
    chatConnectors: config.chat.connectors,
    workers: config.workers,
    maxEventDepth: config.limits.max_event_depth,
    maxChainRuns: config.limits.max_runs_per_chain,
    defaultTimeout: config.defaults.timeout,
    defaultRetry: config.defaults.retry,
    defaultSandbox: config.defaults.sandbox,
    stopGrace: config.shutdown.grace,
    agents: { defaults: config.defaults.agent, workDir: config.workDir },
    llm: {
      providers: config.providers,
      pricing,
      defaults: config.defaults.llm,
      decideDefaults: config.defaults.decide,
      chatDefaults: config.defaults.chat,
      budgets: config.budgets,
      batches: config.batches,
      configDir: dirname(config.file),
      ...(factories === undefined ? {} : { factories }),
    },
    retention: retentionPolicy(config.retention),
  };
}

/**
 * The whole process, minus signal handling (`main.ts`): agent config → core → socket API.
 * Throws `AgentConfigError` / `ConfigLoadError` on a bad config and whatever `listen`
 * throws when the socket is taken; nothing is left open in that case.
 */
export async function startDaemon(opts: DaemonOptions): Promise<Daemon> {
  const read = readAgentConfig(opts.configFile);
  if (!read.ok) {
    throw new AgentConfigError(read);
  }
  let config = read.config;
  const clock = opts.clock ?? systemClock;
  const log =
    opts.log ??
    createLogger({ level: opts.logLevel ?? config.log.level, clock: () => clock.now() });
  const startedAt = clock.now();
  const env = opts.env ?? process.env;
  const secrets = createSecretsBackend(config.secrets, dirname(config.file), env);
  // Templates and every unsandboxed child see this, never the daemon's own environment.
  const scrubbed = secrets.scrub(env);
  const manifests = loadConnectors(config.connectorPaths, config.connectors);
  if (!manifests.ok) {
    throw new ConnectorConfigError(manifests);
  }
  const metrics = new Metrics();
  const metricsServer = createMetricsServer({ log, metrics });

  // What no sandbox may see, and what every one needs: fixed like `db` and `secrets`.
  const host = sandboxHost({ protected: protectedPaths(config), env });

  const core = createCore({
    ...coreSettings(config, read.pricing, opts.llmFactories),
    dbPath: config.db,
    configFile: config.file,
    sandboxHost: host,
    skillsProtected: skillProtectedPaths(protectedPaths(config), config, env),
    clock,
    log,
    metrics,
    secrets,
    env: scrubbed,
    childEnv: scrubbed,
    socketPath: config.socket,
    connectors: opts.connectors ?? manifests.connectors ?? [],
    ...(opts.agents === undefined ? {} : { agents: opts.agents }),
    ...(opts.runners === undefined ? {} : { runners: opts.runners }),
  });

  // What the process actually runs with: a reload never swaps these, so they are
  // compared against (and kept in `config`) until a restart.
  const fixed = { db: config.db, socket: config.socket, secrets: config.secrets };

  const reload = async (): Promise<ReloadReport> => {
    const tasks = (): number => core.config().tasks.length;
    const next = readAgentConfig(opts.configFile);
    if (!next.ok) {
      const files = [{ file: next.file, ok: false, issues: next.issues }];
      logConfigIssues(log, 'daemon.reload_invalid', files);
      core.metrics.configReloads.inc({ result: 'invalid' });
      return {
        ok: false,
        files,
        restart_required: [],
        tasks: tasks(),
      };
    }
    const restartRequired = FIXED_KEYS.filter(
      (k) => JSON.stringify(next.config[k]) !== JSON.stringify(fixed[k]),
    );
    if (restartRequired.length > 0) {
      log.warn('daemon.reload_needs_restart', { keys: restartRequired.join(',') });
    }
    const files: ReloadFile[] = [{ file: next.config.file, ok: true }];
    const nextManifests = loadConnectors(next.config.connectorPaths, next.config.connectors);
    for (const f of nextManifests.files) {
      if (f.file !== next.config.file) {
        files.push({ file: f.file, ok: f.ok, issues: f.issues });
      } else if (!f.ok) {
        files[0] = { file: f.file, ok: false, issues: f.issues };
      }
    }
    if (!nextManifests.ok) {
      logConfigIssues(log, 'daemon.reload_invalid', files);
      core.metrics.configReloads.inc({ result: 'invalid' });
      return { ok: false, files, restart_required: restartRequired, tasks: tasks() };
    }
    const result = await core.reload({
      ...coreSettings(next.config, next.pricing, opts.llmFactories),
      // Ready-made clients (tests) are not manifests; leave them alone.
      ...(opts.connectors === undefined ? { connectors: nextManifests.connectors ?? [] } : {}),
    });
    for (const f of result.files) {
      files.push(f.ok ? { file: f.file, ok: true } : { file: f.file, ok: false, issues: f.issues });
    }
    if (result.ok) {
      config = { ...next.config, ...fixed };
      log.setLevel?.(opts.logLevel ?? config.log.level);
      // A taken address does not undo the reload: the endpoint stays where it was.
      const listen = config.metrics.listen;
      await metricsServer.configure(listen).catch((err: unknown) => {
        log.error('metrics.listen_failed', {
          listen: listen === undefined ? '' : formatListen(listen),
          error: errorMessage(err),
        });
      });
      log.info('daemon.reloaded', { tasks: tasks(), config_file: config.file });
    }
    return {
      ok: result.ok,
      files,
      restart_required: restartRequired,
      connectors: result.connectors,
      tasks: tasks(),
      ...(result.error === undefined ? {} : { error: result.error }),
    };
  };

  const api = createApiServer({
    core,
    clock,
    log,
    startedAt,
    configFile: config.file,
    socketPath: config.socket,
    reload,
  });

  try {
    await core.start();
    await api.listen();
    await metricsServer.configure(config.metrics.listen);
  } catch (err) {
    await metricsServer.close();
    await api.close();
    await core.stop();
    throw err;
  }
  log.info('daemon.started', { config_file: config.file, db: config.db, socket: config.socket });

  let stopping: Promise<void> | undefined;
  return {
    get config() {
      return config;
    },
    log,
    core,
    api,
    metricsServer,
    reload,
    stop: (stopOpts) => {
      stopping ??= (async () => {
        log.info('daemon.stopping');
        // Before anything is awaited: the signal that stops the daemon may reach its
        // children too, and their deaths must already find the stop begun (#348).
        core.beginStop();
        await metricsServer.close();
        await api.close();
        await core.stop(stopOpts);
        log.info('daemon.stopped');
      })();
      return stopping;
    },
  };
}
