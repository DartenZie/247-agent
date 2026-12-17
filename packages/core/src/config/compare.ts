/**
 * `oa diff` (docs/internal/config.md, "Comparing two configurations"): what changed between
 * two valid configuration trees, by effect where the effect is a permission, for a person
 * who approves a change somebody else (often an agent) wrote. Values that may be secrets
 * are never part of a change: a task or connector change names the paths that changed, and
 * only the settings `showValue` allows carry their old and new value.
 */
import { lstatSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import type { AgentFileConfig } from './agent.js';
import { compareChatTask, compareTapOnly, compareVeto, chatSide } from './compare-chat.js';
import {
  canonical,
  CHANGE_LEVELS,
  configPath,
  LIST_ITEMS,
  quote,
  quoteList,
  sortChanges,
  type ChangeDraft,
  type ChangeLevel,
  type ChangeSection,
  type ConfigChange,
} from './compare-format.js';
import {
  inventoryTree,
  isInsideDir,
  TREE_ENTRY_LIMIT,
  type ConfigTree,
  type TreeEntry,
  type TreeInventory,
  type TreeReference,
} from './compare-tree.js';
import type { ConnectorConfig } from './connector.js';
import { collectTemplateRefs } from '../expr/template.js';
import type { TaskConfig } from './schema.js';
import { taskActions, type TaskAction } from './walk.js';

/** What `compareConfigTrees` returns; `oa diff --json` prints it. */
export interface ConfigComparison {
  changed: boolean;
  counts: Record<ChangeLevel, number>;
  /** In output order: widened, changed, narrowed; within a level by section and subject. */
  changes: ConfigChange[];
  tasks: { added: string[]; removed: string[]; changed: string[] };
  connectors: { added: string[]; removed: string[]; changed: string[] };
  /** Secret names referenced in one tree and not the other, never their values. */
  secrets: { added: string[]; removed: string[] };
  /** Paths in a tree that are never opened: the secrets file, the database, … */
  not_compared: { file: string; reason: string }[];
}

type Values = Record<string, unknown>;

/** A deep copy of `value` with the tree's own directory replaced by `<tree>` in every string. */
function normalizer(tree: ConfigTree): <T>(value: T) => T {
  const roots = [...new Set([tree.root, tree.realRoot])]
    .filter((r) => r !== sep)
    .sort((a, b) => b.length - a.length)
    .map((r) => new RegExp(`${r.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=/|$)`, 'g'));
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') {
      return roots.reduce((s, re) => s.replace(re, '<tree>'), v);
    }
    if (Array.isArray(v)) {
      return v.map(walk);
    }
    if (v !== null && typeof v === 'object') {
      return Object.fromEntries(Object.entries(v as Values).map(([k, x]) => [k, walk(x)]));
    }
    return v;
  };
  return <T>(value: T) => walk(value) as T;
}

function isRecord(v: unknown): v is Values {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** The config paths where `a` and `b` differ, at most `depth` segments deep. */
function diffPaths(
  a: unknown,
  b: unknown,
  depth: number,
  segs: (string | number)[] = [],
  out: string[] = [],
): string[] {
  if (canonical(a) === canonical(b)) {
    return out;
  }
  if (segs.length < depth && isRecord(a) && isRecord(b)) {
    for (const k of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
      diffPaths(a[k], b[k], depth, [...segs, k], out);
    }
  } else if (segs.length < depth && Array.isArray(a) && Array.isArray(b) && a.length === b.length) {
    a.forEach((x, i) => diffPaths(x, b[i], depth, [...segs, i], out));
  } else {
    out.push(segs.length === 0 ? '(the whole value)' : configPath(segs));
  }
  return out;
}

/** Config paths joined by `, `; past `LIST_ITEMS` the rest are counted. */
function pathList(paths: readonly string[]): string {
  const shown = paths.slice(0, LIST_ITEMS).join(', ');
  return paths.length > LIST_ITEMS
    ? `${shown} and ${String(paths.length - LIST_ITEMS)} more`
    : shown;
}

/** The leaves of `a` and `b` that differ, objects descended (arrays are leaves), with values. */
function diffLeaves(
  a: unknown,
  b: unknown,
  stop: (path: string) => boolean,
  segs: (string | number)[] = [],
  out: { segs: (string | number)[]; old: unknown; new: unknown }[] = [],
): typeof out {
  if (canonical(a) === canonical(b)) {
    return out;
  }
  const path = configPath(segs);
  if (!stop(path) && (isRecord(a) || a === undefined) && (isRecord(b) || b === undefined)) {
    const keys = new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})]);
    for (const k of [...keys].sort()) {
      diffLeaves(a?.[k], b?.[k], stop, [...segs, k], out);
    }
  } else {
    out.push({ segs, old: a, new: b });
  }
  return out;
}

