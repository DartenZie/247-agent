import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';

import {
  canonicalPath,
  isInsidePath,
  type ProtectedPath,
  type SandboxConfig,
} from '../actions/sandbox.js';
import { parseSchemaText } from '../actions/output-schema.js';
import { netProxySocket, netReachesAny } from '../actions/sandbox-net.js';
import type { AgentActionConfig } from '../actions/agent.js';
import {
  listsTask,
  RUN_OUTCOMES,
  takenOutcomes,
  triggerTypes,
  typePatternsOverlap,
} from '../actions/chat-allow.js';
import type { ChatActionConfig } from '../actions/chat.js';
import {
  chatContextSettings,
  contextConflicts,
  writtenContextSizes,
  type ChatDefaultsConfig,
} from '../actions/chat-config.js';
import type { ShellActionConfig } from '../actions/shell.js';
import { socketPathProblem } from '../api/socket-path.js';
import { errorMessage } from '../errors.js';
import { compileNamePattern, compileTypePattern, isTypePattern } from '../expr/glob.js';
import { compileFilter } from '../expr/jmespath.js';
import {
  DecideDefaults,
  type DecideDefaultsConfig,
  type LlmDefaultsConfig,
  type ProviderConfigParsed,
} from '../llm/config.js';
import type { PricingTable } from '../llm/pricing.js';
import { protectedFileProblemSync } from '../skills/read.js';
import { checkSkillDirs, skillDirWarnings } from '../skills/skills.js';
import { allowsClose, CHAT_GROUP, GROUP_OPS, isChatConnector } from '../connectors/chat-group.js';
import type { ConnectorConfig } from './connector.js';
import type { ConfigIssue } from './load.js';
import type { RetryConfig, TaskConfig } from './schema.js';
import { typePath } from './aliases.js';
import { taskActions } from './walk.js';

export interface LlmCheckContext {
  providers: Readonly<Record<string, ProviderConfigParsed>>;
  pricing: PricingTable;
  defaults: LlmDefaultsConfig;
  /** `defaults.decide`; the built-in defaults when omitted. */
  decideDefaults?: DecideDefaultsConfig | undefined;
  /** The agent.yaml directory, which `system_file` is relative to. */
  configDir: string;
  /**
   * What no skill directory may hold and no `system_file` or result schema may be
   * (`skillProtectedPaths`): a prompt is sent to a model provider. None when omitted.
   */
  protected?: readonly ProtectedPath[] | undefined;
}

/** True when `target` is `dir` itself or inside it. */
export const isInside = isInsidePath;

/**
 * What a tasks file cannot check on its own (it is validated without agent.yaml): every
 * `llm` and `decide` task names a configured provider and a model with a known price (unless
 * the provider reports cost itself); an `llm` task's `system_file` exists under the config
 * directory; a `decide` task's provider is of type `openrouter`, the only one that serves the
 * Decisions API; an `llm` task with `batch: true` has an `anthropic` provider, the only type
 * with a batch API here; an `agent` task's `model` (when set) and `system_file` likewise; an
 * `output_schema` file of either kind exists there and holds a schema the runner takes. Run at daemon start, on reload and by `oa validate agent.yaml`, so no unpriced
 * call can be configured.
 */
export function checkLlmTasks(tasks: readonly TaskConfig[], ctx: LlmCheckContext): ConfigIssue[] {
  const issues: ConfigIssue[] = [];
  const decideDefaults = ctx.decideDefaults ?? DecideDefaults.parse({});
  const fileUnder = (field: string, relative: string, path: string): void => {
    const issue = fileUnderIssue(ctx, field, relative, path);
    if (issue !== undefined) {
      issues.push(issue);
    }
  };
  /** An `output_schema` file: as a `system_file`, and holding a schema the runner takes. */
  const schemaFile = (relative: string, path: string, opts: { object: boolean }): void => {
    const issue = fileUnderIssue(ctx, 'output_schema', relative, path);
    if (issue !== undefined) {
      issues.push(issue);
      return;
    }
    let text: string;
    try {
      text = readFileSync(resolve(ctx.configDir, relative), 'utf8');
    } catch (err) {
      issues.push({ path, message: `cannot read output_schema ${relative}: ${errorMessage(err)}` });
      return;
    }
    const r = parseSchemaText(text, relative, opts);
    if (!r.ok) {
      issues.push({ path, message: r.error });
    }
  };
  tasks.forEach((task, i) => {
    taskActions(task, `tasks[${String(i)}].action`).forEach(({ action: a, at: base }) => {
      const at = (field: string): string => `${base}.${field}`;
      if (a.kind === 'agent') {
        // The agent makes its own model calls; `model` only prices what it reports, so it
        // must be priced when set. The connector is checked against the manifests by the core.
        if (a.model !== undefined && !ctx.pricing.has(a.model)) {
          issues.push({
            path: at('model'),
            message: `no price for model "${a.model}": add a pricing entry in agent.yaml (or omit model when the agent reports cost)`,
          });
        }
        if (a.system_file !== undefined) {
          fileUnder('system_file', a.system_file, at('system_file'));
        }
        if (typeof a.output_schema === 'string') {
          schemaFile(a.output_schema, at('output_schema'), { object: false });
        }
        return;
      }
      if (a.kind !== 'llm' && a.kind !== 'decide') {
        return;
      }
      const section = a.kind === 'llm' ? 'defaults.llm' : 'defaults.decide';
      const providerName =
        a.provider ?? (a.kind === 'llm' ? ctx.defaults.provider : decideDefaults.provider);
      const model = a.model ?? (a.kind === 'llm' ? ctx.defaults.model : decideDefaults.model);
      if (providerName === undefined) {
        issues.push({
          path: at('provider'),
          message: `no provider: set action.provider or ${section}.provider in agent.yaml`,
        });
      }
      if (model === undefined) {
        issues.push({
          path: at('model'),
          message: `no model: set action.model or ${section}.model in agent.yaml`,
        });
      }
      const provider = providerName === undefined ? undefined : ctx.providers[providerName];
      if (providerName !== undefined && provider === undefined) {
        issues.push({
          path: at('provider'),
          message: `unknown provider "${providerName}" (not in providers: of agent.yaml)`,
        });
      }
      if (a.kind === 'decide' && provider !== undefined && provider.type !== 'openrouter') {
        issues.push({
          path: at('provider'),
          message: `decide needs an openrouter provider (the Decisions API); "${String(providerName)}" is type ${provider.type}`,
        });
      }
      if (
        a.kind === 'llm' &&
        a.batch === true &&
        provider !== undefined &&
        provider.type !== 'anthropic'
      ) {
        issues.push({
          path: at('batch'),
          message: `batch: true needs an anthropic provider (Message Batches); "${String(providerName)}" is type ${provider.type}`,
        });
      }
      if (
        provider !== undefined &&
        providerName !== undefined &&
        model !== undefined &&
        provider.type !== 'openrouter' &&
        !ctx.pricing.has(model)
      ) {
        issues.push({
          path: at('model'),
          message: `no price for model "${model}" on provider "${providerName}" (type ${provider.type}): add a pricing entry in agent.yaml`,
        });
      }
      if (a.kind === 'llm' && a.system_file !== undefined) {
        fileUnder('system_file', a.system_file, at('system_file'));
      }
      if (a.kind === 'llm' && typeof a.output_schema === 'string') {
        schemaFile(a.output_schema, at('output_schema'), { object: true });
      }
    });
  });
  return issues;
}

