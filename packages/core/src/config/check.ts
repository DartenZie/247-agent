import { dirname } from 'node:path';

import { netProxyDir } from '../actions/sandbox-net.js';
import { errorMessage } from '../errors.js';
import { PricingError, resolvePricing } from '../llm/pricing.js';
import { parseYamlText } from '../parse-text.js';
import { skillProtectedPaths } from '../skills/skills.js';
import { parseAgent, protectedPaths } from './agent.js';
import { loadManifestFile, looksLikeManifest } from './connector.js';
import {
  agentToolWarnings,
  chatSkillWarnings,
  chatGroupWarnings,
  chatTaskWarnings,
  checkAgentTools,
  chatAllowlistWarnings,
  chatConfirmWarnings,
  chatEventTurnWarnings,
  checkChatAllowlists,
  checkChatTasks,
  checkConnectorActions,
  checkLlmTasks,
  checkSandboxes,
  sentEventWarnings,
  type SandboxCheckContext,
} from './crosscheck.js';
import { chatGroupMembers, checkChatGroup } from '../connectors/chat-group.js';
import { formatIssue } from './format.js';
import { lintIssues } from './lint.js';
import { loadConnectors, loadTasks, parseTasks, type ConfigIssue } from './load.js';
import { readConfigText } from './read-file.js';

export type FileKind = 'tasks' | 'agent' | 'connector' | 'unknown';

/**
 * One validated file, as `oa validate` reports it. `warnings` (`config/lint.ts`, and for
 * a tasks file checked through agent.yaml `agentToolWarnings` and `sentEventWarnings`)
 * never fail the file.
 */
export type FileCheck =
  | { ok: true; file: string; kind: FileKind; summary: string; warnings?: ConfigIssue[] }
  | { ok: false; file: string; kind: FileKind; issues: ConfigIssue[]; warnings?: ConfigIssue[] };

/**
 * Validates one config file of any kind. A document whose top-level `tasks` is a list is a
 * tasks file; one with `name` and `exec` is a connector manifest; anything else is an
 * `agent.yaml` (where `tasks` is a path), whose tasks files and connector manifests are
 * checked too, so `oa validate agent.yaml` covers the whole config.
 */