/** A value for a message; `hidden` says it may be a secret and is never shown. */
function show(v: unknown, hidden = false): string {
  if (hidden && v !== undefined) {
    return '(value not shown)';
  }
  if (v === undefined) {
    return 'unset';
  }
  if (typeof v === 'number' || typeof v === 'boolean') {
    return String(v);
  }
  if (Array.isArray(v) && v.every((x) => typeof x === 'string')) {
    return v.length === 0 ? '[]' : `[${quoteList(v)}]`;
  }
  return quote(v);
}

/** A URL with user info carries a credential: such a value is never shown. */
const CREDENTIAL_URL = /^[a-z][a-z0-9+.-]*:\/\/[^/?#\s]*@/i;

/** Whether a setting's value is withheld: headers, the key, an env or a URL with credentials. */
function hiddenValue(segs: readonly (string | number)[], ...values: unknown[]): boolean {
  return (
    segs.some((s) => s === 'headers' || s === 'api_key' || s === 'env' || s === 'config') ||
    values.some((v) => typeof v === 'string' && CREDENTIAL_URL.test(v))
  );
}

/** A limit where more, or none, is wider. */
function capLevel(o: unknown, n: unknown): ChangeLevel {
  const num = (v: unknown): number => (typeof v === 'number' ? v : Number.POSITIVE_INFINITY);
  return num(n) > num(o) ? 'widened' : num(n) < num(o) ? 'narrowed' : 'changed';
}

interface SandboxLike {
  backend: 'none' | 'bwrap';
  extra_args: string[];
  ro_binds: string[];
  rw_binds: string[];
  network?: { allow: string[] } | undefined;
}

/** What a sandbox change opens or closes; `at` prefixes each message. */
function compareSandbox(
  at: string,
  o: SandboxLike,
  n: SandboxLike,
  source: string,
  kind: string,
): ChangeDraft[] {
  const out: ChangeDraft[] = [];
  const add = (level: ChangeLevel, message: string, items?: string[]): void => {
    out.push({
      level,
      kind,
      path: at,
      message: `${at}: ${message}${source}`,
      ...(items === undefined ? {} : { items }),
    });
  };
  if (o.backend === 'bwrap' && n.backend === 'none') {
    add('widened', 'runs without a sandbox now (was bwrap)');
    return out;
  }
  if (o.backend === 'none' && n.backend === 'bwrap') {
    add('narrowed', 'runs in a bwrap sandbox now');
    return out;
  }
  if (n.backend === 'none') {
    return out;
  }
  const lists: [keyof SandboxLike & ('rw_binds' | 'ro_binds'), string][] = [
    ['rw_binds', 'writable'],
    ['ro_binds', 'read-only'],
  ];
  for (const [field, what] of lists) {
    const added = n[field].filter((p) => !o[field].includes(p));
    const removed = o[field].filter((p) => !n[field].includes(p));
    if (added.length > 0) {
      add('widened', `${what} binds added: ${quoteList(added)}`, added);
    }
    if (removed.length > 0) {
      add('narrowed', `${what} binds removed: ${quoteList(removed)}`, removed);
    }
  }
  if (canonical(o.extra_args) !== canonical(n.extra_args)) {
    add('changed', `extra_args ${show(o.extra_args)} → ${show(n.extra_args)}`);
  }
  if (o.network !== undefined && n.network === undefined) {
    add('widened', 'network allowlist removed: the program has the host network');
  } else if (o.network === undefined && n.network !== undefined) {
    add('narrowed', `network limited to ${show(n.network.allow)}`);
  } else if (o.network !== undefined && n.network !== undefined) {
    const added = n.network.allow.filter((h) => !o.network?.allow.includes(h));
    const removed = o.network.allow.filter((h) => !n.network?.allow.includes(h));
    if (added.length > 0) {
      add('widened', `network allows ${quoteList(added)} now`, added);
    }
    if (removed.length > 0) {
      add('narrowed', `network no longer allows ${quoteList(removed)}`, removed);
    }
  }
  return out;
}

/** One setting an action falls back to `agent.yaml` for: its effective value is compared. */
interface Effective {
  kinds: readonly TaskAction['kind'][];
  field: string;
  /** Where the fallback lives in agent.yaml; undefined: none. */
  from?: string;
  own(a: Values): unknown;
  fallback(d: AgentFileConfig, task: TaskConfig): unknown;
  order: 'cap' | 'sandbox' | 'plain';
}

const budgetOf = (a: Values, key: string): unknown =>
  isRecord(a.budget) ? a.budget[key] : undefined;

/**
 * The settings whose effective value (the action's own, else the default) is compared per
 * action: a changed default loosens every action that does not set its own, and that is
 * reported on the task it loosens. Model and provider are reported as changed.
 */
const EFFECTIVE: readonly Effective[] = [
  {
    kinds: ['shell'],
    field: 'sandbox',
    from: 'defaults.sandbox',
    own: (a) => a.sandbox,
    fallback: (d) => d.defaults.sandbox,
    order: 'sandbox',
  },
  {
    kinds: ['agent'],
    field: 'max_tool_calls',
    from: 'defaults.agent.max_tool_calls',
    own: (a) => a.max_tool_calls,
    fallback: (d) => d.defaults.agent.max_tool_calls,
    order: 'cap',
  },
  {
    kinds: ['agent'],
    field: 'budget.max_usd',
    from: 'defaults.agent.budget.max_usd',
    own: (a) => budgetOf(a, 'max_usd'),
    fallback: (d) => d.defaults.agent.budget?.max_usd,
    order: 'cap',
  },
  {
    kinds: ['agent'],
    field: 'connector',
    from: 'defaults.agent.connector',
    own: (a) => a.connector,
    fallback: (d) => d.defaults.agent.connector,
    order: 'plain',
  },
  {
    kinds: ['llm', 'decide'],
    field: 'budget.max_usd',
    own: (a) => budgetOf(a, 'max_usd'),
    fallback: () => undefined,
    order: 'cap',
  },
  {
    kinds: ['llm'],
    field: 'provider',
    from: 'defaults.llm.provider',
    own: (a) => a.provider,
    fallback: (d) => d.defaults.llm.provider,
    order: 'plain',
  },
  {
    kinds: ['llm'],
    field: 'model',
    from: 'defaults.llm.model',
    own: (a) => a.model,
    fallback: (d) => d.defaults.llm.model,
    order: 'plain',
  },
  {
    kinds: ['decide'],
    field: 'model',
    from: 'defaults.decide.model',
    own: (a) => a.model,
    fallback: (d) => d.defaults.decide.model,
    order: 'plain',
  },
  {
    kinds: ['chat'],
    field: 'max_tool_calls',
    from: 'defaults.chat.max_tool_calls',
    own: (a) => a.max_tool_calls,
    fallback: (d) => d.defaults.chat.max_tool_calls,
    order: 'cap',
  },
  {
    kinds: ['chat'],
    field: 'budget.max_usd',
    from: 'defaults.chat.budget.max_usd',
    own: (a) => budgetOf(a, 'max_usd'),
    fallback: (d) => d.defaults.chat.budget.max_usd,
    order: 'cap',
  },
  {
    kinds: ['chat'],
    field: 'budget.daily_usd',
    from: 'defaults.chat.budget.daily_usd',
    own: (a) => budgetOf(a, 'daily_usd'),
    fallback: (d) => d.defaults.chat.budget.daily_usd,
    order: 'cap',
  },
  {
    kinds: ['chat'],
    field: 'wait',
    from: 'defaults.chat.wait',
    own: (a) => a.wait,
    fallback: (d) => d.defaults.chat.wait,
    order: 'plain',
  },
  {
    kinds: ['chat'],
    field: 'model',
    from: 'defaults.chat.model',
    own: (a) => a.model,
    fallback: (d) => d.defaults.chat.model,
    order: 'plain',
  },
];

/** The same for the task envelope. */
const TASK_EFFECTIVE: readonly Omit<Effective, 'kinds'>[] = [
  {
    field: 'budget.max_usd',
    own: (t) => budgetOf(t, 'max_usd'),
    fallback: () => undefined,
    order: 'cap',
  },
  {
    field: 'timeout',
    from: 'defaults.timeout',
    own: (t) => t.timeout,
    fallback: (d, t) => (t.action.kind === 'chat' ? d.defaults.chat.timeout : d.defaults.timeout),
    order: 'plain',
  },
  {
    field: 'retry.attempts',
    from: 'defaults.retry.attempts',
    own: (t) => (isRecord(t.retry) ? t.retry.attempts : undefined),
    fallback: (d) => d.defaults.retry.attempts,
    order: 'plain',
  },
];

/** Compares one effective setting; `at` is the action's path in the task. */
function compareEffective(
  row: Omit<Effective, 'kinds'>,
  at: string,
  o: { own: Values; task: TaskConfig; d: AgentFileConfig },
  n: { own: Values; task: TaskConfig; d: AgentFileConfig },
): ChangeDraft[] {
  const before = row.own(o.own) ?? row.fallback(o.d, o.task);
  const after = row.own(n.own) ?? row.fallback(n.d, n.task);
  if (canonical(before) === canonical(after)) {
    return [];
  }
  const source =
    row.from !== undefined && row.own(n.own) === undefined ? ` (from ${row.from})` : '';
  const path = at === '' ? row.field : `${at}.${row.field}`;
  if (row.order === 'sandbox') {
    return compareSandbox(
      path,
      before as SandboxLike,
      after as SandboxLike,
      source,
      'task.sandbox',
    );
  }
  const kind = row.order === 'cap' ? 'task.limit' : 'task.setting';
  return [
    {
      level: row.order === 'cap' ? capLevel(before, after) : 'changed',
      kind,
      path,
      message: `${path}: ${row.order === 'cap' && before === undefined ? 'none' : show(before)} → ${row.order === 'cap' && after === undefined ? 'none' : show(after)}${source}`,
    },
  ];
}

/** A `bash_allow` entry is covered by an older one that it equals or extends by a word. */
function commandCovered(entry: string, by: readonly string[]): boolean {
  return by.some((b) => entry === b || entry.startsWith(`${b} `));
}

/** What an `agent` action's allowlists open or close. */
function compareAgentAllow(at: string, o: Values, n: Values): ChangeDraft[] {
  const out: ChangeDraft[] = [];
  const push = (level: ChangeLevel, message: string, items?: string[]): void => {
    out.push({
      level,
      kind: 'task.allowlist',
      path: at,
      message: `${at}: ${message}`,
      ...(items === undefined ? {} : { items }),
    });
  };
  const strings = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  const toolsO = strings(o.tools);
  const toolsN = strings(n.tools);
  const toolsAdded = toolsN.filter((t) => !toolsO.includes(t));
  const toolsRemoved = toolsO.filter((t) => !toolsN.includes(t));
  if (toolsAdded.length > 0) {
    push('widened', `the agent may now use the tool kinds ${quoteList(toolsAdded)}`, toolsAdded);
  }
  if (toolsRemoved.length > 0) {
    push('narrowed', `the agent may no longer use ${quoteList(toolsRemoved)}`, toolsRemoved);
  }
  const bashO = strings(o.bash_allow);
  const bashN = strings(n.bash_allow);
  const bashAdded = bashN.filter((c) => !commandCovered(c, bashO));
  const bashRemoved = bashO.filter((c) => !commandCovered(c, bashN));
  if (bashAdded.length > 0) {
    push('widened', `the agent may now run the commands ${quoteList(bashAdded)}`, bashAdded);
  }
  if (bashRemoved.length > 0) {
    push('narrowed', `the agent may no longer run ${quoteList(bashRemoved)}`, bashRemoved);
  }
  const grants = (v: unknown): Map<string, string[]> =>
    new Map(
      (Array.isArray(v) ? v : []).flatMap((g: unknown) =>
        isRecord(g) && typeof g.connector === 'string' ? [[g.connector, strings(g.ops)]] : [],
      ),
    );
  const gO = grants(o.mcp_servers);
  const gN = grants(n.mcp_servers);
  for (const [connector, ops] of [...gN].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const before = gO.get(connector);
    const opsText = ops.length === 0 ? 'every op' : `the ops ${quoteList(ops)}`;
    if (before === undefined) {
      push('widened', `the agent may now call ${opsText} of connector ${quote(connector)}`, [
        connector,
      ]);
    } else if (before.length > 0 && ops.length === 0) {
      push('widened', `the agent may now call every op of connector ${quote(connector)}`, [
        connector,
      ]);
    } else if (before.length > 0) {
      const added = ops.filter((x) => !before.includes(x));
      if (added.length > 0) {
        push(
          'widened',
          `the agent may now call ${quoteList(added)} of connector ${quote(connector)}`,
          added,
        );
      }
      const removed = before.filter((x) => !ops.includes(x));
      if (removed.length > 0) {
        push(
          'narrowed',
          `the agent may no longer call ${quoteList(removed)} of connector ${quote(connector)}`,
          removed,
        );
      }
    } else if (ops.length > 0) {
      push(
        'narrowed',
        `the agent may call only ${quoteList(ops)} of connector ${quote(connector)}`,
        ops,
      );
    }
  }
  for (const connector of [...gO.keys()].filter((c) => !gN.has(c)).sort()) {
    push('narrowed', `the agent may no longer call connector ${quote(connector)}`, [connector]);
  }
  if (o.unasked_execute !== n.unasked_execute) {
    push(
      n.unasked_execute === 'sandboxed' ? 'widened' : 'narrowed',
      `unasked_execute ${show(o.unasked_execute)} → ${show(n.unasked_execute)}`,
    );
  }
  const gates = (v: unknown): string[] => (Array.isArray(v) ? v.map(canonical) : []);
  const postO = gates(o.post);
  const postN = gates(n.post);
  const gone = postO.filter((g) => !postN.includes(g)).length;
  const added = postN.filter((g) => !postO.includes(g)).length;
  if (gone > 0) {
    push('widened', `${String(gone)} post gate(s) removed or changed`);
  }
  if (added > 0) {
    push('narrowed', `${String(added)} post gate(s) added or changed`);
  }
  return out;
}

/** A short, safe description of a task: its trigger and what each step runs. */
function describeTask(task: TaskConfig, d: AgentFileConfig): string {
  const t = task.trigger;
  const trigger =
    t.kind === 'cron'
      ? `cron ${quote(t.schedule)}`
      : t.kind === 'event'
        ? `event ${quoteList(t.type_any ?? (t.type === undefined ? [] : [t.type]))}`
        : 'manual';
  const steps = taskActions(task, 'action')
    .filter(({ action }) => action.kind !== 'sequence')
    .map(({ action: a }) => {
      switch (a.kind) {
        case 'shell':
          return `shell (sandbox ${(a.sandbox ?? d.defaults.sandbox).backend})`;
        case 'agent':
          return `agent on ${quote(a.connector ?? d.defaults.agent.connector ?? '')} (tools ${quoteList(a.tools)}${a.bash_allow.length > 0 ? `; bash_allow ${quoteList(a.bash_allow)}` : ''}${a.mcp_servers.length > 0 ? `; mcp_servers ${quoteList(a.mcp_servers.map((g) => g.connector))}` : ''})`;
        case 'connector':
          return `connector ${quote(a.connector)} op ${quote(a.op)}`;
        case 'chat':
          return `chat on ${quote(a.connector)}`;
        case 'wait':
          return `wait for ${quote(a.for.type)}`;
        default:
          return a.kind;
      }
    });
  return `trigger ${trigger}; runs ${steps.join(', ')}${task.chat === false ? '; chat: false' : ''}`;
}

/** Each secret name and who references it: tasks, connectors, providers. */
function secretRefs(tree: ConfigTree): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const add = (names: readonly string[], who: string): void => {
    for (const s of names) {
      const set = out.get(s) ?? new Set<string>();
      set.add(who);
      out.set(s, set);
    }
  };
  for (const t of tree.tasks) {
    add(collectTemplateRefs(t.action).secrets, `task ${quote(t.name)}`);
  }
  for (const c of tree.connectors) {
    add(
      collectTemplateRefs({ config: c.config, env: c.env }).secrets,
      `connector ${quote(c.name)}`,
    );
  }
  for (const [name, p] of Object.entries(tree.agent.providers)) {
    add(
      collectTemplateRefs({ api_key: p.api_key, headers: p.headers }).secrets,
      `provider ${quote(name)}`,
    );
  }
  return out;
}

