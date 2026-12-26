import { isIPv4, isIPv6 } from 'node:net';
import { dirname, resolve } from 'node:path';

import { z } from 'zod';

import { AgentDefaults } from '../actions/agent-config.js';
import { ChatDefaults } from '../actions/chat-config.js';
import { netProxyDir } from '../actions/sandbox-net.js';
import { Sandbox, type ProtectedPath } from '../actions/sandbox.js';
import { socketPathProblem } from '../api/socket-path.js';
import { errorMessage } from '../errors.js';
import { SecretsConfig } from '../secrets/secrets.js';
import { parseManifest, type ConnectorConfig } from './connector.js';
import {
  Batches,
  Budgets,
  DecideDefaults,
  LlmDefaults,
  Pricing,
  Providers,
} from '../llm/config.js';
import { parseYamlText } from '../parse-text.js';
import { timerDuration } from './duration.js';
import { issuesFromZod, type ConfigIssue } from './load.js';
import { Retention } from './retention.js';
import { Retry } from './schema.js';
import { readConfigText } from './read-file.js';

export const LOG_LEVELS = ['debug', 'info', 'warn', 'error'] as const;

const pathList = z.union([z.string().min(1), z.array(z.string().min(1))]);

/** Where the metrics endpoint listens: a host (name, IPv4 or bare IPv6) and a TCP port. */
export interface ListenAddress {
  host: string;
  port: number;
}

