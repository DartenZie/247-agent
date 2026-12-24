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
  argsText,
  compareFacts,
  explicitOps,
  inAnyName,
  narrowingArg,
  profileTask,
  type FactChange,
  type StepProfile,
  type TaskProfile,
} from './compare-facts.js';
import {
  canonical,
  arrow,
  capLevel,
  CHANGE_LEVELS,
  configPath,
  quote,
  quoteList,
  quoteLong,
  show,
  showCap,
  showLong,
  showPair,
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

/** Config paths joined by `, `, every one of them. */
function pathList(paths: readonly string[]): string {
  return paths.join(', ');
}

/** One leaf of a configuration that differs between two trees, with both values. */
interface Leaf {
  segs: (string | number)[];
  old: unknown;
  new: unknown;
}

/**
 * The leaves of `a` and `b` that differ, with values: two objects are descended, and two
 * lists of objects of one length item by item; anything else (a list of strings, a value
 * set or unset) is one leaf. `stop` keeps a path whole.
 */
function diffLeaves(
  a: unknown,
  b: unknown,
  stop: (path: string) => boolean = () => false,
  segs: (string | number)[] = [],
  out: Leaf[] = [],
): Leaf[] {
  if (canonical(a) === canonical(b)) {
    return out;
  }
  const path = configPath(segs);
  if (!stop(path) && isRecord(a) && isRecord(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const k of [...keys].sort()) {
      diffLeaves(a[k], b[k], stop, [...segs, k], out);
    }
  } else if (
    !stop(path) &&
    Array.isArray(a) &&
    Array.isArray(b) &&
    a.length === b.length &&
    a.every(isRecord) &&
    b.every(isRecord)
  ) {
    a.forEach((x, i) => diffLeaves(x, b[i], stop, [...segs, i], out));
  } else {
    out.push({ segs, old: a, new: b });
  }
  return out;
}

/** Whether config path `path` is `prefix` or lies under it. */
function under(path: string, prefix: string): boolean {
  return (
    path === prefix ||
    path.startsWith(`${prefix}.`) ||
    path.startsWith(`${prefix}[`) ||
    prefix === ''
  );
}

/** A value of a leaf, masked: under a credential-named key a literal is hidden. */
function masked(segs: readonly (string | number)[], v: unknown): unknown {
  const named = segs.some((x) => typeof x === 'string' && secretName(x));
  return typeof v === 'string' && named ? maskValue(v) : maskDeep(v);
}

/** A leaf's `old → new`, masked: whole, or every place where the two differ. */
function pairValue(segs: readonly (string | number)[], a: unknown, b: unknown): string {
  return arrow(...showPair(masked(segs, a), masked(segs, b)));
}

/**
 * The floor: a line with the old and the new value for every leaf no other line shows, so
 * nothing that changed is left out or named only by its path. `at` prefixes each path.
 */
function floorLines(
  leaves: readonly Leaf[],
  at: string,
  shown: readonly string[],
  unshown: readonly string[],
  kind: string,
): ChangeDraft[] {
  const out: ChangeDraft[] = [];
  for (const leaf of leaves) {
    const rel = configPath(leaf.segs);
    const path = at === '' ? rel : rel === '' ? at : `${at}.${rel}`;
    const claimed =
      shown.some((s) => under(path, s)) && !unshown.some((s) => under(path, s) || under(s, path));
    if (claimed) {
      continue;
    }
    out.push({
      level: 'changed',
      kind,
      path,
      needs_reading: true,
      shows: [path],
      message: `${path}: ${pairValue(leaf.segs, leaf.old, leaf.new)}; needs reading`,
    });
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
  network?: { allow: string[]; allow_private?: string[] | undefined } | undefined;
}

/** What a sandbox change opens or closes; `at` prefixes each message. */
function compareSandbox(at: string, o: SandboxLike, n: SandboxLike, kind: string): ChangeDraft[] {
  const out: ChangeDraft[] = [];
  const add = (level: ChangeLevel, message: string, items?: string[]): void => {
    out.push({
      level,
      kind,
      path: at,
      shows: [at],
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
    // Arguments to bwrap itself can undo any other setting: every change widens, except
    // one that only adds `--unshare-*`, which takes something away.
    const rest = (a: readonly string[]): string => canonical(a.filter((x) => !narrowingArg(x)));
    const unshares = (a: readonly string[]): string[] => a.filter(narrowingArg);
    const onlyAdded =
      rest(o.extra_args) === rest(n.extra_args) &&
      unshares(o.extra_args).every((x) => unshares(n.extra_args).includes(x));
    add(
      onlyAdded ? 'narrowed' : 'widened',
      `extra_args ${arrow(argsText(o.extra_args), argsText(n.extra_args))}`,
    );
  }
  if (o.network !== undefined && n.network === undefined) {
    add('widened', 'network allowlist removed: the program has the host network');
  } else if (o.network === undefined && n.network !== undefined) {
    const priv = n.network.allow_private ?? [];
    add(
      'narrowed',
      `network limited to ${show(n.network.allow)}${priv.length === 0 ? '' : ` and private addresses through ${show(priv)}`}`,
    );
  } else if (o.network !== undefined && n.network !== undefined) {
    // An entry under allow_private admits its host and also lets it reach loopback and
    // private addresses: adding one there widens even when allow had it, and an entry
    // that moves from allow_private to allow only loses the private addresses.
    const oPriv = o.network.allow_private ?? [];
    const nPriv = n.network.allow_private ?? [];
    const lists = [
      [
        n.network.allow.filter((h) => !o.network?.allow.includes(h) && !oPriv.includes(h)),
        o.network.allow.filter((h) => !n.network?.allow.includes(h) && !nPriv.includes(h)),
        (h: string) => `network allows ${h} now`,
        (h: string) => `network no longer allows ${h}`,
      ],
      [
        nPriv.filter((h) => !oPriv.includes(h)),
        oPriv.filter((h) => !nPriv.includes(h)),
        (h: string) => `network reaches private addresses through ${h} now`,
        (h: string) => `network no longer reaches private addresses through ${h}`,
      ],
    ] as const;
    for (const [added, removed, wider, narrower] of lists) {
      if (added.length > 0) {
        add('widened', wider(quoteList(added)), added);
      }
      if (removed.length > 0) {
        add('narrowed', narrower(quoteList(removed)), removed);
      }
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
        ? `event ${quoteList(t.type)}${t.filter === undefined ? '' : ` filtered by ${quoteLong(t.filter)}`}`
        : 'manual';
  const can = [...new Set(p.steps.flatMap((x) => x.facts.map((f) => f.text)))];
  const runs = p.steps.filter((x) => x.kind !== 'sequence' && x.kind !== 'chat').map(brief);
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
    for (const step of p.steps) {
      for (const s of step.secrets) {
        add([s.name], `task ${quote(name)} (${s.dest})`);
      }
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
    if (path === 'chat.connectors') {
      const names = (v: unknown): string =>
        Array.isArray(v) ? quoteList(v.map(String)) : 'every chat connector';
      const was = Array.isArray(leaf.old) ? leaf.old : undefined;
      const now = Array.isArray(leaf.new) ? leaf.new : undefined;
      const more = was !== undefined && (now === undefined || now.some((n) => !was.includes(n)));
      const fewer = now !== undefined && (was === undefined || was.some((n) => !now.includes(n)));
      out.push({
        level: more ? 'widened' : fewer ? 'narrowed' : 'changed',
        kind: 'agent.setting',
        path,
        message: `${path}: ${names(leaf.old)} → ${names(leaf.new)}: the chats that connector: chat posts to`,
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
        message: `${path}: ${arrow(show(maskDeep(leaf.old)), show(maskDeep(leaf.new)))}${moved ? `: the API key of provider ${quote(leaf.segs[1])} goes to ${leaf.new === undefined ? "the provider's own host" : quote(hostOf(leaf.new) ?? '')} now` : ''}`,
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
        : `${path}: ${pairValue(leaf.segs, leaf.old, leaf.new)}`,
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
  const config = Object.keys(c.config).length > 0 ? `; config ${showLong(maskDeep(c.config))}` : '';
  return `added: transport ${c.transport}, ${runs}${ops}${sandbox}${env.length > 0 ? `; env ${env.join(', ')}` : ''}${config}`;
}

/** Whether a manifest runs a bundled connector, by its launcher. */
function bundled(c: ConnectorConfig, name: string): boolean {
  const first = c.exec?.[0] ?? '';
  return first.slice(first.lastIndexOf('/') + 1) === `247-agent-connector-${name}`;
}

/** How hard a webhook route's `verify` is to pass: a signature over a token over nothing. */
const VERIFY_STRENGTH: Readonly<Record<string, number>> = {
  none: 0,
  token: 1,
  gitlab: 1,
  hmac: 2,
  github: 2,
  slack: 2,
  stripe: 2,
};

/**
 * What opens the bundled webhook connector: a listener beyond the loopback address, and a
 * route whose requests are checked less, or a new route. Paths relative to the manifest.
 */
function compareWebhook(a: ConnectorConfig, b: ConnectorConfig): ChangeDraft[] {
  const out: ChangeDraft[] = [];
  const host = (c: ConnectorConfig): string | undefined => {
    const l = c.config.listen;
    if (isRecord(l) && l.path !== undefined) {
      return undefined;
    }
    return isRecord(l) && typeof l.host === 'string' ? l.host : '127.0.0.1';
  };
  const ha = host(a);
  const hb = host(b);
  if (hb !== undefined && !LOOPBACK.test(hb) && (ha === undefined || LOOPBACK.test(ha))) {
    out.push({
      level: 'widened',
      kind: 'connector.listen',
      shows: ['config.listen.host'],
      message: `config.listen.host: ${ha === undefined ? 'a socket' : quote(ha)} → ${quote(hb)}: listens beyond the loopback address`,
    });
  }
  const routes = (c: ConnectorConfig): Values[] =>
    Array.isArray(c.config.routes) ? c.config.routes.filter(isRecord) : [];
  const ra = routes(a);
  const kind = (r: Values | undefined): string =>
    isRecord(r?.verify) && typeof r.verify.kind === 'string' ? r.verify.kind : 'none';
  routes(b).forEach((r, i) => {
    const was = ra.find((x) => x.path === r.path);
    const path = `config.routes[${String(i)}].verify`;
    if (was === undefined) {
      out.push({
        level: 'widened',
        kind: 'connector.route',
        message: `route ${quote(r.path)} added: requests to it become events ${quote(r.event)}, checked by ${quote(kind(r))}`,
      });
      return;
    }
    const sa = VERIFY_STRENGTH[kind(was)] ?? 0;
    const sb = VERIFY_STRENGTH[kind(r)] ?? 0;
    if (sb !== sa) {
      out.push({
        level: sb < sa ? 'widened' : 'narrowed',
        kind: 'connector.route',
        ...(ra.indexOf(was) === i ? { shows: [path] } : {}),
        message: `${path}: route ${quote(r.path)} checks requests by ${kind(r)} now (was ${kind(was)})`,
      });
    }
  });
  for (const r of ra.filter((x) => !routes(b).some((y) => y.path === x.path))) {
    out.push({
      level: 'narrowed',
      kind: 'connector.route',
      message: `route ${quote(r.path)} removed`,
    });
  }
  return out;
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
  return out.map((d) => ({
    ...d,
    shows: [
      d.message.startsWith('config.allowed_chat_ids')
        ? 'config.allowed_chat_ids'
        : 'config.approvers',
    ],
  }));
}

/**
 * An acp manifest's `session.without` by kind. A kind no longer taken away is widened: the
 * policy still refuses the agent's tools of that kind, but one it runs without asking has
 * run before the after-the-fact check fails the run. A changed entry is left to the floor.
 */
function compareSessionWithout(a: ConnectorConfig, b: ConnectorConfig): ChangeDraft[] {
  const kindsA = Object.keys(a.session?.without ?? {});
  const kindsB = Object.keys(b.session?.without ?? {});
  const line = (level: ChangeLevel, kind: string, message: string): ChangeDraft => ({
    level,
    kind: 'connector.session',
    shows: [`session.without.${kind}`],
    message: `session.without: ${message}`,
    items: [kind],
  });
  return [
    ...kindsA
      .filter((k) => !kindsB.includes(k))
      .map((k) =>
        line(
          'widened',
          k,
          `no longer takes ${quote(k)} tools away from a task that does not grant them; the policy still refuses them, but a call the agent makes without asking runs before the run fails`,
        ),
      ),
    ...kindsB
      .filter((k) => !kindsA.includes(k))
      .map((k) =>
        line(
          'narrowed',
          k,
          `now takes ${quote(k)} tools away from a task that does not grant them`,
        ),
      ),
  ];
}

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
    const leaves = diffLeaves(a, b);
    if (leaves.length === 0) {
      continue;
    }
    report.changed.push(name);
    const lines: ChangeDraft[] = [];
    if (canonical(ca.exec) !== canonical(cb.exec) || ca.builtin !== cb.builtin) {
      lines.push({
        level: 'widened',
        kind: 'connector.exec',
        shows: ['exec', 'builtin'],
        message: `runs another program: ${arrow(execText(ca), execText(cb))}`,
      });
    }
    if (canonical(ca.env) !== canonical(cb.env)) {
      const keys = [...new Set([...Object.keys(ca.env), ...Object.keys(cb.env)])]
        .filter((k) => ca.env[k] !== cb.env[k])
        .sort();
      lines.push({
        level: 'changed',
        kind: 'connector.env',
        needs_reading: true,
        shows: ['env'],
        message: `env changed, needs reading: ${keys.map((k) => `${quote(k)} ${pairValue([k], ca.env[k], cb.env[k])}`).join(', ')}`,
        items: keys,
      });
    }
    lines.push(...compareChatAccess(ca, cb));
    if (bundled(ca, 'webhook') || bundled(cb, 'webhook')) {
      lines.push(...compareWebhook(ca, cb));
    }
    const emitsAdded = cb.emits.filter((t) => !ca.emits.includes(t));
    const emitsGone = ca.emits.filter((t) => !cb.emits.includes(t));
    if (emitsAdded.length > 0) {
      lines.push({
        level: 'widened',
        kind: 'connector.emits',
        shows: ['emits'],
        message: `emits now also ${quoteList(emitsAdded)}`,
        items: emitsAdded,
      });
    }
    if (emitsGone.length > 0) {
      // `emits` documents what it sends; fewer listed is not known to send less.
      lines.push({
        level: 'changed',
        kind: 'connector.emits',
        shows: ['emits'],
        message: `emits no longer lists ${quoteList(emitsGone)}`,
        items: emitsGone,
      });
    }
    const opsA = opsOf(ca);
    const opsB = opsOf(cb);
    if (canonical(opsA) !== canonical(opsB)) {
      const ops = (d: Omit<ChangeDraft, 'kind' | 'shows'>): void => {
        lines.push({ ...d, kind: 'connector.ops', shows: ['ops'] });
      };
      if (opsB.includes('*')) {
        ops({ level: 'widened', message: 'now serves every op its server lists' });
      } else if (opsA.includes('*')) {
        ops({ level: 'narrowed', message: `now serves only ${quoteList(opsB)}` });
      } else {
        const added = opsB.filter((x) => !opsA.includes(x));
        const removed = opsA.filter((x) => !opsB.includes(x));
        // An op that acts in the name of whoever its caller names gets a line of its own.
        const anyName = explicitOps(cb);
        for (const op of added.filter((x) => anyName.includes(x))) {
          ops({
            level: 'widened',
            message: `now serves ${quote(op)}${inAnyName(op, cb)}`,
            items: [op],
          });
        }
        const plain = added.filter((x) => !anyName.includes(x));
        if (plain.length > 0) {
          ops({ level: 'widened', message: `now serves ${quoteList(plain)}`, items: plain });
        }
        if (removed.length > 0) {
          ops({
            level: 'narrowed',
            message: `no longer serves ${quoteList(removed)}`,
            items: removed,
          });
        }
      }
    }
    const none: SandboxLike = { backend: 'none', extra_args: [], ro_binds: [], rw_binds: [] };
    lines.push(
      ...compareSandbox('sandbox', ca.sandbox ?? none, cb.sandbox ?? none, 'connector.sandbox'),
    );
    lines.push(...compareSessionWithout(ca, cb));
    lines.push(
      ...floorLines(
        leaves,
        '',
        lines.flatMap((d) => d.shows ?? []),
        [],
        'connector.value',
      ),
    );
    for (const d of lines) {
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
      const what = `${b.exact ? 'is' : 'lies in'} ${b.why}${b.why.endsWith('never read') ? '' : ': not read'}`;
      if (ro.length > 0 && a.state === 'runtime' && a.why === b.why) {
        // The old tree referred to it as well: nothing new, but still not compared.
        notCompared.push({ file: written, reason: `${what} (${who})` });
      } else {
        put(
          written,
          { level: 'widened', kind: 'file.runtime', message: `${what} (${who})` },
          'tree',
        );
      }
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

/** `a shell step`, `an agent step`. */
function stepNoun(kind: string): string {
  return `${/^[aeiou]/.test(kind) ? 'an' : 'a'} ${kind} step`;
}

/** Characters of a step's own text that a line spells out before its "in full". */
const BRIEF_CHARS = 200;

/** A step's own text for a line that spells the step out in full after it: long, a pointer. */
function brief(step: StepProfile): string {
  return Array.from(step.text).length <= BRIEF_CHARS
    ? step.text
    : `${stepNoun(step.kind)}${step.at === 'action' ? '' : ` at ${step.at}`}, as in full`;
}

/** The steps of two profiles paired: equal steps first, then by kind, place and connector. */
function pairSteps(
  before: readonly StepProfile[],
  after: readonly StepProfile[],
): {
  pairs: { x: StepProfile; y: StepProfile }[];
  added: StepProfile[];
  removed: StepProfile[];
  reordered: boolean;
} {
  const left = before.map((s, i) => ({ s, i }));
  const pairs: { x: StepProfile; y: StepProfile; i: number; j: number }[] = [];
  const rest: { y: StepProfile; j: number }[] = [];
  after.forEach((y, j) => {
    let k = left.findIndex(({ s }) => s.whole === y.whole && s.at === y.at);
    if (k === -1) {
      k = left.findIndex(({ s }) => s.whole === y.whole);
    }
    const hit = k === -1 ? undefined : left.splice(k, 1)[0];
    if (hit === undefined) {
      rest.push({ y, j });
    } else {
      pairs.push({ x: hit.s, y, i: hit.i, j });
    }
  });
  const added: StepProfile[] = [];
  for (const { y, j } of rest) {
    const same = left.filter(({ s }) => s.kind === y.kind);
    const pick =
      same.find(({ s }) => s.at === y.at) ??
      same.find(
        ({ s }) =>
          canonical([s.fields.connector, s.fields.op]) ===
          canonical([y.fields.connector, y.fields.op]),
      ) ??
      same[0];
    if (pick === undefined) {
      added.push(y);
    } else {
      left.splice(left.indexOf(pick), 1);
      pairs.push({ x: pick.s, y, i: pick.i, j });
    }
  }
  pairs.sort((p, q) => p.j - q.j);
  const reordered = pairs.some((p, k) => k > 0 && p.i < (pairs[k - 1]?.i ?? -1));
  return {
    pairs: pairs.map(({ x, y }) => ({ x, y })),
    added,
    removed: left.map(({ s }) => s),
    reordered,
  };
}

/** A fact change of a step at `at` (or of the task, at `''`) as a draft. */
function factDraft(c: FactChange, at: string): ChangeDraft {
  return {
    level: c.level,
    kind: c.fact.kind,
    message: `${at === '' || at === 'action' ? '' : `${at}: `}${c.message}`,
    shows: c.fact.src.map((x) => (at === '' ? x : `${at}.${x}`)),
    ...(c.fact.reading === true && c.level === 'changed' ? { needs_reading: true as const } : {}),
    ...(c.fact.items === undefined ? {} : { items: c.fact.items }),
  };
}

/** An agent step that moves to another connector: one line, widened when it is less confined. */
function agentMove(
  from: string,
  to: string,
  o: ConfigTree,
  n: ConfigTree,
  at: string,
): ChangeDraft {
  const none: SandboxLike = { backend: 'none', extra_args: [], ro_binds: [], rw_binds: [] };
  const ma = o.connectors.find((c) => c.name === from);
  const mb = n.connectors.find((c) => c.name === to);
  const wider = compareSandbox('sandbox', ma?.sandbox ?? none, mb?.sandbox ?? none, 'x').filter(
    (d) => d.level === 'widened',
  );
  const head = `${at === 'action' ? '' : `${at}: `}the agent moves from connector ${quote(from)} to ${quote(to)}`;
  return {
    level: wider.length > 0 ? 'widened' : 'changed',
    kind: 'task.agent',
    shows: [`${at}.connector`],
    message:
      wider.length > 0
        ? `${head}, which is less confined: ${wider.map((d) => d.message.replace(/^sandbox: /, '')).join('; ')}`
        : head,
  };
}

/** Whether a manual param's new definition takes more than the old one, or is new. */
function looserParam(old: unknown, now: unknown): boolean {
  if (!isRecord(now)) {
    return false;
  }
  if (!isRecord(old)) {
    return true;
  }
  const { description: _a, ...a } = old;
  const { description: _b, ...b } = now;
  if (canonical(a) === canonical(b)) {
    return false;
  }
  const tighter =
    Object.entries(a).every(([k, v]) => canonical(b[k]) === canonical(v)) &&
    Object.keys(b).every((k) => k in a || k === 'enum' || (k === 'required' && b[k] === true));
  return !tighter;
}

/** Whether a chat task of `tree` may start task `name` with `run_task`. */
function chatStarts(name: string, tree: ConfigTree, defaults: Values): boolean {
  const side = chatSide(tree.tasks, defaults);
  return tree.tasks.some(
    (t) => t.action.kind === 'chat' && startable(t.action, side).includes(name),
  );
}

interface TaskSides {
  name: string;
  a: TaskConfig;
  b: TaskConfig;
  pa: TaskProfile;
  pb: TaskProfile;
  o: ConfigTree;
  n: ConfigTree;
  normO: <T>(v: T) => T;
  normN: <T>(v: T) => T;
  /** What the chat section's lines for this task show. */
  chatShows: readonly string[];
  secretMove(gained: boolean, secret: string, dest: string): void;
}

/** Whatever the comparison's caller files a draft under. */
interface TaskLine {
  d: ChangeDraft;
  section: ChangeSection;
  /** A line of the chat action: its subject is the chat task. */
  chat?: true;
}

/**
 * One task in both trees: its trigger, its steps pair by pair, its limits and envelope,
 * then the floor, a line with both values for every leaf no other line shows.
 */
function compareTask(t: TaskSides): TaskLine[] {
  const out: TaskLine[] = [];
  const push = (d: ChangeDraft, section: ChangeSection = 'tasks', chat = false): void => {
    out.push({ d, section, ...(chat ? { chat: true as const } : {}) });
  };
  const unshown: string[] = [];
  const who = (dest: string): string => `task ${quote(t.name)} (${dest})`;
  for (const d of compareVeto(t.a, t.b)) {
    push(d, 'chat');
  }
  const trigger = compareFacts(t.pa.trigger, t.pb.trigger);
  unshown.push(...trigger.unshown);
  for (const c of trigger.changes) {
    push(factDraft(c, ''));
  }
  const { pairs, added, removed, reordered } = pairSteps(t.pa.steps, t.pb.steps);
  const changed = pairs.filter(({ x, y }) => x.whole !== y.whole);
  for (const { x, y } of changed) {
    const facts = compareFacts(x.facts, y.facts);
    unshown.push(...facts.unshown.map((p) => `${y.at}.${p}`));
    for (const c of facts.changes) {
      push(factDraft(c, y.at), c.fact.kind.startsWith('chat.') ? 'chat' : 'tasks');
    }
    if (x.connector !== undefined && y.connector !== undefined && x.connector !== y.connector) {
      push(agentMove(x.connector, y.connector, t.o, t.n, y.at));
    }
    const plain = (s: { name: string; dest: string }): string =>
      `${s.name}\0${s.dest.replace(/ at \S+$/, '')}`;
    const had = new Set(x.secrets.map(plain));
    const has = new Set(y.secrets.map(plain));
    for (const s of y.secrets.filter((z) => !had.has(plain(z)))) {
      t.secretMove(true, s.name, who(s.dest));
    }
    for (const s of x.secrets.filter((z) => !has.has(plain(z)))) {
      t.secretMove(false, s.name, who(s.dest));
    }
  }
  for (const y of added) {
    const reading = y.kind !== 'wait';
    push({
      level: 'changed',
      kind: 'task.step',
      path: y.at,
      shows: [y.at],
      ...(reading ? { needs_reading: true as const } : {}),
      message: `${y.at}: ${stepNoun(y.kind)} added${reading ? ', needs reading' : ''}: ${brief(y)}; in full: ${showLong(maskDeep(y.fields))}`,
    });
    for (const c of compareFacts([], y.facts).changes) {
      push(factDraft(c, y.at), c.fact.kind.startsWith('chat.') ? 'chat' : 'tasks');
    }
    for (const s of y.secrets) {
      t.secretMove(true, s.name, who(s.dest));
    }
  }
  for (const x of removed) {
    // A step that went away may have been a check: not known to narrow.
    push({
      level: 'changed',
      kind: 'task.step',
      path: x.at,
      needs_reading: true,
      message: `${x.at}: ${stepNoun(x.kind)} removed, needs reading: ${x.text}`,
    });
    for (const c of compareFacts(x.facts, []).changes) {
      push(factDraft(c, x.at), c.fact.kind.startsWith('chat.') ? 'chat' : 'tasks');
    }
    for (const s of x.secrets) {
      t.secretMove(false, s.name, who(s.dest));
    }
  }
  for (const [key, lb] of t.pb.limits) {
    const la = t.pa.limits.get(key);
    if (la !== undefined && la.value !== lb.value) {
      push({
        level: capLevel(la.value, lb.value),
        kind: 'task.limit',
        shows: t.pb.steps.map((s) => `${s.at}.${lb.field}`),
        message: `${key}: ${showCap(la.value)} → ${showCap(lb.value)}${lb.from === undefined ? '' : ` (from ${lb.from})`}`,
      });
    }
  }
  for (const row of TASK_ENVELOPE) {
    const x = row.own(t.a) ?? row.fallback(t.o.raw, t.a);
    const y = row.own(t.b) ?? row.fallback(t.n.raw, t.b);
    if (canonical(x) !== canonical(y)) {
      const source =
        row.from !== undefined && row.own(t.b) === undefined ? ` (from ${row.from})` : '';
      push({
        level: row.cap ? capLevel(x, y) : 'changed',
        kind: row.cap ? 'task.limit' : 'task.setting',
        path: row.field,
        shows: [row.field],
        message: `${row.field}: ${row.cap ? showCap(x) : show(x)} → ${row.cap ? showCap(y) : show(y)}${source}`,
      });
    }
  }
  // The floor: every leaf of the task and of each changed step that no line above shows.
  const shown = [...out.flatMap(({ d }) => d.shows ?? []), ...t.chatShows];
  const top = (task: TaskConfig, norm: <T>(v: T) => T): Values => {
    const { action: _x, name: _n, ...rest } = norm(task);
    return rest;
  };
  const chatCan = chatStarts(t.name, t.n, t.normN(t.n.raw.defaults.chat));
  const paramsLooser = (): boolean => {
    const pa = t.a.trigger.kind === 'manual' ? t.a.trigger.params : undefined;
    const pb = t.b.trigger.kind === 'manual' ? t.b.trigger.params : undefined;
    return Object.entries(pb ?? {}).some(([k, v]) => looserParam(pa?.[k], v));
  };
  for (const d of floorLines(
    diffLeaves(top(t.a, t.normO), top(t.b, t.normN)),
    '',
    shown,
    unshown,
    'task.value',
  )) {
    if (d.path !== undefined && under(d.path, 'trigger.params') && chatCan && paramsLooser()) {
      push({
        ...d,
        level: 'widened',
        message: `${d.message}: chat can start this task, so chat now supplies this input`,
      });
    } else {
      push(d);
    }
  }
  for (const { x, y } of changed) {
    const chat = y.kind === 'chat';
    for (const d of floorLines(
      diffLeaves(x.fields, y.fields),
      y.at,
      shown,
      unshown,
      chat ? 'chat.value' : 'task.value',
    )) {
      push(d, chat ? 'chat' : 'tasks', chat);
    }
  }
  if (out.length === 0 && t.chatShows.length === 0) {
    if (reordered) {
      push({
        level: 'changed',
        kind: 'task.changed',
        message: 'the order of its steps changed; no change in what it can do',
      });
    } else {
      const paths = diffPaths(t.normO(t.a), t.normN(t.b), 4);
      if (paths.length > 0) {
        push({
          level: 'changed',
          kind: 'task.changed',
          needs_reading: true,
          message: `changed, not classified, needs reading: ${pathList(paths)}`,
        });
      }
    }
  } else if (reordered) {
    push({
      level: 'changed',
      kind: 'task.step',
      needs_reading: true,
      message: 'the order of its steps changed; needs reading',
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
  // Chat first, by effect, for every task that is a chat task in either tree: what its lines
  // show, the floor of the task does not show again.
  const sideO = chatSide(o.tasks, chatDefaultsO);
  const sideN = chatSide(n.tasks, chatDefaultsN);
  const chatShows = new Map<string, string[]>();
  const chatNames = [...oldTasks.values(), ...newTasks.values()]
    .filter((t) => t.action.kind === 'chat')
    .map((t) => t.name);
  for (const name of [...new Set(chatNames)].sort()) {
    const drafts = compareChatTask(name, sideO, sideN);
    chatShows.set(
      name,
      drafts.flatMap((d) => d.shows ?? []),
    );
    for (const d of drafts) {
      changes.push({ ...d, section: 'chat', subject: `chat task ${quote(name)}`, task: name });
    }
  }
  // Where each secret goes that it did not, or no longer goes: task steps, then the rest.
  const secretGained = new Map<string, Set<string>>();
  const secretLost = new Map<string, Set<string>>();
  const secretMove = (gained: boolean, secret: string, dest: string): void => {
    const map = gained ? secretGained : secretLost;
    const set = map.get(secret) ?? new Set<string>();
    set.add(dest);
    map.set(secret, set);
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
        message: `added: ${describeNewTask(b, pb, n, chatDefaultsN)}; in full: ${showLong(maskDeep(normN(b)))}`,
      });
      for (const step of pb.steps) {
        for (const sec of step.secrets) {
          secretMove(true, sec.name, `task ${quote(name)} (${sec.dest})`);
        }
      }
      continue;
    }
    if (b === undefined || a === undefined || pa === undefined || pb === undefined) {
      report.tasks.removed.push(name);
      // A task that went away may have been a check or a notice: not known to narrow.
      putTask(name, {
        level: 'changed',
        kind: 'task.removed',
        needs_reading: true,
        message: 'removed: what it did no longer happens; needs reading',
      });
      for (const step of pa?.steps ?? []) {
        for (const sec of step.secrets) {
          secretMove(false, sec.name, `task ${quote(name)} (${sec.dest})`);
        }
      }
      continue;
    }
    const lines = compareTask({
      name,
      a,
      b,
      pa,
      pb,
      o,
      n,
      normO,
      normN,
      chatShows: chatShows.get(name) ?? [],
      secretMove,
    });
    for (const { d, section, chat } of lines) {
      if (chat === true) {
        changes.push({ ...d, section, subject: `chat task ${quote(name)}`, task: name });
      } else {
        putTask(name, d, section);
      }
    }
  }
  // Secrets: by name, and by each place the value goes.
  const refsO = secretRefs(o, profilesO);
  const refsN = secretRefs(n, profilesN);
  for (const s of [...new Set([...refsO.keys(), ...refsN.keys()])]) {
    const was = refsO.get(s) ?? new Set<string>();
    const now = refsN.get(s) ?? new Set<string>();
    // Task steps are compared pair by pair above; connectors and providers here.
    for (const x of now) {
      if (!was.has(x) && !x.startsWith('task ')) {
        secretMove(true, s, x);
      }
    }
    for (const x of was) {
      if (!now.has(x) && !x.startsWith('task ')) {
        secretMove(false, s, x);
      }
    }
  }
  for (const s of [...new Set([...refsO.keys(), ...refsN.keys()])].sort()) {
    const inO = (refsO.get(s)?.size ?? 0) > 0;
    const inN = (refsN.get(s)?.size ?? 0) > 0;
    const subject = `secret ${quote(s)}`;
    if (!inO) {
      report.secrets.added.push(s);
    }
    if (!inN) {
      report.secrets.removed.push(s);
    }
    const gained = [...(secretGained.get(s) ?? [])].sort();
    const lost = [...(secretLost.get(s) ?? [])].sort();
    if (gained.length > 0) {
      changes.push({
        level: 'widened',
        section: 'secrets',
        kind: 'secret.reference',
        subject,
        secret: s,
        message: `${inO ? 'now also reaches' : 'newly referenced, by'} ${gained.join(', ')}`,
      });
    }
    if (lost.length > 0) {
      // A secret no longer used may mean a check went away: not good news by itself.
      changes.push({
        level: 'changed',
        section: 'secrets',
        kind: 'secret.reference',
        subject,
        secret: s,
        message: `${inN ? 'no longer reaches' : 'no longer referenced; was used by'} ${lost.join(', ')}`,
      });
    }
  }
  const eventsO = new Map(o.events.map((e) => [e.type, e.display_name]));
  const eventsN = new Map(n.events.map((e) => [e.type, e.display_name]));
  for (const type of [...new Set([...eventsO.keys(), ...eventsN.keys()])].sort()) {
    const was = eventsO.get(type);
    const now = eventsN.get(type);
    if (was !== now) {
      changes.push({
        level: 'changed',
        section: 'tasks',
        kind: 'event.display_name',
        subject: `event type ${quote(type)}`,
        message: `display_name: ${arrow(...showPair(maskDeep(was), maskDeep(now)))}`,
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