/** Settings of agent.yaml where more, or none, is wider. */
const AGENT_CAPS = new Set([
  'budgets.daily_usd',
  'limits.max_event_depth',
  'limits.max_runs_per_chain',
  'defaults.agent.max_tool_calls',
  'defaults.agent.budget.max_usd',
  'defaults.chat.max_tool_calls',
  'defaults.chat.budget.max_usd',
  'defaults.chat.budget.daily_usd',
]);

const LOOPBACK = /^(127\.\d+\.\d+\.\d+|::1|localhost)$/;

function compareAgentFile(o: ConfigTree, n: ConfigTree): ChangeDraft[] {
  const strip = (raw: AgentFileConfig, tree: ConfigTree): Values => {
    const { tasks: _t, connectors: _c, ...rest } = normalizer(tree)(raw);
    return rest;
  };
  const leaves = diffLeaves(
    strip(o.raw, o),
    strip(n.raw, n),
    (p) => p === 'defaults.sandbox' || p === 'metrics.listen',
  );
  const out: ChangeDraft[] = [];
  for (const leaf of leaves) {
    const path = configPath(leaf.segs);
    if (path === 'defaults.sandbox') {
      out.push(
        ...compareSandbox(
          path,
          leaf.old as SandboxLike,
          leaf.new as SandboxLike,
          '',
          'agent.sandbox',
        ),
      );
      continue;
    }
    if (path === 'metrics.listen') {
      const fmt = (v: unknown): string =>
        isRecord(v) ? quote(`${String(v.host)}:${String(v.port)}`) : 'unset';
      const exposed = (v: unknown): boolean => isRecord(v) && !LOOPBACK.test(String(v.host));
      out.push({
        level: exposed(leaf.new) && !exposed(leaf.old) ? 'widened' : 'changed',
        kind: 'agent.setting',
        path,
        message: `${path}: ${fmt(leaf.old)} → ${fmt(leaf.new)}`,
      });
      continue;
    }
    const hidden = hiddenValue(leaf.segs, leaf.old, leaf.new);
    const cap = AGENT_CAPS.has(path);
    const none = (v: unknown): string => (cap && v === undefined ? 'none' : show(v, hidden));
    out.push({
      level: cap ? capLevel(leaf.old, leaf.new) : 'changed',
      kind: cap ? 'agent.limit' : 'agent.setting',
      path,
      message: `${path}: ${none(leaf.old)} → ${none(leaf.new)}`,
    });
  }
  return out;
}