/**
 * An issue unless `relative` names a file under the config directory that is none of the
 * protected paths: its content goes to a model provider.
 */
function fileUnderIssue(
  ctx: Pick<LlmCheckContext, 'configDir' | 'protected'>,
  field: string,
  relative: string,
  path: string,
): ConfigIssue | undefined {
  const abs = resolve(ctx.configDir, relative);
  if (!isInside(ctx.configDir, abs)) {
    return { path, message: `${field} must stay under the config directory ${ctx.configDir}` };
  }
  if (!existsSync(abs) || !statSync(abs).isFile()) {
    return { path, message: `${field} not found: ${abs}` };
  }
  const problem = protectedFileProblemSync(abs, ctx.protected ?? []);
  if (problem !== undefined) {
    return {
      path,
      message: `${field} "${relative}" ${problem}, which is never sent to a model: name a prompt file of its own`,
    };
  }
  return undefined;
}

/** What `checkChatTasks` judges a `chat` task against. */
export interface ChatCheckContext extends LlmCheckContext {
  /** `defaults.chat`. */
  chatDefaults: ChatDefaultsConfig;
  /** `defaults.retry`: the policy of a task without `retry`. */
  defaultRetry: RetryConfig;
  /** The manifests; undefined when they are not at hand (one failed to load), so not checked. */
  manifests?: readonly ConnectorConfig[] | undefined;
  /** What `connector: chat` stands for (`chatGroupMembers`). */
  chatGroup?: readonly string[] | undefined;
}

/** The manifests a connector name means: the group's for `chat`, else the one of that name. */
function named(
  name: string,
  manifests: readonly ConnectorConfig[],
  group: readonly string[] | undefined,
): ConnectorConfig[] {
  const names = name === CHAT_GROUP && group !== undefined ? group : [name];
  return names.flatMap((n) => manifests.find((m) => m.name === n) ?? []);
}

function unknownConnector(name: string): string {
  return name === CHAT_GROUP
    ? `unknown connector "${name}": no connector has that name, and none is a chat (chat.message in emits, op send)`
    : `unknown connector "${name}"`;
}

/**
 * A `chat` action's window and compaction, its own fields merged over `defaults.chat`: sizes
 * that contradict each other, and a summary model without a price.
 */
function contextIssues(
  own: Parameters<typeof chatContextSettings>[0],
  ctx: ChatCheckContext,
  providerType: string | undefined,
  at: (field: string) => string,
): ConfigIssue[] {
  const c = chatContextSettings(own, ctx.chatDefaults.context);
  const issues: ConfigIssue[] = contextConflicts(
    writtenContextSizes(own, ctx.chatDefaults.context),
  ).map((i) => ({
    path: at(`context.${i.path}`),
    message: `${i.message} (with defaults.chat.context for what the action leaves out)`,
  }));
  if (providerType !== undefined && !ctx.pricing.has(c.summary_model)) {
    issues.push({
      path: at('context.summary_model'),
      message: `no price for summary model "${c.summary_model}" (type ${providerType}): add a pricing entry in agent.yaml`,
    });
  }
  return issues;
}

/** The tool-use providers: only the Anthropic adapter has `converse`. */
const TOOL_USE_TYPES: readonly string[] = ['anthropic'];

/**
 * A `chat` task (docs/internal/chat-action.md) that the tasks file alone cannot judge: its
 * provider exists and is of a type with tool use, its model has a price, its `system_file`
 * exists under the config directory, its `skills` are skill directories that hold none of
 * the protected paths and have distinct names (`checkSkillDirs`), its retry policy (its own
 * or `defaults.retry`) has at least 2 attempts, and its connector is a process `stdio`
 * connector that allows `send`.
 * Run at daemon start, on reload and by `oa validate agent.yaml`.
 */
