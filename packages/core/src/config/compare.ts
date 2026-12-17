/**
 * `oa diff` (docs/internal/config.md, "Comparing two configurations"): what changed between
 * two valid configuration trees, by effect, for a person who approves a change somebody
 * else (often an agent) wrote. A task is compared by what it can do (`compare-facts.ts`),
 * not by where its steps sit; a value that may be a secret is masked (`compare-mask.ts`);
 * every file the configuration refers to is compared by the content the daemon would read,
 * or named as not compared.
 */
import { lstatSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';

import type { AgentFileConfig } from './agent.js';
import { triggerTypes, typePatternsOverlap } from '../actions/chat-allow.js';
import { chatReach, chatSide, compareChatTask, compareVeto, startable } from './compare-chat.js';
import {
  compareFacts,
  profileTask,
  READING_FIELDS,
  type Fact,
  type StepRest,
  type TaskProfile,
} from './compare-facts.js';
import {
  canonical,
  capLevel,
  CHANGE_LEVELS,
  configPath,
  LIST_ITEMS,
  quote,
  quoteList,
  quoteLong,
  show,
  showCap,
  sortChanges,
  type ChangeDraft,
  type ChangeLevel,
  type ChangeSection,
  type ConfigChange,
} from './compare-format.js';
import { maskArgv, maskDeep, maskValue, secretName } from './compare-mask.js';
import {
  hashRegularFile,
  inventoryTree,
  isInsideDir,
  normalizer,
  TREE_ENTRY_LIMIT,
  underRel,
  type ConfigTree,
  type RuntimePath,
  type TreeEntry,
  type TreeInventory,
  type TreeReference,
} from './compare-tree.js';
import type { ConnectorConfig } from './connector.js';
import { collectTemplateRefs } from '../expr/template.js';
import type { TaskConfig } from './schema.js';

/** What `compareConfigTrees` returns; `oa diff --json` prints it. */
export interface ConfigComparison {
  changed: boolean;
  counts: Record<ChangeLevel, number>;
  /** In output order: widened, changed (those that need reading first), narrowed. */
  changes: ConfigChange[];
  tasks: { added: string[]; removed: string[]; changed: string[] };
  connectors: { added: string[]; removed: string[]; changed: string[] };
  /** Secret names referenced in one tree and not the other, never their values. */
  secrets: { added: string[]; removed: string[] };
  /**
   * What was not compared, and why: the secrets file, the database, a reference outside the
   * tree. `tree` says which side when only one has it.
   */
  not_compared: { file: string; reason: string; tree?: 'old' | 'new' }[];
}

type Values = Record<string, unknown>;

/** The prefix every secret variable of the `env` backend starts with, by default. */
const DEFAULT_SECRET_PREFIX = 'OA_SECRET_';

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

/** A value under `segs`, masked: under a credential-named key a literal is hidden. */
function showMasked(segs: readonly (string | number)[], v: unknown): string {
  const named = segs.some((x) => typeof x === 'string' && secretName(x));
  return show(typeof v === 'string' && named ? maskValue(v) : maskDeep(v));
}

interface SandboxLike {
  backend: 'none' | 'bwrap';
  extra_args: string[];
  ro_binds: string[];
  rw_binds: string[];
  network?: { allow: string[] } | undefined;
}

/** An argument list for a message, masked: `none` when empty. */
function argsText(args: readonly string[]): string {
  return args.length === 0 ? 'none' : quoteLong(maskArgv(args).join(' '));
}

/** What a sandbox change opens or closes; `at` prefixes each message. */
function compareSandbox(at: string, o: SandboxLike, n: SandboxLike, kind: string): ChangeDraft[] {
  const out: ChangeDraft[] = [];
  const add = (level: ChangeLevel, message: string, items?: string[]): void => {
    out.push({
      level,
      kind,
      path: at,
      message: `${at}: ${message}`,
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
  const lists: ['rw_binds' | 'ro_binds', string][] = [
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
    // Arguments to bwrap itself can undo any other setting: every change widens.
    add('widened', `extra_args ${argsText(o.extra_args)} → ${argsText(n.extra_args)}`);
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

/** A setting of the task envelope whose effective value (its own, else the default) is compared. */
interface Envelope {
  field: string;
  from?: string;
  own(t: Values): unknown;
  fallback(d: AgentFileConfig, task: TaskConfig): unknown;
  cap: boolean;
}

const budgetOf = (a: Values, key: string): unknown =>
  isRecord(a.budget) ? a.budget[key] : undefined;

const TASK_ENVELOPE: readonly Envelope[] = [
  {
    field: 'budget.max_usd',
    own: (t) => budgetOf(t, 'max_usd'),
    fallback: () => undefined,
    cap: true,
  },
  {
    field: 'timeout',
    from: 'defaults.timeout',
    own: (t) => t.timeout,
    fallback: (d, t) => (t.action.kind === 'chat' ? d.defaults.chat.timeout : d.defaults.timeout),
    cap: false,
  },
  {
    field: 'retry.attempts',
    from: 'defaults.retry.attempts',
    own: (t) => (isRecord(t.retry) ? t.retry.attempts : undefined),
    fallback: (d) => d.defaults.retry.attempts,
    cap: false,
  },
];

/** The fields of a task the facts, the envelope and the chat rows cover. */
const TASK_COVERED = new Set(['name', 'action', 'trigger', 'budget', 'timeout', 'retry', 'chat']);

/** Task fields whose change is routing or templating a person must read. */
const TASK_READING = /^(emit|state_updates)\b/;

/** A fact change as a message. */
function factMessage(gained: boolean, f: Fact, was: Fact | undefined): string {
  const head =
    was !== undefined
      ? `now ${f.text} (was: ${was.text})`
      : `${gained ? 'now' : 'no longer'} ${f.text}`;
  return f.reading === true && gained ? `${head}; needs reading` : head;
}

/** Steps whose rest differs, paired by kind: a changed step, or one added or removed. */
/** `a shell step`, `an agent step`. */
function stepNoun(kind: string): string {
  return `${/^[aeiou]/.test(kind) ? 'an' : 'a'} ${kind} step`;
}

function compareRests(before: readonly StepRest[], after: readonly StepRest[]): ChangeDraft[] {
  const left = [...before];
  const gained: StepRest[] = [];
  for (const r of after) {
    const i = left.findIndex((x) => x.key === r.key);
    if (i === -1) {
      gained.push(r);
    } else {
      left.splice(i, 1);
    }
  }
  const out: ChangeDraft[] = [];
  for (const g of gained) {
    const i =
      left.findIndex((l) => l.kind === g.kind && l.at === g.at) === -1
        ? left.findIndex((l) => l.kind === g.kind)
        : left.findIndex((l) => l.kind === g.kind && l.at === g.at);
    const was = i === -1 ? undefined : left.splice(i, 1)[0];
    if (was === undefined) {
      const reading = g.kind !== 'wait';
      out.push({
        level: 'changed',
        kind: 'task.step',
        path: g.at,
        ...(reading ? { needs_reading: true as const } : {}),
        message: `${g.at}: ${stepNoun(g.kind)} added${reading ? ', needs reading' : ''}: ${g.text}`,
      });
      continue;
    }
    const fields = [...new Set([...Object.keys(was.fields), ...Object.keys(g.fields)])]
      .filter((k) => canonical(was.fields[k]) !== canonical(g.fields[k]))
      .sort();
    const reading = fields.some((f) => READING_FIELDS.has(f));
    const details = fields.map((f) => {
      const a = was.fields[f];
      const b = g.fields[f];
      const scalar = (v: unknown): boolean =>
        v === undefined || typeof v === 'number' || typeof v === 'boolean' || typeof v === 'string';
      return !READING_FIELDS.has(f) && !secretName(f) && scalar(a) && scalar(b)
        ? `${f} ${show(maskDeep(a))} → ${show(maskDeep(b))}`
        : f;
    });
    out.push({
      level: 'changed',
      kind: 'task.step',
      path: g.at,
      ...(reading ? { needs_reading: true as const } : {}),
      message: `${g.at}: ${stepNoun(g.kind)} changed: ${details.join(', ')}${reading ? '; needs reading' : ''}: ${g.text}`,
    });
  }
  for (const l of left) {
    out.push({
      level: 'changed',
      kind: 'task.step',
      path: l.at,
      message: `${l.at}: ${stepNoun(l.kind)} removed: ${l.text}`,
    });
  }
  return out;
}

/** What the chat connector publishes for what people write and tap. */
const CHAT_EVENT_TYPES = ['chat.message', 'chat.reply'];

/** Who can start task `name` from chat in a tree, in words; "chat cannot start it" otherwise. */
function chatReachOf(name: string, tree: ConfigTree, defaults: Values): string {
  const side = chatSide(tree.tasks, defaults);
  const ways: string[] = [];
  const task = side.byName.get(name);
  if (task === undefined || task.chat === false) {
    return 'chat cannot start it (chat: false)';
  }
  // The chat connector publishes every message in an allowed chat as one of these.
  if (triggerTypes(task).some((p) => CHAT_EVENT_TYPES.some((t) => typePatternsOverlap(p, t)))) {
    ways.push('a message in a chat can start it');
  }
  for (const t of tree.tasks) {
    if (t.action.kind !== 'chat') {
      continue;
    }
    if (startable(t.action, side).includes(name)) {
      ways.push(`chat task ${quote(t.name)} can start it with run_task`);
    }
    const reach = chatReach(t, side);
    if (reach.runs.includes(name)) {
      ways.push(`events chat task ${quote(t.name)} causes can start it`);
    }
    if (reach.waits.includes(name)) {
      ways.push(`events chat task ${quote(t.name)} causes can end its waits`);
    }
  }
  return ways.length > 0 ? ways.join('; ') : 'chat cannot start it';
}

/** A new task in words: its trigger, everything it can do, what it runs, and whether chat can start it. */
function describeNewTask(
  task: TaskConfig,
  p: TaskProfile,
  tree: ConfigTree,
  defaults: Values,
): string {
  const t = task.trigger;
  const trigger =
    t.kind === 'cron'
      ? `cron ${quote(t.schedule)}`
      : t.kind === 'event'
        ? `event ${quoteList(t.type_any ?? (t.type === undefined ? [] : [t.type]))}${t.filter === undefined ? '' : ` filtered by ${quoteLong(t.filter)}`}`
        : 'manual';
  const can = p.facts.filter((f) => f.kind !== 'task.trigger').map((f) => f.text);
  const runs = p.rests.map((r) => r.text);
  return [`trigger ${trigger}`, ...can, ...runs, chatReachOf(task.name, tree, defaults)].join('; ');
}

/** Each secret name and where it goes: a task's step, a connector, a provider. */
function secretRefs(
  tree: ConfigTree,
  profiles: ReadonlyMap<string, TaskProfile>,
): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const add = (names: readonly string[], who: string): void => {
    for (const s of names) {
      const set = out.get(s) ?? new Set<string>();
      set.add(who);
      out.set(s, set);
    }
  };
  for (const [name, p] of profiles) {
    for (const s of p.secrets) {
      add([s.name], `task ${quote(name)} (${s.dest})`);
    }
  }
  for (const c of tree.connectors) {
    add(
      collectTemplateRefs({ config: c.config, env: c.env, exec: c.exec }).secrets,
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

/** A record as `key value, …`, each value masked; anything else as `show` does. */
function fieldsText(v: unknown): string {
  return isRecord(v)
    ? Object.keys(v)
        .sort()
        .map((k) => `${k} ${showMasked([k], v[k])}`)
        .join(', ')
    : show(v);
}

/** The host of a URL, or undefined. */
function hostOf(v: unknown): string | undefined {
  if (typeof v !== 'string') {
    return undefined;
  }
  try {
    return new URL(v).host;
  } catch {
    return undefined;
  }
}

function compareAgentFile(o: ConfigTree, n: ConfigTree): ChangeDraft[] {
  const strip = (raw: AgentFileConfig, tree: ConfigTree): Values => {
    const { tasks: _t, connectors: _c, ...rest } = normalizer(tree)(raw);
    return rest;
  };
  const leaves = diffLeaves(
    strip(o.raw, o),
    strip(n.raw, n),
    (p) => p === 'defaults.sandbox' || p === 'metrics.listen' || p === 'secrets',
  );
  const out: ChangeDraft[] = [];
  for (const leaf of leaves) {
    const path = configPath(leaf.segs);
    if (path === 'defaults.sandbox') {
      out.push(
        ...compareSandbox(path, leaf.old as SandboxLike, leaf.new as SandboxLike, 'agent.sandbox'),
      );
      continue;
    }
    if (path === 'secrets') {
      // The backend decides where every secret comes from and what is scrubbed from `env`.
      out.push({
        level: 'widened',
        kind: 'agent.secrets',
        path,
        message: `secrets: ${fieldsText(leaf.old)} → ${fieldsText(leaf.new)}: where every secret comes from, and which variables are kept from shell steps and templates`,
      });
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
    if (leaf.segs[0] === 'providers' && leaf.segs[2] === 'base_url') {
      const moved = hostOf(leaf.old) !== hostOf(leaf.new);
      out.push({
        level: moved ? 'widened' : 'changed',
        kind: 'agent.provider',
        path,
        message: `${path}: ${show(maskDeep(leaf.old))} → ${show(maskDeep(leaf.new))}${moved ? `: the API key of provider ${quote(leaf.segs[1])} goes to ${leaf.new === undefined ? "the provider's own host" : quote(hostOf(leaf.new) ?? '')} now` : ''}`,
      });
      continue;
    }
    const cap = AGENT_CAPS.has(path);
    out.push({
      level: cap ? capLevel(leaf.old, leaf.new) : 'changed',
      kind: cap ? 'agent.limit' : 'agent.setting',
      path,
      message: cap
        ? `${path}: ${showCap(leaf.old)} → ${showCap(leaf.new)}`
        : `${path}: ${showMasked(leaf.segs, leaf.old)} → ${showMasked(leaf.segs, leaf.new)}`,
    });
  }
  return out;
}

/** The `ops` a stdio connector serves: `*` for every op its server lists. */
function opsOf(c: ConnectorConfig): string[] {
  return c.transport !== 'stdio' ? [] : c.ops.length === 0 ? ['*'] : [...c.ops].sort();
}

function execText(c: ConnectorConfig): string {
  return c.builtin !== undefined
    ? `built-in ${quote(c.builtin)}`
    : quoteLong(maskArgv(c.exec ?? []).join(' '));
}

function describeConnector(c: ConnectorConfig): string {
  const runs = `runs ${execText(c)}${c.managed_by === 'systemd' ? ' in its own systemd unit' : ''}`;
  const ops =
    c.transport === 'stdio'
      ? `; ops ${c.ops.length === 0 ? 'every op its server lists' : quoteList(c.ops)}`
      : '';
  const sandbox =
    c.transport === 'acp'
      ? `; ${c.sandbox?.backend === 'bwrap' ? 'sandboxed' : 'not sandboxed'}`
      : '';
  const env = Object.keys(c.env)
    .sort()
    .map((k) => `${quote(k)}=${showMasked([k], c.env[k])}`);
  return `added: transport ${c.transport}, ${runs}${ops}${sandbox}${env.length > 0 ? `; env ${env.join(', ')}` : ''}`;
}

/** Who may answer a chat connector's questions and which chats it relays: by id, as sets. */
function compareChatAccess(a: ConnectorConfig, b: ConnectorConfig): ChangeDraft[] {
  const out: ChangeDraft[] = [];
  const ids = (v: unknown): string[] | undefined =>
    Array.isArray(v) ? v.map((x) => (typeof x === 'string' ? x : canonical(x))) : undefined;
  const ap = ids(a.config.approvers);
  const bp = ids(b.config.approvers);
  if (ap !== undefined && bp === undefined) {
    out.push({
      level: 'widened',
      kind: 'connector.access',
      message: 'config.approvers removed: anyone in an allowed chat may answer a question now',
    });
  } else if (ap === undefined && bp?.length === 0) {
    out.push({
      level: 'changed',
      kind: 'connector.access',
      message: 'config.approvers set to an empty list, which the chat connector refuses',
    });
  } else if (ap === undefined && bp !== undefined) {
    out.push({
      level: 'narrowed',
      kind: 'connector.access',
      message: `config.approvers set: only ${quoteList(bp)} may answer a question`,
      items: bp,
    });
  } else if (ap !== undefined && bp !== undefined) {
    const added = bp.filter((x) => !ap.includes(x));
    const removed = ap.filter((x) => !bp.includes(x));
    if (added.length > 0) {
      out.push({
        level: 'widened',
        kind: 'connector.access',
        message: `config.approvers now also ${quoteList(added)}`,
        items: added,
      });
    }
    if (removed.length > 0) {
      out.push({
        level: 'narrowed',
        kind: 'connector.access',
        message: `config.approvers no longer ${quoteList(removed)}`,
        items: removed,
      });
    }
  }
  const ac = ids(a.config.allowed_chat_ids) ?? [];
  const bc = ids(b.config.allowed_chat_ids) ?? [];
  const added = bc.filter((x) => !ac.includes(x));
  const removed = ac.filter((x) => !bc.includes(x));
  if (added.length > 0) {
    out.push({
      level: 'widened',
      kind: 'connector.access',
      message: `config.allowed_chat_ids now also ${quoteList(added)}: their messages reach the daemon`,
      items: added,
    });
  }
  if (removed.length > 0) {
    out.push({
      level: 'narrowed',
      kind: 'connector.access',
      message: `config.allowed_chat_ids no longer ${quoteList(removed)}`,
      items: removed,
    });
  }
  return out;
}

/** Manifest fields compared by their own rules, left out of the `changed:` path list. */
const CONNECTOR_OWN = /^(exec|sandbox|ops|env|config\.(approvers|allowed_chat_ids))\b/;

function compareConnectors(
  o: ConfigTree,
  n: ConfigTree,
  report: ConfigComparison['connectors'],
): ConfigChange[] {
  const out: ConfigChange[] = [];
  const cO = new Map(o.connectors.map((c) => [c.name, normalizer(o)(c)]));
  const cN = new Map(n.connectors.map((c) => [c.name, normalizer(n)(c)]));
  const put = (name: string, d: ChangeDraft): void => {
    out.push({ ...d, section: 'connectors', subject: `connector ${quote(name)}`, connector: name });
  };
  for (const name of [...new Set([...cO.keys(), ...cN.keys()])].sort()) {
    const ca = cO.get(name);
    const cb = cN.get(name);
    if (ca === undefined && cb !== undefined) {
      report.added.push(name);
      put(name, { level: 'widened', kind: 'connector.added', message: describeConnector(cb) });
      continue;
    }
    if (cb === undefined || ca === undefined) {
      report.removed.push(name);
      put(name, { level: 'narrowed', kind: 'connector.removed', message: 'removed' });
      continue;
    }
    const { file: _a, ...a } = ca;
    const { file: _b, ...b } = cb;
    const paths = diffPaths(a, b, 2);
    if (paths.length === 0) {
      continue;
    }
    report.changed.push(name);
    const rest = paths.filter((p) => !CONNECTOR_OWN.test(p));
    if (rest.length > 0) {
      put(name, {
        level: 'changed',
        kind: 'connector.changed',
        message: `changed: ${pathList(rest)}`,
      });
    }
    if (canonical(ca.exec) !== canonical(cb.exec) || ca.builtin !== cb.builtin) {
      put(name, {
        level: 'widened',
        kind: 'connector.exec',
        message: `runs another program: ${execText(ca)} → ${execText(cb)}`,
      });
    }
    if (canonical(ca.env) !== canonical(cb.env)) {
      const keys = [...new Set([...Object.keys(ca.env), ...Object.keys(cb.env)])]
        .filter((k) => ca.env[k] !== cb.env[k])
        .sort();
      put(name, {
        level: 'changed',
        kind: 'connector.env',
        needs_reading: true,
        message: `env changed, needs reading: ${keys.map((k) => `${quote(k)} ${showMasked([k], ca.env[k])} → ${showMasked([k], cb.env[k])}`).join(', ')}`,
        items: keys,
      });
    }
    for (const d of compareChatAccess(ca, cb)) {
      put(name, d);
    }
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
    for (const d of compareSandbox(
      'sandbox',
      ca.sandbox ?? none,
      cb.sandbox ?? none,
      'connector.sandbox',
    )) {
      put(name, d);
    }
  }
  return out;
}

/** How an inventory entry compares: equal keys mean equal entries; an unreadable one never is. */
function entryKey(e: TreeEntry | undefined): string {
  if (e === undefined) {
    return '';
  }
  switch (e.kind) {
    case 'file':
      return `file:${e.hash ?? 'unreadable'}:${e.exec ? 'x' : '-'}`;
    case 'symlink':
      return `symlink:${e.target}`;
    case 'unreadable':
      return 'unreadable';
    case 'other':
      return 'other';
  }
}

function describeEntry(e: TreeEntry): string {
  return e.kind === 'symlink'
    ? `a symlink to ${quote(e.target)}`
    : e.kind === 'other'
      ? 'a special file'
      : e.kind === 'unreadable'
        ? 'a directory that cannot be read'
        : 'a file';
}

/** The runtime path of a tree that is or holds `rel`, if any; `exact` when it is `rel`. */
function runtimeOf(tree: ConfigTree, rel: string): (RuntimePath & { exact: boolean }) | undefined {
  for (const [x, r] of tree.excluded) {
    if (x === '.' || underRel(rel, x)) {
      return { ...r, exact: x === rel };
    }
  }
  return underRel(rel, '.git')
    ? { why: 'the git directory', readable: false, exact: rel === '.git' }
    : undefined;
}

/** What the daemon would read at a path the configuration names, in one tree. */
type ReadState =
  | { state: 'outside'; path: string }
  | { state: 'link-out' }
  | { state: 'runtime'; why: string; exact: boolean }
  | { state: 'missing' }
  | { state: 'unreadable' }
  | { state: 'content'; key: string; exec?: boolean; entries?: Map<string, string> };

/**
 * Reads what a configured path holds in `tree`, following links inside the tree only:
 * a file by its hash and executable bit, a directory (a skill) by its entries. A path in
 * a runtime path that is never opened (the secrets, the database) is not read.
 */
function readState(tree: ConfigTree, written: string): ReadState & { link?: string } {
  const abs = isAbsolute(written)
    ? written.replace(/^<tree>(?=\/|$)/, tree.root)
    : join(tree.root, written);
  if (!isInsideDir(tree.root, abs) && !isInsideDir(tree.realRoot, abs)) {
    return { state: 'outside', path: written };
  }
  let link: string | undefined;
  try {
    if (lstatSync(abs).isSymbolicLink()) {
      link = readlinkSync(abs);
    }
  } catch {
    return { state: 'missing' };
  }
  const withLink = <T extends ReadState>(s: T): T & { link?: string } =>
    link === undefined ? s : { ...s, link };
  let real: string;
  try {
    real = realpathSync(abs);
  } catch {
    return withLink({ state: 'missing' });
  }
  if (!isInsideDir(tree.realRoot, real)) {
    return withLink({ state: 'link-out' });
  }
  const rel = relative(tree.realRoot, real);
  const runtime = runtimeOf(tree, rel);
  if (runtime !== undefined && !runtime.readable) {
    return withLink({ state: 'runtime', why: runtime.why, exact: runtime.exact });
  }
  const st = statSync(real);
  if (st.isDirectory()) {
    const inv = inventoryTree(real, new Set());
    const entries = new Map([...inv.entries].map(([p, e]) => [p, entryKey(e)]));
    if (
      [...inv.entries.values()].some(
        (e) => e.kind === 'unreadable' || (e.kind === 'file' && e.hash === undefined),
      )
    ) {
      return withLink({ state: 'unreadable' });
    }
    return withLink({ state: 'content', key: canonical([...entries]), entries });
  }
  const hash = hashRegularFile(real);
  if (hash === undefined) {
    return withLink({ state: 'unreadable' });
  }
  return withLink({ state: 'content', key: hash, exec: (st.mode & 0o111) !== 0 });
}

function ownerText(r: TreeReference): string {
  return 'task' in r.owner
    ? `${r.kind} of task ${quote(r.owner.task)}`
    : `${r.kind} of connector ${quote(r.owner.connector)}`;
}

/** Changes to the files the configuration refers to, the files it does not, and links. */
function compareFiles(
  o: ConfigTree,
  n: ConfigTree,
  invO: TreeInventory,
  invN: TreeInventory,
  notCompared: ConfigComparison['not_compared'],
): ConfigChange[] {
  const out: ConfigChange[] = [];
  const put = (file: string, d: ChangeDraft, section: ChangeSection = 'files'): void => {
    out.push({ ...d, section, subject: `file ${quote(file)}`, file });
  };
  const keyOf = (tree: ConfigTree, r: TreeReference): string =>
    isAbsolute(r.written) ? normalizer(tree)(r.written) : r.written;
  const refs = new Map<string, { o: TreeReference[]; n: TreeReference[] }>();
  for (const [tree, side] of [
    [o, 'o'],
    [n, 'n'],
  ] as const) {
    for (const r of tree.references) {
      const k = keyOf(tree, r);
      const e = refs.get(k) ?? { o: [], n: [] };
      e[side].push(r);
      refs.set(k, e);
    }
  }
  const classified = new Set<string>();
  for (const [written, { o: ro, n: rn }] of [...refs].sort(([a], [b]) => (a < b ? -1 : 1))) {
    for (const r of [...ro, ...rn]) {
      classified.add(r.written);
      if (r.rel !== undefined) {
        classified.add(r.rel);
      }
    }
    const who = [...new Set((rn.length > 0 ? rn : ro).map(ownerText))].join(', ');
    const a = readState(o, written);
    const b = readState(n, written);
    if (rn.length === 0) {
      continue;
    }
    if (b.state === 'outside') {
      const same = ro.length > 0 && a.state === 'outside';
      if (same) {
        notCompared.push({ file: written, reason: `outside the tree (${who})` });
      } else {
        put(
          written,
          {
            level: 'widened',
            kind: 'tree.outside',
            message: `lies outside the tree: not compared (${who})`,
          },
          'tree',
        );
      }
      continue;
    }
    if (b.state === 'link-out') {
      if (ro.length > 0 && a.state === 'link-out' && a.link === b.link) {
        notCompared.push({
          file: written,
          reason: `leads out of the tree through a symlink (${who})`,
        });
      } else {
        put(
          written,
          {
            level: 'widened',
            kind: 'tree.link_out',
            message: `leads out of the tree through a symlink${b.link === undefined ? '' : ` to ${quote(b.link)}`}: not followed, not compared (${who})`,
          },
          'tree',
        );
      }
      continue;
    }
    if (b.state === 'runtime') {
      put(
        written,
        {
          level: 'widened',
          kind: 'file.runtime',
          message: `${b.exact ? 'is' : 'lies in'} ${b.why}: not read (${who})`,
        },
        'tree',
      );
      continue;
    }
    if (a.state === 'unreadable' || b.state === 'unreadable') {
      put(written, {
        level: 'changed',
        kind: 'file.unreadable',
        message: `cannot be read: not compared (${who})`,
      });
      continue;
    }
    if (b.state !== 'content') {
      continue;
    }
    // A runtime path that agents write now holds what the configuration reads.
    const relN = rn[0]?.rel;
    const runtimeN = relN === undefined ? undefined : runtimeOf(n, relN);
    const relO = ro[0]?.rel ?? relN;
    const runtimeO = relO === undefined ? undefined : runtimeOf(o, relO);
    if (runtimeN !== undefined && runtimeN.why !== runtimeO?.why) {
      put(
        written,
        {
          level: 'widened',
          kind: 'file.runtime',
          message: `lies in ${runtimeN.why}, which agents write (${who})`,
        },
        'tree',
      );
    }
    const linkNote =
      a.link === b.link
        ? ''
        : b.link === undefined
          ? '; no longer a symlink'
          : `; now a symlink to ${quote(b.link)}`;
    if (a.state !== 'content') {
      put(written, {
        level: 'changed',
        kind: 'file.referenced',
        needs_reading: true,
        message: `added, needs reading${linkNote} (${who})`,
      });
    } else if (a.key !== b.key) {
      const inside =
        a.entries !== undefined && b.entries !== undefined
          ? `: ${quoteList(
              [...new Set([...a.entries.keys(), ...b.entries.keys()])]
                .filter((p) => a.entries?.get(p) !== b.entries?.get(p))
                .sort(),
            )}`
          : '';
      put(written, {
        level: 'changed',
        kind: 'file.referenced',
        needs_reading: true,
        message: `content changed${inside}, needs reading${linkNote} (${who})`,
      });
    } else if (linkNote !== '') {
      put(written, {
        level: 'changed',
        kind: 'file.referenced',
        message: `same content${linkNote} (${who})`,
      });
    }
    if (a.state === 'content' && a.exec !== b.exec) {
      put(written, {
        level: 'changed',
        kind: 'file.referenced',
        message: `${b.exec === true ? 'now executable' : 'no longer executable'} (${who})`,
      });
    }
  }
  // Configuration files a runtime path of the new tree now covers.
  for (const rel of [...n.configFiles].sort()) {
    const r = runtimeOf(n, rel);
    if (r !== undefined && r.readable && runtimeOf(o, rel)?.why !== r.why) {
      put(
        rel,
        {
          level: 'widened',
          kind: 'file.runtime',
          message: `lies in ${r.why}, which agents write: configuration`,
        },
        'tree',
      );
    }
  }
  // Every other entry of either tree.
  const isClassified = (rel: string): boolean =>
    o.configFiles.has(rel) ||
    n.configFiles.has(rel) ||
    [...classified].some((c) => !isAbsolute(c) && underRel(rel, c));
  const skipped = (rel: string): boolean =>
    runtimeOf(o, rel) !== undefined || runtimeOf(n, rel) !== undefined;
  // A directory either side cannot list is reported once; what lies below it is not.
  const unlisted = [...invO.entries, ...invN.entries].flatMap(([p, e]) =>
    e.kind === 'unreadable' ? [p] : [],
  );
  for (const rel of [...new Set([...invO.entries.keys(), ...invN.entries.keys()])].sort()) {
    if (skipped(rel) || unlisted.some((d) => d !== rel && underRel(rel, d))) {
      continue;
    }
    const a = invO.entries.get(rel);
    const b = invN.entries.get(rel);
    const unreadable = (e: TreeEntry | undefined): boolean =>
      e?.kind === 'unreadable' || (e?.kind === 'file' && e.hash === undefined);
    if ((unreadable(a) || unreadable(b)) && !isClassified(rel)) {
      put(rel, {
        level: 'changed',
        kind: 'file.unreadable',
        message: 'cannot be read: not compared',
      });
      continue;
    }
    if (entryKey(a) === entryKey(b)) {
      continue;
    }
    if (b?.kind === 'symlink' && b.out && !isClassified(rel)) {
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
    if (isClassified(rel)) {
      continue;
    }
    if (a?.kind === 'file' && b?.kind === 'file' && a.hash === b.hash) {
      put(rel, {
        level: 'changed',
        kind: 'file.other',
        message: `${b.exec ? 'now executable' : 'no longer executable'}: a file the configuration does not refer to`,
      });
      continue;
    }
    const [what, entry] =
      a === undefined ? ['added', b] : b === undefined ? ['removed', a] : ['changed', b];
    put(rel, {
      level: 'changed',
      kind: 'file.other',
      message: `${what}: ${entry === undefined ? 'nothing' : describeEntry(entry)}${entry?.kind === 'file' && entry.exec ? ', executable,' : ''} the configuration does not refer to`,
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

/** The secret variable prefixes of the `env` backend either tree might use. */
function secretPrefixes(o: ConfigTree, n: ConfigTree): string[] {
  const out = new Set([DEFAULT_SECRET_PREFIX]);
  for (const t of [o, n]) {
    if (t.agent.secrets.backend === 'env') {
      out.add(t.agent.secrets.prefix);
    }
  }
  return [...out];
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
  const normO = normalizer(o);
  const normN = normalizer(n);
  const prefixes = secretPrefixes(o, n);
  const profilesO = new Map(o.tasks.map((t) => [t.name, profileTask(t, o, normO, prefixes)]));
  const profilesN = new Map(n.tasks.map((t) => [t.name, profileTask(t, n, normN, prefixes)]));
  const oldTasks = new Map(o.tasks.map((t) => [t.name, t]));
  const newTasks = new Map(n.tasks.map((t) => [t.name, t]));
  const chatDefaultsO = normO(o.raw.defaults.chat) as unknown as Values;
  const chatDefaultsN = normN(n.raw.defaults.chat) as unknown as Values;
  const putTask = (name: string, d: ChangeDraft, section: ChangeSection = 'tasks'): void => {
    changes.push({ ...d, section, subject: `task ${quote(name)}`, task: name });
  };
  for (const name of [...new Set([...oldTasks.keys(), ...newTasks.keys()])].sort()) {
    const a = oldTasks.get(name);
    const b = newTasks.get(name);
    const pa = profilesO.get(name);
    const pb = profilesN.get(name);
    if (a === undefined && b !== undefined && pb !== undefined) {
      report.tasks.added.push(name);
      putTask(name, {
        level: 'widened',
        kind: 'task.added',
        message: `added: ${describeNewTask(b, pb, n, chatDefaultsN)}`,
      });
      continue;
    }
    if (b === undefined || a === undefined || pa === undefined || pb === undefined) {
      report.tasks.removed.push(name);
      putTask(name, { level: 'narrowed', kind: 'task.removed', message: 'removed' });
      continue;
    }
    for (const d of compareVeto(a, b)) {
      putTask(name, d, 'chat');
    }
    for (const c of compareFacts(pa.facts, pb.facts)) {
      putTask(
        name,
        {
          level: c.level,
          kind: c.fact.kind,
          message: factMessage(c.gained, c.fact, c.was),
          ...(c.fact.reading === true && c.gained ? { needs_reading: true as const } : {}),
          ...(c.fact.items === undefined ? {} : { items: c.fact.items }),
        },
        c.fact.kind.startsWith('chat.') ? 'chat' : 'tasks',
      );
    }
    for (const d of compareRests(pa.rests, pb.rests)) {
      putTask(name, d);
    }
    for (const [key, lb] of pb.limits) {
      const la = pa.limits.get(key);
      if (la !== undefined && la.value !== lb.value) {
        putTask(name, {
          level: capLevel(la.value, lb.value),
          kind: 'task.limit',
          message: `${key}: ${showCap(la.value)} → ${showCap(lb.value)}${lb.from === undefined ? '' : ` (from ${lb.from})`}`,
        });
      }
    }
    for (const row of TASK_ENVELOPE) {
      const own = (t: TaskConfig): unknown => row.own(t);
      const x = own(a) ?? row.fallback(o.raw, a);
      const y = own(b) ?? row.fallback(n.raw, b);
      if (canonical(x) !== canonical(y)) {
        const source = row.from !== undefined && own(b) === undefined ? ` (from ${row.from})` : '';
        putTask(name, {
          level: row.cap ? capLevel(x, y) : 'changed',
          kind: row.cap ? 'task.limit' : 'task.setting',
          path: row.field,
          message: `${row.field}: ${row.cap ? showCap(x) : show(x)} → ${row.cap ? showCap(y) : show(y)}${source}`,
        });
      }
    }
    const envelope = (t: TaskConfig, norm: <T>(v: T) => T): Values =>
      Object.fromEntries(Object.entries(norm(t)).filter(([k]) => !TASK_COVERED.has(k)));
    const rest = diffPaths(envelope(a, normO), envelope(b, normN), 3);
    if (rest.length > 0) {
      const reading = rest.some((p) => TASK_READING.test(p));
      putTask(name, {
        level: 'changed',
        kind: 'task.changed',
        ...(reading ? { needs_reading: true as const } : {}),
        message: `changed: ${pathList(rest)}${reading ? '; needs reading' : ''}`,
      });
    }
  }
  // Chat, by effect, for every task that is a chat task in either tree.
  const sideO = chatSide(o.tasks, chatDefaultsO);
  const sideN = chatSide(n.tasks, chatDefaultsN);
  const chatNames = [...oldTasks.values(), ...newTasks.values()]
    .filter((t) => t.action.kind === 'chat')
    .map((t) => t.name);
  for (const name of [...new Set(chatNames)].sort()) {
    for (const d of compareChatTask(name, sideO, sideN)) {
      changes.push({ ...d, section: 'chat', subject: `chat task ${quote(name)}`, task: name });
    }
  }
  // Secrets, by name and by where they go.
  const refsO = secretRefs(o, profilesO);
  const refsN = secretRefs(n, profilesN);
  for (const s of [...new Set([...refsO.keys(), ...refsN.keys()])].sort()) {
    const was = refsO.get(s) ?? new Set<string>();
    const now = refsN.get(s) ?? new Set<string>();
    const gained = [...now].filter((x) => !was.has(x)).sort();
    const lost = [...was].filter((x) => !now.has(x)).sort();
    const subject = `secret ${quote(s)}`;
    if (was.size === 0) {
      report.secrets.added.push(s);
    }
    if (now.size === 0) {
      report.secrets.removed.push(s);
    }
    if (gained.length > 0) {
      changes.push({
        level: 'widened',
        section: 'secrets',
        kind: 'secret.reference',
        subject,
        secret: s,
        message: `${was.size === 0 ? 'newly referenced, by' : 'now also reaches'} ${gained.join(', ')}`,
      });
    }
    if (lost.length > 0) {
      changes.push({
        level: 'narrowed',
        section: 'secrets',
        kind: 'secret.reference',
        subject,
        secret: s,
        message: `${now.size === 0 ? 'no longer referenced; was used by' : 'no longer reaches'} ${lost.join(', ')}`,
      });
    }
  }
  // A task that differs and has no line yet still gets one: nothing that changed is left out.
  for (const name of [...oldTasks.keys()].filter((x) => newTasks.has(x)).sort()) {
    const a = oldTasks.get(name);
    const b = newTasks.get(name);
    if (a === undefined || b === undefined || changes.some((c) => c.task === name)) {
      continue;
    }
    const paths = diffPaths(normO(a), normN(b), 4);
    if (paths.length > 0) {
      putTask(name, {
        level: 'changed',
        kind: 'task.changed',
        message: `changed: ${pathList(paths)}; no change in what it can do`,
      });
    }
  }
  for (const d of compareAgentFile(o, n)) {
    changes.push({ ...d, section: 'agent', subject: 'agent.yaml' });
  }
  changes.push(...compareConnectors(o, n, report.connectors));
  // Each tree's inventory skips its own runtime paths only.
  const invO = inventoryTree(o.realRoot, new Set(o.excluded.keys()));
  const invN = inventoryTree(n.realRoot, new Set(n.excluded.keys()));
  changes.push(...compareFiles(o, n, invO, invN, report.not_compared));
  const exists = (root: string, file: string): boolean => {
    try {
      lstatSync(join(root, file));
      return true;
    } catch {
      return false;
    }
  };
  for (const file of [...new Set([...o.excluded.keys(), ...n.excluded.keys()])].sort()) {
    const ra = o.excluded.get(file);
    const rb = n.excluded.get(file);
    const inO = ra !== undefined && exists(o.realRoot, file);
    const inN = rb !== undefined && exists(n.realRoot, file);
    if (inO && inN && ra.why === rb.why) {
      report.not_compared.push({ file, reason: ra.why });
    } else {
      if (inO) {
        report.not_compared.push({ file, reason: ra.why, tree: 'old' });
      }
      if (inN) {
        report.not_compared.push({ file, reason: rb.why, tree: 'new' });
      }
    }
  }
  report.tasks.changed = [
    ...new Set(
      changes.flatMap((c) =>
        c.task !== undefined && oldTasks.has(c.task) && newTasks.has(c.task) ? [c.task] : [],
      ),
    ),
  ].sort();
  report.changes = sortChanges(changes);
  for (const level of CHANGE_LEVELS) {
    report.counts[level] = report.changes.filter((c) => c.level === level).length;
  }
  report.changed = report.changes.length > 0;
  return report;
}