/** The `ops` a stdio connector serves: `*` for every op its server lists. */
function opsOf(c: ConnectorConfig): string[] {
  return c.transport !== 'stdio' ? [] : c.ops.length === 0 ? ['*'] : [...c.ops].sort();
}

function describeConnector(c: ConnectorConfig): string {
  const runs =
    c.builtin !== undefined
      ? `built-in ${quote(c.builtin)}`
      : `runs ${quote(c.exec?.[0] ?? '')}${c.managed_by === 'systemd' ? ' in its own systemd unit' : ''}`;
  const ops =
    c.transport === 'stdio'
      ? `; ops ${c.ops.length === 0 ? 'every op its server lists' : quoteList(c.ops)}`
      : '';
  const sandbox = c.transport === 'acp' ? `; sandbox ${c.sandbox?.backend ?? 'none'}` : '';
  return `added: transport ${c.transport}, ${runs}${ops}${sandbox}`;
}

function compareConnectors(
  o: ConfigTree,
  n: ConfigTree,
  report: ConfigComparison['connectors'],
): ConfigChange[] {
  const out: ConfigChange[] = [];
  const byName = (tree: ConfigTree): Map<string, Values> =>
    new Map(
      tree.connectors.map((c) => {
        const { file: _f, ...rest } = normalizer(tree)(c);
        return [c.name, rest];
      }),
    );
  const before = byName(o);
  const after = byName(n);
  const configs = (tree: ConfigTree): Map<string, ConnectorConfig> =>
    new Map(tree.connectors.map((c) => [c.name, c]));
  const cO = configs(o);
  const cN = configs(n);
  const put = (name: string, d: ChangeDraft): void => {
    out.push({ ...d, section: 'connectors', subject: `connector ${quote(name)}`, connector: name });
  };
  for (const name of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const a = before.get(name);
    const b = after.get(name);
    const ca = cO.get(name);
    const cb = cN.get(name);
    if (a === undefined && cb !== undefined) {
      report.added.push(name);
      put(name, { level: 'changed', kind: 'connector.added', message: describeConnector(cb) });
      continue;
    }
    if (b === undefined || ca === undefined || cb === undefined) {
      report.removed.push(name);
      put(name, { level: 'changed', kind: 'connector.removed', message: 'removed' });
      continue;
    }
    const paths = diffPaths(a, b, 2);
    if (paths.length === 0) {
      continue;
    }
    report.changed.push(name);
    put(name, {
      level: 'changed',
      kind: 'connector.changed',
      message: `changed: ${pathList(paths)}`,
    });
    const opsA = opsOf(ca);
    const opsB = opsOf(cb);
    if (canonical(opsA) !== canonical(opsB)) {
      if (opsB.includes('*')) {
        put(name, {
          level: 'widened',
          kind: 'connector.ops',
          message: 'now serves every op its server lists',
        });
      } else if (opsA.includes('*')) {
        put(name, {
          level: 'narrowed',
          kind: 'connector.ops',
          message: `now serves only ${quoteList(opsB)}`,
        });
      } else {
        const added = opsB.filter((x) => !opsA.includes(x));
        const removed = opsA.filter((x) => !opsB.includes(x));
        if (added.length > 0) {
          put(name, {
            level: 'widened',
            kind: 'connector.ops',
            message: `now serves ${quoteList(added)}`,
            items: added,
          });
        }
        if (removed.length > 0) {
          put(name, {
            level: 'narrowed',
            kind: 'connector.ops',
            message: `no longer serves ${quoteList(removed)}`,
            items: removed,
          });
        }
      }
    }
    const none: SandboxLike = { backend: 'none', extra_args: [], ro_binds: [], rw_binds: [] };
    const sa = normalizer(o)(ca.sandbox ?? none) as SandboxLike;
    const sb = normalizer(n)(cb.sandbox ?? none) as SandboxLike;
    for (const d of compareSandbox('sandbox', sa, sb, '', 'connector.sandbox')) {
      put(name, d);
    }
  }
  return out;
}