export function checkChatTasks(tasks: readonly TaskConfig[], ctx: ChatCheckContext): ConfigIssue[] {
  const issues: ConfigIssue[] = [];
  tasks.forEach((task, i) => {
    const a = task.action;
    if (a.kind !== 'chat') {
      return;
    }
    const at = (field: string): string => `tasks[${String(i)}].action.${field}`;
    const providerName = a.provider ?? ctx.chatDefaults.provider ?? ctx.defaults.provider;
    const model = a.model ?? ctx.chatDefaults.model;
    const provider = providerName === undefined ? undefined : ctx.providers[providerName];
    if (providerName === undefined) {
      issues.push({
        path: at('provider'),
        message:
          'no provider: set action.provider, or defaults.chat.provider or defaults.llm.provider in agent.yaml',
      });
    } else if (provider === undefined) {
      issues.push({
        path: at('provider'),
        message: `unknown provider "${providerName}" (not in providers: of agent.yaml)`,
      });
    } else if (!TOOL_USE_TYPES.includes(provider.type)) {
      issues.push({
        path: at('provider'),
        message: `chat needs a provider with tool use (type anthropic); "${providerName}" is type ${provider.type}`,
      });
    } else if (!ctx.pricing.has(model)) {
      issues.push({
        path: at('model'),
        message: `no price for model "${model}" on provider "${providerName}" (type ${provider.type}): add a pricing entry in agent.yaml`,
      });
    }
    issues.push(...contextIssues(a.context, ctx, provider?.type, at));
    if (a.system_file !== undefined) {
      const issue = fileUnderIssue(ctx, 'system_file', a.system_file, at('system_file'));
      if (issue !== undefined) {
        issues.push(issue);
      }
    }
    if (a.skills !== undefined) {
      issues.push(
        ...checkSkillDirs(
          a.skills,
          { configDir: ctx.configDir, protected: ctx.protected ?? [] },
          at('skills'),
        ),
      );
    }
    if (task.retry === undefined && ctx.defaultRetry.attempts < 2) {
      issues.push({
        path: `tasks[${String(i)}].retry`,
        message: `a chat task needs retry.attempts of at least 2, so a turn a restart cut short is finished; defaults.retry has ${String(ctx.defaultRetry.attempts)}: set retry on the task`,
      });
    }
    if (ctx.manifests === undefined) {
      return;
    }
    const chats = named(a.connector, ctx.manifests, ctx.chatGroup);
    if (chats.length === 0) {
      issues.push({ path: at('connector'), message: unknownConnector(a.connector) });
    }
    (a.report_to ?? []).forEach((name, j) => {
      const m = ctx.manifests?.find((x) => x.name === name);
      if (m === undefined || !isChatConnector(m)) {
        issues.push({
          path: at(`report_to[${String(j)}]`),
          message:
            m === undefined
              ? `unknown connector "${name}"`
              : `connector "${name}" (${m.file}) is not a chat connector (chat.message in emits, op send)`,
        });
      }
    });
    for (const m of chats) {
      if (m.transport !== 'stdio' || m.builtin !== undefined) {
        issues.push({
          path: at('connector'),
          message: `connector "${m.name}" serves no ops (${m.builtin === undefined ? `transport ${m.transport}` : `built-in ${m.builtin}`}); a chat task posts its replies with send`,
        });
      } else if (m.ops.length > 0 && !m.ops.includes('send')) {
        issues.push({
          path: at('connector'),
          message: `connector "${m.name}" (${m.file}) does not allow send, which a chat task posts its replies with`,
        });
      } else if ((a.confirm ?? []).length > 0 && m.ops.length > 0 && !m.ops.includes('ask')) {
        issues.push({
          path: at('confirm'),
          message: `connector "${m.name}" (${m.file}) does not allow ask, which confirm posts its question with`,
        });
      }
    }
  });
  return issues;
}

/**
 * Warnings, not errors, about a `chat` task's `skills`: a description longer than the
 * index shows (`skillDirWarnings`). Run by `oa validate agent.yaml` and logged by the core.
 */
export function chatSkillWarnings(
  tasks: readonly TaskConfig[],
  ctx: { configDir: string; protected: readonly ProtectedPath[] },
): ConfigIssue[] {
  return tasks.flatMap((task, i) =>
    task.action.kind === 'chat' && task.action.skills !== undefined
      ? skillDirWarnings(task.action.skills, ctx, `tasks[${String(i)}].action.skills`).map((w) => ({
          ...w,
          task: task.name,
        }))
      : [],
  );
}

/**
 * Warnings, not errors, about a `chat` task's connector: without `typing` in its ops the chat
 * shows no typing indicator during a turn, and without `emit_sent: true` in its config what
 * other tasks post to the chat is not part of the conversation. Connectors `checkChatTasks`
 * refuses get no warning. Run by `oa validate agent.yaml` and logged by the core in
 * `activate()`.
 */
export function chatTaskWarnings(
  tasks: readonly TaskConfig[],
  manifests: readonly ConnectorConfig[],
  group?: readonly string[],
): ConfigIssue[] {
  const out: ConfigIssue[] = [];
  tasks.forEach((task, i) => {
    const a = task.action;
    if (a.kind !== 'chat') {
      return;
    }
    for (const m of named(a.connector, manifests, group)) {
      if (m.transport !== 'stdio' || m.builtin !== undefined) {
        continue;
      }
      const path = `tasks[${String(i)}].action.connector`;
      if (m.ops.length > 0 && !m.ops.includes('typing')) {
        out.push({
          path,
          task: task.name,
          message: triggerTypes(task).some((t) => t !== 'chat.message')
            ? `connector "${m.name}" (${m.file}) does not allow typing: the chat shows no typing indicator, and an event whose chain did not begin in a chat fails its turn, since the connector's default chat is unknown`
            : `connector "${m.name}" (${m.file}) does not allow typing: the chat shows no typing indicator while a turn runs`,
        });
      }
      if (m.config.emit_sent !== true) {
        out.push({
          path,
          task: task.name,
          message: `connector "${m.name}" (${m.file}) has no emit_sent: true in its config: what other tasks post to the chat is not part of the conversation`,
        });
      }
    }
  });
  return out;
}