/** A DNS name whose last label is not all digits, so `1.2.3.999` is not taken for one. */
const HOSTNAME =
  /^(?=.*[A-Za-z][A-Za-z0-9-]*$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;

const LISTEN_HINT = 'listen looks like 9464 (loopback), 127.0.0.1:9464, [::1]:9464 or 0.0.0.0:9464';

/** `9464`, `":9464"` and `"9464"` bind the loopback interface; `host:port` and `[v6]:port` name one. */
export function parseListen(value: string | number): ListenAddress | undefined {
  const text = String(value);
  const m = /^(?:(?:\[([0-9A-Fa-f:.]+)\]|([^:[\]\s]+))?:)?(\d{1,5})$/.exec(text);
  const port = Number(m?.[3]);
  if (m === null || port > 65535) {
    return undefined;
  }
  const [, v6, name] = m;
  if (v6 !== undefined && !isIPv6(v6)) {
    return undefined;
  }
  if (name !== undefined && !isIPv4(name) && !HOSTNAME.test(name)) {
    return undefined;
  }
  return { host: v6 ?? name ?? '127.0.0.1', port };
}

const Listen = z.union([z.string(), z.number()]).transform((v, ctx) => {
  const listen = parseListen(v);
  if (listen === undefined) {
    ctx.addIssue({
      code: 'custom',
      message: `invalid address ${JSON.stringify(v)}; ${LISTEN_HINT}`,
    });
    return z.NEVER;
  }
  return listen;
});

/**
 * `agent.yaml` (docs/internal/config.md). Relative paths are resolved against the file's own
 * directory.
 */
export const AgentFile = z.strictObject({
  db: z.string().min(1).default('/var/lib/247-agent/state.db'),
  socket: z.string().min(1).default('/run/247-agent/core.sock'),
  /** Tasks files and/or directories of `*.yaml` (`tasks.d`), merged; task names must be unique across them. */
  tasks: pathList.default('tasks.yaml'),
  /** Manifest files, directories of manifests (`connectors.d`), or inline manifests (validated by `parseManifest`). */
  connectors: z
    .union([z.string().min(1), z.array(z.union([z.string().min(1), z.looseObject({})]))])
    .default([]),
  /** Which chat connectors `connector: chat` in a task stands for; unset, all of them. */
  chat: z
    .strictObject({
      connectors: z
        .array(z.string().min(1))
        .min(1)
        .refine((l) => new Set(l).size === l.length, 'a connector is listed twice')
        .optional(),
    })
    .prefault({}),
  workers: z.number().int().positive().default(4),
  log: z.strictObject({ level: z.enum(LOG_LEVELS).default('info') }).prefault({}),
  /** A read-only HTTP endpoint serving `GET /metrics`; off without `listen` (#59). */
  metrics: z.strictObject({ listen: Listen.optional() }).prefault({}),
  limits: z
    .strictObject({
      max_event_depth: z.number().int().positive().default(32),
      max_runs_per_chain: z.number().int().positive().default(1000),
    })
    .prefault({}),
  /** How long a stop lets runs in flight finish before aborting them (#39). */
  shutdown: z
    .strictObject({
      grace: timerDuration({ hint: 'durations look like 30s, 15m, 24h', zero: true }).default(
        '30s',
      ),
    })
    .prefault({}),
  defaults: z
    .strictObject({
      timeout: timerDuration({ hint: 'durations look like 30s, 15m, 24h', zero: false }).default(
        '15m',
      ),
      retry: Retry.prefault({}),
      /** For `shell` actions without `sandbox`: `none` (default) or `bwrap`. */
      sandbox: Sandbox.prefault('none'),
      llm: LlmDefaults,
      decide: DecideDefaults,
      /** For `agent` actions; `work_dir` defaults to `work/` next to the database. */
      agent: AgentDefaults,
      /** For `chat` actions: model, budgets, debounce, window size, fixed messages. */
      chat: ChatDefaults,
    })
    .prefault({}),
  secrets: SecretsConfig.prefault({ backend: 'env' }),
  /** Model providers by name; an `llm` action picks one with `provider:` (docs/internal/model-actions.md). */
  providers: Providers,
  /** Per-model USD per Mtok, merged over the built-in table (`llm/pricing.ts`). */
  pricing: Pricing,
  budgets: Budgets,
  /** How often `batch: true` llm requests are polled for their result. */
  batches: Batches,
  /** How long runs, ledger rows, events and agent workspaces are kept (`config/retention.ts`). */
  retention: Retention,
});

export type AgentFileConfig = z.infer<typeof AgentFile>;

/** A parsed `agent.yaml` with every path made absolute and inline manifests parsed. */
export interface AgentConfig extends Omit<AgentFileConfig, 'tasks' | 'connectors'> {
  /** Absolute path of the file itself. */
  file: string;
  /** Absolute tasks files/directories. */
  tasks: string[];
  /** Absolute manifest files/directories. */
  connectorPaths: string[];
  /** Manifests written inline in agent.yaml. */
  connectors: ConnectorConfig[];
  /** Absolute `defaults.agent.work_dir`, or `work/` next to the database. */
  workDir: string;
}

/**
 * What no sandbox may see (docs/internal/security.md): the database, the socket, the directory of
 * the network allowlist proxies' sockets beside it, `agent.yaml` and, with the `file`
 * backend, the secrets file. The daemon hides them (`sandboxHost`) and `checkSandboxes`
 * refuses a bind or `work_dir` that would show one.
 */
export function protectedPaths(config: AgentConfig): ProtectedPath[] {
  return [
    { path: config.db, what: 'database' },
    { path: config.socket, what: 'socket' },
    { path: netProxyDir(config.socket), what: 'proxy socket directory', dir: true },
    { path: config.file, what: 'config file' },
    ...(config.secrets.backend === 'file'
      ? [{ path: resolve(dirname(config.file), config.secrets.path), what: 'secrets file' }]
      : []),
  ];
}

export type AgentLoadResult =
  | { ok: true; file: string; config: AgentConfig }
  | { ok: false; file: string; issues: ConfigIssue[] };

/** Parses and validates the YAML text of an agent file. Never throws. */
export function parseAgent(text: string, file: string): AgentLoadResult {
  let doc: unknown;
  try {
    doc = parseYamlText(text);
  } catch (err) {
    return { ok: false, file, issues: [{ path: '', message: errorMessage(err) }] };
  }
  const result = AgentFile.safeParse(doc ?? {});
  if (!result.success) {
    return { ok: false, file, issues: issuesFromZod(result.error) };
  }
  const absolute = resolve(file);
  const base = dirname(absolute);
  const c = result.data;
  const tasks = (typeof c.tasks === 'string' ? [c.tasks] : c.tasks).map((p) => resolve(base, p));
  const connectorPaths: string[] = [];
  const connectors: ConnectorConfig[] = [];
  const issues: ConfigIssue[] = [];
  const entries = typeof c.connectors === 'string' ? [c.connectors] : c.connectors;
  entries.forEach((entry, i) => {
    if (typeof entry === 'string') {
      connectorPaths.push(resolve(base, entry));
      return;
    }
    const parsed = parseManifest(entry, absolute);
    if (parsed.ok) {
      connectors.push(parsed.config);
    } else {
      issues.push(
        ...parsed.issues.map((x) => ({ ...x, path: `connectors[${String(i)}].${x.path}` })),
      );
    }
  });
  if (issues.length > 0) {
    return { ok: false, file, issues };
  }
  const db = resolve(base, c.db);
  const socket = resolve(base, c.socket);
  const socketProblem = socketPathProblem(socket);
  if (socketProblem !== undefined) {
    return { ok: false, file, issues: [{ path: 'socket', message: socketProblem }] };
  }
  return {
    ok: true,
    file,
    config: {
      ...c,
      file: absolute,
      db,
      socket,
      tasks,
      connectorPaths,
      connectors,
      workDir:
        c.defaults.agent.work_dir === undefined
          ? resolve(dirname(db), 'work')
          : resolve(base, c.defaults.agent.work_dir),
    },
  };
}

/** Reads and validates an agent file. Never throws; a missing file is an issue. */
export function loadAgentFile(path: string): AgentLoadResult {
  let text: string;
  try {
    text = readConfigText(path);
  } catch (err) {
    const message = errorMessage(err);
    return {
      ok: false,
      file: path,
      issues: [{ path: '', message: `cannot read file: ${message}` }],
    };
  }
  return parseAgent(text, path);
}