/** How an inventory entry compares: equal keys mean equal entries. */
function entryKey(e: TreeEntry | undefined): string {
  if (e === undefined) {
    return '';
  }
  switch (e.kind) {
    case 'file':
      return `file:${e.hash ?? `size ${String(e.size)}`}`;
    case 'symlink':
      return `symlink:${e.target}`;
    case 'other':
      return 'other';
  }
}

function describeEntry(e: TreeEntry): string {
  return e.kind === 'symlink'
    ? `a symlink to ${quote(e.target)}`
    : e.kind === 'other'
      ? 'a special file'
      : 'a file';
}

/** Changes to files the configuration refers to, files it does not, and symlinks. */
function compareFiles(
  o: ConfigTree,
  n: ConfigTree,
  invO: TreeInventory,
  invN: TreeInventory,
): ConfigChange[] {
  const out: ConfigChange[] = [];
  const put = (file: string, d: ChangeDraft, section: ChangeSection = 'files'): void => {
    out.push({ ...d, section, subject: `file ${quote(file)}`, file });
  };
  const under = (rel: string, dir: string): boolean =>
    rel === dir || rel.startsWith(`${dir}${sep}`);
  const refsOf = (tree: ConfigTree): TreeReference[] => tree.references;
  const classified = (rel: string): boolean =>
    o.configFiles.has(rel) ||
    n.configFiles.has(rel) ||
    [...refsOf(o), ...refsOf(n)].some((r) => r.rel !== undefined && under(rel, r.rel));
  // Files the configuration refers to, grouped by path.
  const byRel = new Map<string, TreeReference[]>();
  for (const r of n.references) {
    if (r.rel !== undefined) {
      byRel.set(r.rel, [...(byRel.get(r.rel) ?? []), r]);
    }
  }
  for (const [rel, refs] of [...byRel].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const who = [...new Set(refs.map((r) => `${r.kind} of task ${quote(r.task)}`))].join(', ');
    const keys = (inv: TreeInventory): Map<string, string> =>
      new Map([...inv.entries].filter(([p]) => under(p, rel)).map(([p, e]) => [p, entryKey(e)]));
    const a = keys(invO);
    const b = keys(invN);
    const differing = [...new Set([...a.keys(), ...b.keys()])]
      .filter((p) => a.get(p) !== b.get(p))
      .sort();
    if (differing.length === 0) {
      continue;
    }
    const isDir = refs.some((r) => r.kind === 'skill');
    const message = isDir
      ? `changed: ${quoteList(differing.map((p) => p.slice(rel.length + 1)))} (${who})`
      : `${a.size === 0 ? 'added' : 'changed'} (${who})`;
    put(rel, { level: 'changed', kind: 'file.referenced', message });
  }
  // References that leave the tree: never compared.
  const norm = normalizer(o);
  const normN = normalizer(n);
  for (const r of n.references.filter((x) => x.rel === undefined)) {
    const same = o.references.some(
      (x) => x.rel === undefined && x.linkOut === r.linkOut && norm(x.path) === normN(r.path),
    );
    // A symlink that is itself the referenced path is reported with its target below.
    const lexRel = relative(isInsideDir(n.root, r.path) ? n.root : n.realRoot, r.path);
    const ownLink = invN.entries.get(lexRel);
    if (same || (r.linkOut && ownLink?.kind === 'symlink')) {
      continue;
    }
    put(
      r.linkOut ? lexRel : normN(r.path),
      r.linkOut
        ? {
            level: 'widened',
            kind: 'tree.link_out',
            message: `leads out of the tree through a symlink: not followed, not compared (${r.kind} of task ${quote(r.task)})`,
          }
        : {
            level: 'changed',
            kind: 'file.outside',
            message: `lies outside the tree: not compared (${r.kind} of task ${quote(r.task)})`,
          },
      'tree',
    );
  }
  // Every other entry of either tree.
  for (const rel of [...new Set([...invO.entries.keys(), ...invN.entries.keys()])].sort()) {
    const a = invO.entries.get(rel);
    const b = invN.entries.get(rel);
    if (entryKey(a) === entryKey(b)) {
      continue;
    }
    if (b?.kind === 'symlink' && b.out) {
      put(
        rel,
        {
          level: 'widened',
          kind: 'tree.link_out',
          message: `${a === undefined ? 'added' : 'now'}: a symlink to ${quote(b.target)}, which leads out of the tree: not followed`,
        },
        'tree',
      );
      continue;
    }
    if (classified(rel)) {
      continue;
    }
    const [what, entry] =
      a === undefined ? ['added', b] : b === undefined ? ['removed', a] : ['changed', b];
    put(rel, {
      level: 'changed',
      kind: 'file.other',
      message: `${what}: ${entry === undefined ? 'nothing' : describeEntry(entry)} the configuration does not refer to`,
    });
  }
  if (invO.truncated || invN.truncated) {
    out.push({
      level: 'changed',
      section: 'tree',
      kind: 'tree.limit',
      subject: 'tree',
      message: `more than ${String(TREE_ENTRY_LIMIT)} entries: the rest of the files are not compared`,
    });
  }
  return out;
}