/**
 * An `agent` task's `mcp_servers` (§5.4, §6) name process connectors that serve ops
 * (`transport: stdio`), and any ops they list are in the manifest's own `ops` when it
 * has some: the tool bridge serves nothing else. Run with the manifests at daemon start,
 * on reload and by `oa validate agent.yaml`.
 */
export function checkAgentTools(
  tasks: readonly TaskConfig[],
  manifests: readonly ConnectorConfig[],
): ConfigIssue[] {
  const issues: ConfigIssue[] = [];
  agentActions(tasks).forEach(({ action: a, at }) => {
    a.mcp_servers.forEach((grant, j) => {
      const path = `${at}.mcp_servers[${String(j)}]`;
      const m = manifests.find((x) => x.name === grant.connector);
      if (m === undefined) {
        issues.push({ path, message: `unknown connector "${grant.connector}"` });
        return;
      }
      if (m.transport !== 'stdio' || m.builtin !== undefined) {
        issues.push({
          path,
          message: `connector "${m.name}" serves no ops (${m.builtin === undefined ? `transport ${m.transport}` : `built-in ${m.builtin}`}); only a stdio connector can be an agent's tools`,
        });
        return;
      }
      const missing = m.ops.length === 0 ? [] : grant.ops.filter((op) => !m.ops.includes(op));
      if (missing.length > 0) {
        issues.push({
          path: `${path}.ops`,
          message: `not in the ops of connector "${m.name}" (${m.file}): ${missing.join(', ')}`,
        });
      }
    });
  });
  return issues;
}

/**
 * Warnings, not errors: an `agent` task's `mcp_servers` grant that lists no ops of its
 * own and names a stdio connector whose manifest has none either. `ops: []` means every
 * tool the server lists, so nothing narrows what the agent may call. Grants that
 * `checkAgentTools` refuses are left to it. Run by `oa validate agent.yaml` and logged by
 * the core in `activate()`.
 */
export function agentToolWarnings(
  tasks: readonly TaskConfig[],
  manifests: readonly ConnectorConfig[],
): ConfigIssue[] {
  const out: ConfigIssue[] = [];
  agentActions(tasks).forEach(({ action: a, at, task }) => {
    a.mcp_servers.forEach((grant, j) => {
      const m = manifests.find((x) => x.name === grant.connector);
      const explicit = EXPLICIT_GRANT_OPS[m?.exec?.[0] ?? ''] ?? [];
      for (const op of grant.ops.filter((o) => explicit.includes(o))) {
        out.push({
          path: `${at}.mcp_servers[${String(j)}].ops`,
          task: task.name,
          message:
            `the agent may call "${op}" of connector "${grant.connector}", which acts in the ` +
            'name of any user its caller names (answering a question in the name of any user, ' +
            'approvers included); leave it out unless the agent must do that',
        });
      }
      if (
        m?.transport !== 'stdio' ||
        m.builtin !== undefined ||
        m.ops.length > 0 ||
        grant.ops.length > 0
      ) {
        return;
      }
      out.push({
        path: `${at}.mcp_servers[${String(j)}]`,
        task: task.name,
        message:
          `connector "${m.name}" (${m.file}) has no ops in its manifest, so the agent can ` +
          'call every tool the connector exposes, including ones that change things; list ' +
          'the ops in the manifest or in this grant',
      });
    });
  });
  return out;
}

/**
 * The ops of the bundled connectors that list themselves for an explicit grant only
 * (`EXPLICIT_GRANT_META_KEY`, `connectors/mcp-bridge.ts`), by launcher: an agent grant that
 * names one is warned about, since the op acts in the name of whoever its caller names.
 * The bridge enforces the marks at run time; this table only lets `oa validate` see them
 * without starting the connector (`crosscheck.test.ts` keeps it equal to the marks).
 */
export const EXPLICIT_GRANT_OPS: Readonly<Record<string, readonly string[]>> = {
  '247-agent-connector-chat': ['answer', 'close'],
};

/** The event the chat connector emits for each message it posts, with `emit_sent: true`. */
const SENT_EVENT = 'chat.sent';

/**
 * Warns about an event trigger whose wildcard pattern matches `chat.sent` while a
 * connector's config has `emit_sent: true`. A connector event has no parent, so a task on
 * `chat.*` that also posts would start itself with every message it sends, and neither
 * the depth guard nor the chain cap would see a chain. An exact `chat.sent` trigger is
 * taken as meant. A trigger `filter` does not clear the warning: whether it keeps
 * `chat.sent` out cannot be told without running it. Run by `oa validate agent.yaml` and logged by the core in `activate()`.
 */
export function sentEventWarnings(
  tasks: readonly TaskConfig[],
  manifests: readonly ConnectorConfig[],
): ConfigIssue[] {
  const emitting = manifests.filter((m) => m.config.emit_sent === true).map((m) => m.name);
  if (emitting.length === 0) {
    return [];
  }
  const by = emitting.map((n) => `"${n}"`).join(', ');
  const out: ConfigIssue[] = [];
  tasks.forEach((task, i) => {
    const t = task.trigger;
    if (t.kind !== 'event') {
      return;
    }
    const patterns = t.type.map((p, j) => ({
      p,
      path: typePath(t.type, j)
        .join('.')
        .replace(/\.(\d+)$/, '[$1]'),
    }));
    for (const { p, path } of patterns) {
      if (!isTypePattern(p) || !compileTypePattern(p)(SENT_EVENT)) {
        continue;
      }
      out.push({
        path: `tasks[${String(i)}].trigger.${path}`,
        task: task.name,
        message:
          `"${p}" matches ${SENT_EVENT}, which connector ${by} emits for every message it ` +
          'posts (emit_sent: true): if this task posts through it, every message starts the ' +
          'task again, and neither limits.max_event_depth nor limits.max_runs_per_chain ' +
          'stops that; list the types the task needs instead of the wildcard',
      });
    }
  });
  return out;
}