export function checkConfigFile(path: string): FileCheck[] {
  let text: string;
  try {
    text = readConfigText(path);
  } catch (err) {
    const message = errorMessage(err);
    return [fail(path, 'unknown', [{ path: '', message: `cannot read file: ${message}` }])];
  }
  let doc: unknown;
  try {
    doc = parseYamlText(text);
  } catch (err) {
    return [fail(path, 'unknown', [{ path: '', message: errorMessage(err) }])];
  }
  if (
    doc !== null &&
    typeof doc === 'object' &&
    'tasks' in doc &&
    Array.isArray(doc.tasks) &&
    doc.tasks.every((t: unknown) => typeof t !== 'string') // agent.yaml lists paths there
  ) {
    const r = parseTasks(text, path);
    return [
      r.ok
        ? {
            ok: true,
            file: path,
            kind: 'tasks',
            summary: `${String(r.config.tasks.length)} tasks`,
            warnings: [...r.aliases, ...r.locate(lintIssues(r.config.tasks))],
          }
        : fail(path, 'tasks', r.issues),
    ];
  }
  if (looksLikeManifest(doc)) {
    const r = loadManifestFile(path);
    return [
      r.ok
        ? { ok: true, file: path, kind: 'connector', summary: `connector ${r.config.name}` }
        : fail(path, 'connector', r.issues),
    ];
  }
  const r = parseAgent(text, path);
  if (!r.ok) {
    return [fail(path, 'agent', r.issues)];
  }
  let pricing;
  try {
    pricing = resolvePricing(r.config.pricing);
  } catch (err) {
    if (err instanceof PricingError) {
      return [fail(path, 'agent', [{ path: `pricing.${err.model}`, message: err.message }])];
    }
    throw err;
  }
  const out: FileCheck[] = [
    {
      ok: true,
      file: path,
      kind: 'agent',
      summary: `tasks ${r.config.tasks.join(', ')}${
        r.config.connectorPaths.length === 0
          ? ''
          : `; connectors ${r.config.connectorPaths.join(', ')}`
      }`,
    },
  ];
  const connectors = loadConnectors(r.config.connectorPaths, r.config.connectors);
  // What a sandboxed agent program may see (§11): judged with the manifests at hand.
  const sandboxes: SandboxCheckContext = {
    manifests: connectors.connectors ?? [],
    defaultConnector: r.config.defaults.agent.connector,
    workDir: r.config.workDir,
    protected: protectedPaths(r.config),
    defaultSandbox: r.config.defaults.sandbox,
    netProxyDir: netProxyDir(r.config.socket),
  };
  const hostIssues = checkSandboxes([], sandboxes);
  const selected = r.config.chat.connectors;
  const chatGroup = chatGroupMembers(sandboxes.manifests, selected);
  const agentIssues = [
    ...hostIssues.agent,
    ...(connectors.ok ? checkChatGroup(sandboxes.manifests, selected) : []),
  ];
  if (agentIssues.length > 0) {
    out[0] = fail(path, 'agent', agentIssues);
  }
  // What no skill, prompt or result schema may be or hold.
  const skillProtected = skillProtectedPaths(sandboxes.protected, r.config, process.env);
  const tasks = loadTasks(r.config.tasks);
  // Event cycles may span files: each file's lint looks at the tasks of all of them.
  const allTasks = tasks.files.flatMap((f) => (f.ok ? f.config.tasks : []));
  for (const f of tasks.files) {
    if (!f.ok) {
      out.push(fail(f.file, 'tasks', f.issues));
      continue;
    }
    // What the tasks file cannot know on its own: providers, prices, prompt files and
    // what a sandboxed agent program can see, which connectors an agent may call, which
    // connectors and ops a task calls.
    const issues = checkLlmTasks(f.config.tasks, {
      providers: r.config.providers,
      pricing,
      defaults: r.config.defaults.llm,
      decideDefaults: r.config.defaults.decide,
      configDir: dirname(r.config.file),
      protected: skillProtected,
    });
    issues.push(
      ...checkChatTasks(f.config.tasks, {
        providers: r.config.providers,
        pricing,
        defaults: r.config.defaults.llm,
        configDir: dirname(r.config.file),
        chatDefaults: r.config.defaults.chat,
        defaultRetry: r.config.defaults.retry,
        manifests: connectors.ok ? sandboxes.manifests : undefined,
        chatGroup,
        protected: skillProtected,
      }),
    );
    issues.push(...checkChatAllowlists(f.config.tasks, allTasks));
    issues.push(...checkSandboxes(f.config.tasks, sandboxes).tasks);
    // A manifest that failed to load is reported under its own file; without the full list
    // every connector reference would read as unknown.
    if (connectors.ok) {
      issues.push(...checkAgentTools(f.config.tasks, sandboxes.manifests));
      issues.push(...checkConnectorActions(f.config.tasks, sandboxes.manifests, chatGroup));
    }
    const warnings = [
      ...lintIssues(f.config.tasks, allTasks),
      ...chatAllowlistWarnings(f.config.tasks, allTasks),
      ...chatConfirmWarnings(f.config.tasks, allTasks),
      ...chatEventTurnWarnings(f.config.tasks, allTasks),
    ];
    warnings.push(
      ...chatSkillWarnings(f.config.tasks, {
        configDir: dirname(r.config.file),
        protected: skillProtected,
      }),
    );
    if (connectors.ok) {
      warnings.push(...agentToolWarnings(f.config.tasks, sandboxes.manifests));
      warnings.push(...sentEventWarnings(f.config.tasks, sandboxes.manifests));
      warnings.push(...chatTaskWarnings(f.config.tasks, sandboxes.manifests, chatGroup));
      warnings.push(...chatGroupWarnings(f.config.tasks, sandboxes.manifests, chatGroup));
    }
    out.push({
      ...(issues.length === 0
        ? {
            ok: true,
            file: f.file,
            kind: 'tasks',
            summary: `${String(f.config.tasks.length)} tasks`,
          }
        : fail(f.file, 'tasks', f.locate(issues))),
      warnings: [...f.aliases, ...f.locate(warnings)],
    });
  }
  for (const f of connectors.files) {
    const sandboxIssues = hostIssues.manifests
      .filter((m) => m.file === f.file)
      .flatMap((m) => m.issues);
    if (f.file === r.config.file) {
      // Inline manifests were validated with agent.yaml itself; only their sandbox binds are new.
      if (sandboxIssues.length > 0) {
        const first = out[0];
        out[0] = fail(path, 'agent', [
          ...(first?.ok === false ? first.issues : []),
          ...sandboxIssues,
        ]);
      }
      continue;
    }
    const issues = [...(f.ok ? [] : (f.issues ?? [])), ...sandboxIssues];
    out.push(
      issues.length === 0
        ? { ok: true, file: f.file, kind: 'connector', summary: `connector ${f.name ?? ''}` }
        : fail(f.file, 'connector', issues),
    );
  }
  return out;
}

function fail(file: string, kind: FileKind, issues: ConfigIssue[]): FileCheck {
  return { ok: false, file, kind, issues };
}

/** One line per issue (`formatIssue`), or a single `ok` line. */
export function formatCheck(check: FileCheck): string[] {
  if (check.ok) {
    return [`ok ${check.file} (${check.summary})`];
  }
  return check.issues.map((i) => formatIssue(check.file, i));
}

/** One line per warning: `<file>[:<line>]: <path>: warning: task "<name>": <message>`. */
export function formatWarnings(check: FileCheck): string[] {
  return (check.warnings ?? []).map((w) => formatIssue(check.file, w, 'warning: '));
}