/**
 * Compares two loaded trees. Tasks are matched by name and connectors by name, so moving a
 * task to another file, or a manifest inline, changes nothing; paths are compared with each
 * tree's own directory replaced, so two copies of one tree in different places are equal.
 */
export function compareConfigTrees(o: ConfigTree, n: ConfigTree): ConfigComparison {
  const report: ConfigComparison = {
    changed: false,
    counts: { widened: 0, changed: 0, narrowed: 0 },
    changes: [],
    tasks: { added: [], removed: [], changed: [] },
    connectors: { added: [], removed: [], changed: [] },
    secrets: { added: [], removed: [] },
    not_compared: [],
  };
  const changes: ConfigChange[] = [];
  const oldTasks = new Map(o.tasks.map((t) => [t.name, t]));
  const newTasks = new Map(n.tasks.map((t) => [t.name, t]));
  const normO = normalizer(o);
  const normN = normalizer(n);
  const putTask = (name: string, d: ChangeDraft, section: ChangeSection = 'tasks'): void => {
    changes.push({ ...d, section, subject: `task ${quote(name)}`, task: name });
  };
  for (const name of [...new Set([...oldTasks.keys(), ...newTasks.keys()])].sort()) {
    const a = oldTasks.get(name);
    const b = newTasks.get(name);
    if (a === undefined && b !== undefined) {
      report.tasks.added.push(name);
      putTask(name, {
        level: 'changed',
        kind: 'task.added',
        message: `added: ${describeTask(b, n.raw)}`,
      });
      continue;
    }
    if (b === undefined || a === undefined) {
      report.tasks.removed.push(name);
      putTask(name, { level: 'changed', kind: 'task.removed', message: 'removed' });
      continue;
    }
    const paths = diffPaths(normO(a), normN(b), 4);
    if (paths.length > 0) {
      report.tasks.changed.push(name);
      putTask(name, {
        level: 'changed',
        kind: 'task.changed',
        message: `changed: ${pathList(paths)}`,
      });
    }
    for (const d of [...compareVeto(a, b), ...compareTapOnly(a, b)]) {
      putTask(name, d, 'chat');
    }
    for (const row of TASK_EFFECTIVE) {
      for (const d of compareEffective(
        row,
        '',
        { own: a, task: a, d: o.raw },
        { own: b, task: b, d: n.raw },
      )) {
        putTask(name, d);
      }
    }
    const actionsO = new Map(taskActions(a, 'action').map((x) => [x.at, x.action]));
    for (const { action: actB, at } of taskActions(b, 'action')) {
      const actA = actionsO.get(at);
      if (actA?.kind !== actB.kind) {
        continue;
      }
      const ownA = normO(actA) as unknown as Values;
      const ownB = normN(actB) as unknown as Values;
      for (const row of EFFECTIVE.filter((r) => r.kinds.includes(actB.kind))) {
        for (const d of compareEffective(
          row,
          at,
          { own: ownA, task: a, d: normO(o.raw) },
          { own: ownB, task: b, d: normN(n.raw) },
        )) {
          putTask(name, d);
        }
      }
      if (actB.kind === 'agent') {
        for (const d of compareAgentAllow(at, ownA, ownB)) {
          putTask(name, d);
        }
      }
    }
  }
  // Chat, by effect, for every task that is a chat task in either tree.
  const sideO = chatSide(o.tasks);
  const sideN = chatSide(n.tasks);
  const chatNames = [...oldTasks.values(), ...newTasks.values()]
    .filter((t) => t.action.kind === 'chat')
    .map((t) => t.name);
  for (const name of [...new Set(chatNames)].sort()) {
    for (const d of compareChatTask(name, sideO, sideN)) {
      changes.push({ ...d, section: 'chat', subject: `chat task ${quote(name)}`, task: name });
    }
  }
  // Secrets, by name and by who reads them.
  const refsO = secretRefs(o);
  const refsN = secretRefs(n);
  for (const s of [...new Set([...refsO.keys(), ...refsN.keys()])].sort()) {
    const before = refsO.get(s) ?? new Set<string>();
    const after = refsN.get(s) ?? new Set<string>();
    const gained = [...after].filter((x) => !before.has(x)).sort();
    const lost = [...before].filter((x) => !after.has(x)).sort();
    const subject = `secret ${quote(s)}`;
    if (before.size === 0) {
      report.secrets.added.push(s);
    }
    if (after.size === 0) {
      report.secrets.removed.push(s);
    }
    if (gained.length > 0) {
      changes.push({
        level: 'widened',
        section: 'secrets',
        kind: 'secret.reference',
        subject,
        secret: s,
        message: `${before.size === 0 ? 'newly referenced, by' : 'now also reaches'} ${gained.join(', ')}`,
      });
    }
    if (lost.length > 0) {
      changes.push({
        level: 'narrowed',
        section: 'secrets',
        kind: 'secret.reference',
        subject,
        secret: s,
        message: `${after.size === 0 ? 'no longer referenced; was used by' : 'no longer reaches'} ${lost.join(', ')}`,
      });
    }
  }
  for (const d of compareAgentFile(o, n)) {
    changes.push({ ...d, section: 'agent', subject: 'agent.yaml' });
  }
  changes.push(...compareConnectors(o, n, report.connectors));
  const excluded = new Map([...o.excluded, ...n.excluded]);
  const skip = new Set(excluded.keys());
  const invO = inventoryTree(o.realRoot, skip);
  const invN = inventoryTree(n.realRoot, skip);
  changes.push(...compareFiles(o, n, invO, invN));
  for (const [file, reason] of [...excluded].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const exists = (root: string): boolean => {
      try {
        lstatSync(join(root, file));
        return true;
      } catch {
        return false;
      }
    };
    if (exists(o.realRoot) || exists(n.realRoot)) {
      report.not_compared.push({ file, reason });
    }
  }
  report.changes = sortChanges(changes);
  for (const level of CHANGE_LEVELS) {
    report.counts[level] = report.changes.filter((c) => c.level === level).length;
  }
  report.changed = report.changes.length > 0;
  return report;
}