/**
 * Every `connector` action (a task's own or a sequence step) names a process connector
 * that serves ops (`transport: stdio`), and an op in the manifest's own `ops` when it has
 * some: the supervisor calls nothing else, and the run would fail without retry. Run with
 * the manifests at daemon start, on reload and by `oa validate agent.yaml`.
 */
export function checkConnectorActions(
  tasks: readonly TaskConfig[],
  manifests: readonly ConnectorConfig[],
  group?: readonly string[],
): ConfigIssue[] {
  const issues: ConfigIssue[] = [];
  tasks.forEach((task, i) => {
    for (const { action: a, at } of taskActions(task, `tasks[${String(i)}].action`)) {
      if (a.kind !== 'connector') {
        continue;
      }
      const targets = named(a.connector, manifests, group);
      if (targets.length === 0) {
        issues.push({ path: `${at}.connector`, message: unknownConnector(a.connector) });
      }
      if (a.connector === CHAT_GROUP && group !== undefined && !GROUP_OPS.includes(a.op)) {
        issues.push({
          path: `${at}.op`,
          message: `connector: ${CHAT_GROUP} stands for ${group.join(', ')} and takes ${GROUP_OPS.join(', ')}; for "${a.op}" name one of them`,
        });
        continue;
      }
      for (const m of targets) {
        if (m.transport !== 'stdio' || m.builtin !== undefined) {
          issues.push({
            path: `${at}.connector`,
            message: `connector "${m.name}" serves no ops (${m.builtin === undefined ? `transport ${m.transport}` : `built-in ${m.builtin}`})`,
          });
        } else if (m.ops.length > 0 && !m.ops.includes(a.op)) {
          issues.push({
            path: `${at}.op`,
            message: `op "${a.op}" is not in the ops of connector "${m.name}" (${m.file})`,
          });
        }
      }
    }
  });
  return issues;
}

/**
 * Warns about an `ask` on the chat group when a member's manifest does not allow `close`:
 * once another chat answered, the question stays there with its buttons.
 */
export function chatGroupWarnings(
  tasks: readonly TaskConfig[],
  manifests: readonly ConnectorConfig[],
  group: readonly string[] | undefined,
): ConfigIssue[] {
  if (group === undefined || group.length < 2) {
    return [];
  }
  const without = named(CHAT_GROUP, manifests, group).filter((m) => !allowsClose(m));
  return tasks.flatMap((task, i) =>
    taskActions(task, `tasks[${String(i)}].action`).flatMap(({ action: a, at }) =>
      a.kind === 'connector' && a.connector === CHAT_GROUP && a.op === 'ask'
        ? without.map((m) => ({
            path: `${at}.connector`,
            task: task.name,
            message: `connector "${m.name}" (${m.file}) does not allow close: a question answered in another chat stays open there`,
          }))
        : [],
    ),
  );
}

/** What `checkSandboxes` needs from agent.yaml and the manifests. */
export interface SandboxCheckContext {
  manifests: readonly ConnectorConfig[];
  /** `chat.connectors`. */
  chatConnectors?: readonly string[] | undefined;
  /** `defaults.agent.connector`. */
  defaultConnector: string | undefined;
  /** `defaults.agent.work_dir`, resolved: the sandboxed agents' one writable path. */
  workDir: string;
  /** The db, the socket, the proxy sockets, `agent.yaml`, the secrets file: never bound in. */
  protected: readonly ProtectedPath[];
  /** `defaults.sandbox`: what a `shell` action without its own `sandbox` runs in. */
  defaultSandbox?: SandboxConfig | undefined;
  /** `netProxyDir(socket)`: where a network allowlist's proxy listens. Unset: not checked. */
  netProxyDir?: string | undefined;
}

/** Issues for the protected paths a bind would show, one per file, all with the same `path`. */
type Exposes = (bind: string, path: string, who: string) => ConfigIssue[];

export interface SandboxCheckResult {
  /** On the tasks, with merged-list paths (`tasks[i]…`). */
  tasks: ConfigIssue[];
  /** On a manifest, by the file it came from. */
  manifests: { file: string; issues: ConfigIssue[] }[];
  /** On agent.yaml itself. */
  agent: ConfigIssue[];
}

/**
 * A sandboxed agent program (a `transport: acp` manifest with `sandbox: bwrap`, §5.4,
 * §11) sees the OS, the install, `work_dir` and the manifest's own binds, nothing else. So:
 * no bind (nor `work_dir`) may contain the database, the socket, `agent.yaml` or the
 * secrets file, which the sandbox exists to hide, nor touch the directory of the network
 * allowlist proxies' sockets; the manifest's `cwd` must lie inside a bind; and the
 * repository of every `git-worktree` workspace an `agent` task opens on that connector
 * must lie inside a bind, or the worktree's `.git` link points nowhere.
 * A sandboxed `shell` action (§5.1) binds its `cwd` read-write and its binds likewise, so
 * the same rule holds for them. Paths are compared with symlinks resolved on both sides,
 * as bwrap mounts what a bind's source really is. Run at daemon start, on reload and by
 * `oa validate agent.yaml`.
 */
export function checkSandboxes(
  tasks: readonly TaskConfig[],
  ctx: SandboxCheckContext,
): SandboxCheckResult {
  const out: SandboxCheckResult = { tasks: [], manifests: [], agent: [] };
  const inside = (dir: string, target: string): boolean =>
    isInside(canonicalPath(dir), canonicalPath(target));
  /** A mount of `dir` shows `p`: it holds it, or lies in a directory protected as a whole. */
  const shows = (dir: string, p: ProtectedPath): boolean =>
    inside(dir, p.path) || (p.dir === true && inside(p.path, dir));
  const exposes: Exposes = (bind, path, who) =>
    ctx.protected
      .filter((p) => shows(bind, p))
      .map((p) => ({ path, message: `${bind} would expose the ${p.what} ${p.path} to ${who}` }));
  checkShellSandboxes(tasks, ctx, exposes, out);
  const sandboxed = ctx.manifests.filter(
    (m) => m.transport === 'acp' && m.sandbox !== undefined && m.sandbox.backend !== 'none',
  );
  if (sandboxed.length === 0) {
    return out;
  }
  for (const p of ctx.protected) {
    if (shows(ctx.workDir, p)) {
      out.agent.push({
        path: 'defaults.agent.work_dir',
        message: `${ctx.workDir} contains the ${p.what} ${p.path}, which a sandboxed agent program (connector "${sandboxed.map((m) => m.name).join('", "')}") could then read: move it`,
      });
    }
  }
  const visible = (m: ConnectorConfig, path: string): boolean =>
    inside(ctx.workDir, path) ||
    [...(m.sandbox?.ro_binds ?? []), ...(m.sandbox?.rw_binds ?? [])].some((b) => inside(b, path));
  for (const m of sandboxed) {
    const issues: ConfigIssue[] = [];
    for (const list of ['ro_binds', 'rw_binds'] as const) {
      (m.sandbox?.[list] ?? []).forEach((bind, i) => {
        issues.push(
          ...exposes(bind, `sandbox.${list}[${String(i)}]`, 'the sandboxed agent program'),
        );
      });
    }
    // The supervisor opens a proxy only for an allowlist with an entry.
    const network =
      m.sandbox !== undefined && 'network' in m.sandbox ? m.sandbox.network : undefined;
    const proxyTooLong =
      network === undefined || !netReachesAny(network) || ctx.netProxyDir === undefined
        ? undefined
        : socketPathProblem(netProxySocket(ctx.netProxyDir));
    if (proxyTooLong !== undefined) {
      issues.push({
        path: 'sandbox.network',
        message: `the allowlist's proxy sockets would not fit: ${proxyTooLong}. Use a shorter socket in agent.yaml`,
      });
    }
    if (m.cwd !== undefined && !visible(m, m.cwd)) {
      issues.push({
        path: 'cwd',
        message: `${m.cwd} is not visible inside the sandbox: put it under work_dir or list it in sandbox.ro_binds`,
      });
    }
    if (issues.length > 0) {
      out.manifests.push({ file: m.file, issues });
    }
  }
  agentActions(tasks).forEach(({ action: a, at }) => {
    if (a.workspace.kind !== 'git-worktree') {
      return;
    }
    const name = a.connector ?? ctx.defaultConnector;
    const m = sandboxed.find((x) => x.name === name);
    if (m === undefined || visible(m, a.workspace.repo)) {
      return;
    }
    out.tasks.push({
      path: `${at}.workspace.repo`,
      message: `${a.workspace.repo} is not visible to the sandboxed agent program "${m.name}": add it to sandbox.ro_binds in ${m.file} (rw_binds if the agent itself commits)`,
    });
  });
  return out;
}

/** Every `agent` action (a task's own or a sequence step) with its task and issue path. */
function agentActions(
  tasks: readonly TaskConfig[],
): { action: AgentActionConfig; at: string; task: TaskConfig }[] {
  return tasks.flatMap((task, i) =>
    taskActions(task, `tasks[${String(i)}].action`).flatMap(({ action, at }) =>
      action.kind === 'agent' ? [{ action, at, task }] : [],
    ),
  );
}

type ShellLike = Pick<ShellActionConfig, 'cwd' | 'sandbox'>;

/**
 * The `shell` actions of a task (its own or its sequence's steps) with the issue path
 * prefix of each.
 */
function shellActions(task: TaskConfig, at: string): { shell: ShellLike; at: string }[] {
  return taskActions(task, at).flatMap((x) =>
    x.action.kind === 'shell' ? [{ shell: x.action, at: x.at }] : [],
  );
}

/**
 * A `shell` action in bwrap binds its `cwd` read-write and its sandbox's binds (§5.1), a
 * `defaults.sandbox` bind every such action: none may hold a protected file. A templated
 * or relative `cwd` is only known at run time and is not checked.
 */
function checkShellSandboxes(
  tasks: readonly TaskConfig[],
  ctx: SandboxCheckContext,
  exposes: Exposes,
  out: SandboxCheckResult,
): void {
  const defaults = ctx.defaultSandbox;
  if (defaults !== undefined && defaults.backend !== 'none') {
    for (const list of ['ro_binds', 'rw_binds'] as const) {
      defaults[list].forEach((bind, j) => {
        out.agent.push(
          ...exposes(
            bind,
            `defaults.sandbox.${list}[${String(j)}]`,
            'every sandboxed shell action',
          ),
        );
      });
    }
  }
  tasks.forEach((task, i) => {
    for (const { shell, at } of shellActions(task, `tasks[${String(i)}].action`)) {
      const sandbox = shell.sandbox ?? defaults;
      if (sandbox === undefined || sandbox.backend === 'none') {
        continue;
      }
      const who = 'the sandboxed command';
      if (shell.cwd !== undefined && isAbsolute(shell.cwd) && !shell.cwd.includes('${')) {
        out.tasks.push(...exposes(shell.cwd, `${at}.cwd`, who));
      }
      if (shell.sandbox !== undefined) {
        for (const list of ['ro_binds', 'rw_binds'] as const) {
          shell.sandbox[list].forEach((bind, j) => {
            out.tasks.push(...exposes(bind, `${at}.sandbox.${list}[${String(j)}]`, who));
          });
        }
      }
    }
  });
}

/**
 * A `chat` action's `tasks` (docs/tasks/chat.md, "Starting things from chat") judged against
 * every configured task (`all`, across files): an entry without `*` must name a task, and
 * not a `chat` task (itself included) or one with `chat: false`, which chat can never start.
 * Run at daemon start, on reload and by `oa validate agent.yaml`.
 */
export function checkChatAllowlists(
  tasks: readonly TaskConfig[],
  all: readonly TaskConfig[],
): ConfigIssue[] {
  const byName = new Map(all.map((t) => [t.name, t]));
  const issues: ConfigIssue[] = [];
  tasks.forEach((task, i) => {
    const a = task.action;
    if (a.kind !== 'chat') {
      return;
    }
    (a.tasks ?? []).forEach((entry, j) => {
      if (entry.includes('*')) {
        return;
      }
      const path = `tasks[${String(i)}].action.tasks[${String(j)}]`;
      const named = byName.get(entry);
      if (named === undefined) {
        issues.push({ path, message: `unknown task "${entry}"` });
      } else if (named.action.kind === 'chat') {
        issues.push({
          path,
          message: `"${entry}" is a chat task: chat never starts a chat task, itself included`,
        });
      } else if (named.chat === false) {
        issues.push({
          path,
          message: `task "${entry}" sets chat: false: chat can never start it; remove one or the other`,
        });
      }
    });
  });
  return issues;
}

/**
 * Warnings about a `chat` action's `tasks`: a pattern that names no task chat could start
 * (every match is a chat task or has `chat: false`, or nothing matches). And about its
 * `confirm`: an entry that names no task chat may start (one `tasks` lists, not a chat task,
 * without `chat: false`), so it never asks anything.
 */
export function chatAllowlistWarnings(
  tasks: readonly TaskConfig[],
  all: readonly TaskConfig[],
): ConfigIssue[] {
  const out: ConfigIssue[] = [];
  tasks.forEach((task, i) => {
    const a = task.action;
    if (a.kind !== 'chat') {
      return;
    }
    (a.tasks ?? []).forEach((entry, j) => {
      if (!entry.includes('*')) {
        return;
      }
      const startable = all.filter(
        (t) => compileNamePattern(entry)(t.name) && t.action.kind !== 'chat' && t.chat !== false,
      );
      if (startable.length === 0) {
        out.push({
          path: `tasks[${String(i)}].action.tasks[${String(j)}]`,
          task: task.name,
          message: `"${entry}" names no task chat could start`,
        });
      }
    });
    (a.confirm ?? []).forEach((entry, j) => {
      const matches = compileNamePattern(entry);
      if (!all.some((t) => matches(t.name) && chatReaches(a, t))) {
        out.push({
          path: `tasks[${String(i)}].action.confirm[${String(j)}]`,
          task: task.name,
          message: `"${entry}" in confirm names no task chat may start, through run_task or an event it may publish (not a chat task, no chat: false): it does nothing`,
        });
      }
    });
  });
  return out;
}

/** Whether the chat action `a` lets `run_task` start `t` (its `tasks`, no chat task, no veto). */
function chatRuns(a: ChatActionConfig, t: TaskConfig): boolean {
  return listsTask(a.tasks ?? [], t.name) && t.action.kind !== 'chat' && t.chat !== false;
}

/** The `events` pattern of `a` that overlaps a type `t`'s trigger takes, with that type. */
function chatEventStarts(
  a: ChatActionConfig,
  t: TaskConfig,
): { pattern: number; type: string } | undefined {
  if (t.action.kind === 'chat' || t.chat === false) {
    return undefined;
  }
  for (const [pattern, p] of (a.events ?? []).entries()) {
    const type = triggerTypes(t).find((x) => typePatternsOverlap(p, x));
    if (type !== undefined) {
      return { pattern, type };
    }
  }
  return undefined;
}

/** Whether chat may start `t` at all: by `run_task`, or by an event `emit_event` may publish. */
function chatReaches(a: ChatActionConfig, t: TaskConfig): boolean {
  return chatRuns(a, t) || chatEventStarts(a, t) !== undefined;
}

/**
 * Warnings about a `chat` action's `confirm` (docs/tasks/chat.md, "Confirming with a tap"):
 * - an `events` pattern overlaps the trigger of a task under `confirm`: `emit_event`
 *   publishes no event that would start it, so those types are refused unless the
 *   trigger's filter leaves the task out;
 * - one step removed, which the daemon does not refuse: a task chat may start without a
 *   tap (by `run_task` or an event) publishes, by `emit` or as its outcome, a type the
 *   trigger of a task under `confirm` takes. Only the types are judged, not filters or
 *   `when`. `chat: false` on the confirmed task closes every path.
 */
export function chatConfirmWarnings(
  tasks: readonly TaskConfig[],
  all: readonly TaskConfig[],
): ConfigIssue[] {
  const out: ConfigIssue[] = [];
  tasks.forEach((task, i) => {
    const a = task.action;
    if (a.kind !== 'chat' || (a.confirm ?? []).length === 0) {
      return;
    }
    const confirm = a.confirm ?? [];
    const guarded = all.filter(
      (t) => listsTask(confirm, t.name) && t.action.kind !== 'chat' && t.chat !== false,
    );
    for (const u of guarded) {
      const hit = chatEventStarts(a, u);
      if (hit !== undefined) {
        out.push({
          path: `tasks[${String(i)}].action.events[${String(hit.pattern)}]`,
          task: task.name,
          message: `"${a.events?.[hit.pattern] ?? ''}" matches ${hit.type}, the trigger of task "${u.name}" in confirm: emit_event publishes no such event unless the filter leaves "${u.name}" out; list narrower types`,
        });
      }
    }
    const free = all.filter((t) => !listsTask(confirm, t.name) && chatReaches(a, t));
    for (const u of guarded) {
      const entry = confirm.findIndex((p) => compileNamePattern(p)(u.name));
      const matchers = triggerTypes(u).map((p) => compileTypePattern(p));
      for (const t of free) {
        const published = [
          ...(t.emit ?? []).map((r) => r.type),
          ...RUN_OUTCOMES.map((o) => `task.${t.name}.${o}`),
        ];
        const type = published.find((x) => matchers.some((m) => m(x)));
        if (type !== undefined) {
          out.push({
            path: `tasks[${String(i)}].action.confirm[${String(entry)}]`,
            task: task.name,
            message: `task "${u.name}" in confirm also starts on ${type}, which task "${t.name}" publishes, and chat may start "${t.name}" without a tap: that path asks nothing. Give "${u.name}" chat: false to close every path from chat`,
          });
          break;
        }
      }
    }
  });
  return out;
}

/**
 * Samples of the daemon's own events a chat trigger may name, with the payload the daemon
 * gives them, to try the trigger's filter on: their shape is known, so a filter that throws
 * on one throws on every real one.
 */
function sampleEvents(pattern: string): { type: string; source: string; payload: object }[] {
  const concrete = pattern.replaceAll('*', 'x');
  const name = concrete.split('.')[1] ?? 'x';
  const m = /^task\.[^.]+\.(succeeded|failed|cancelled)$/.exec(concrete);
  if (m !== null) {
    const base = { run_id: 'run_x', task: name };
    const payload =
      m[1] === 'succeeded'
        ? { ...base, result: null }
        : m[1] === 'failed'
          ? { ...base, error: 'x', attempt: 1 }
          : { ...base, previous_status: 'running', attempt: 1 };
    return [{ type: concrete, source: `task:${name}`, payload }];
  }
  if (concrete === 'chat.refused') {
    return [
      {
        type: concrete,
        source: 'core',
        payload: {
          task: 'x',
          event_id: 'evt_x',
          event_type: 'x.y',
          origin: 'chat:x',
          run_id: null,
        },
      },
    ];
  }
  return [];
}

/**
 * Warnings about what a `chat` task's event turns and tools can do
 * (docs/tasks/chat.md, "Starting things from chat" and "Event turns"):
 * - its trigger filter throws on one of the daemon's events the trigger names, so those
 *   events never open a turn (a filter written for `chat.message` alone);
 * - it lists `tasks` and its trigger takes none of their outcomes, so a run still going when
 *   `run_task` stops waiting is never reported;
 * - an `events` pattern matches what a `wait` of a task without `chat: false` waits for:
 *   chat could give that approval itself.
 */
export function chatEventTurnWarnings(
  tasks: readonly TaskConfig[],
  all: readonly TaskConfig[],
): ConfigIssue[] {
  const out: ConfigIssue[] = [];
  tasks.forEach((task, i) => {
    const a = task.action;
    if (a.kind !== 'chat') {
      return;
    }
    const at = `tasks[${String(i)}]`;
    const trigger = task.trigger;
    if (trigger.kind === 'event' && trigger.filter !== undefined) {
      let filter: ReturnType<typeof compileFilter> | undefined;
      try {
        filter = compileFilter(trigger.filter);
      } catch {
        filter = undefined;
      }
      for (const sample of triggerTypes(task).flatMap(sampleEvents)) {
        try {
          filter?.evaluate({ id: 'evt_x', ...sample, parent_id: null, depth: 1, origin: null });
        } catch (err) {
          out.push({
            path: `${at}.trigger.filter`,
            task: task.name,
            message: `the filter fails on a ${sample.type} event (${(err as Error).message}), so those events never open a turn: guard what is meant for messages, as in type != 'chat.message' || …`,
          });
          break;
        }
      }
    }
    const listed = (a.tasks ?? []).length > 0;
    if (listed) {
      const startable = all.filter(
        (t) =>
          (a.tasks ?? []).some((p) => compileNamePattern(p)(t.name)) &&
          t.action.kind !== 'chat' &&
          t.chat !== false,
      );
      if (
        startable.length > 0 &&
        startable.every((t) => takenOutcomes(task, t.name).length === 0)
      ) {
        out.push({
          path: `${at}.trigger`,
          task: task.name,
          message:
            'the trigger takes none of the outcomes of the tasks chat may start (task.<name>.succeeded, .failed, .cancelled): a run still going when run_task stops waiting is never reported',
        });
      }
    }
    (a.events ?? []).forEach((pattern, j) => {
      for (const other of all) {
        if (other.chat === false) {
          continue;
        }
        for (const { action } of taskActions(other, 'action')) {
          if (action.kind === 'wait' && typePatternsOverlap(pattern, action.for.type)) {
            out.push({
              path: `${at}.action.events[${String(j)}]`,
              task: task.name,
              message: `"${pattern}" matches ${action.for.type}, which task "${other.name}" waits for: chat could end that wait itself, such as an approval; give "${other.name}" chat: false, or list narrower types`,
            });
          }
        }
      }
    });
  });
  return out;
}
