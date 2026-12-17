/**
 * What a task can do, as a set of facts, for `oa diff` (docs/internal/config.md, "Comparing
 * two configurations"). Facts are computed over every step of the task wherever it sits,
 * from the effective configuration (defaults applied), so a moved step changes nothing, a
 * new step or a changed kind brings its facts, and a new task is all new facts. Two trees
 * are compared fact set against fact set: a new grant widens, a lost one narrows, unless
 * the other side has a fact that covers it (an older `bash_allow` entry that admits the new
 * one by `commandAllowed`, every op of a connector, an unsandboxed shell).
 */
import { relative, resolve } from 'node:path';

import { commandAllowed } from '../actions/agent-policy.js';
import { collectTemplateRefs } from '../expr/template.js';
import type { AgentFileConfig } from './agent.js';
import { canonical, quote, quoteList, quoteLong } from './compare-format.js';
import { maskArgv, maskDeep, maskText } from './compare-mask.js';
import { isInsideDir, modelFiles, type ConfigTree } from './compare-tree.js';
import type { ConnectorConfig } from './connector.js';
import type { TaskConfig } from './schema.js';
import { taskActions, type TaskAction } from './walk.js';

/**
 * `grant`: having it is wider (a tool, a bind, an op). `guard`: having it is narrower (a
 * `post` gate). `setting`: neither; a change is reported as changed, paired old → new by
 * `slot`.
 */
export type FactClass = 'grant' | 'guard' | 'setting';

export interface Fact {
  /** Identity: two facts with one key are the same fact. */
  key: string;
  cls: FactClass;
  /** The change kind it is reported as: `task.shell`, `task.agent`, … */
  kind: string;
  /** What it lets the task do, a phrase built by code with every untrusted part quoted. */
  text: string;
  /** For `setting`: facts of one slot are paired old → new. */
  slot?: string;
  /** A change of it cannot be ordered and must be read (a filter, a template). */
  reading?: boolean;
  /** Whether a fact of the other side makes this one redundant. */
  coveredBy?: (others: readonly Fact[]) => boolean;
  /** The raw names a change of it is about. */
  items?: string[];
  /** For a fact that names a file a model reads: the path relative to the tree, as written. */
  file?: string;
}

/** One step's fields that no fact covers: compared whole, so nothing disappears. */
export interface StepRest {
  kind: TaskAction['kind'];
  /** Where the step is in its tree: `action`, `action.steps[1]`. */
  at: string;
  fields: Record<string, unknown>;
  key: string;
  /** What the step does, shown with a change: its command, prompt or args, masked. */
  text: string;
}

/** A limit where more, or none, is wider: the loosest of the task's steps of one kind. */
export interface StepLimit {
  /** `agent.max_tool_calls`, … */
  name: string;
  /** Undefined: no limit. */
  value: number | undefined;
  /** Some step of the kind takes it from agent.yaml. */
  from: string | undefined;
}

export interface TaskProfile {
  facts: Fact[];
  rests: StepRest[];
  limits: Map<string, StepLimit>;
  /** Each secret the task's steps name and where it goes: `shell step`, `connector "chat" op "send"`. */
  secrets: { name: string; dest: string }[];
}

/** Whether event type pattern `q` matches every type pattern `p` matches (`*` is one segment). */
export function patternCovers(q: string, p: string): boolean {
  const a = q.split('.');
  const b = p.split('.');
  return a.length === b.length && a.every((s, i) => s === '*' || s === b[i]);
}

/** The fields of each step kind that facts cover, so its rest leaves them out. */
const COVERED_FIELDS: Partial<Record<TaskAction['kind'], readonly string[]>> = {
  shell: ['sandbox'],
  agent: [
    'connector',
    'tools',
    'bash_allow',
    'mcp_servers',
    'unasked_execute',
    'post',
    'max_tool_calls',
    'budget',
    'workspace',
    'system_file',
  ],
  llm: ['budget', 'system_file'],
  decide: ['budget'],
};

/** Fields whose change is text a person must read: a command, a template, a filter. */
export const READING_FIELDS = new Set([
  'cmd',
  'env',
  'stdin',
  'cwd',
  'prompt',
  'input',
  'system',
  'args',
  'filter',
  'for',
  'questions',
  'criteria',
  'output_schema',
  'result',
  'each',
  'when',
  'messages',
]);

interface SandboxLike {
  backend: 'none' | 'bwrap';
  extra_args: string[];
  ro_binds: string[];
  rw_binds: string[];
  network?: { allow: string[] } | undefined;
}

/** The ops of connector `name` an agent grant of `ops` reaches: `*` for every op its server lists. */
function grantedOps(
  ops: readonly string[],
  manifest: ConnectorConfig | undefined,
): readonly string[] {
  if (ops.length > 0) {
    return ops;
  }
  return manifest === undefined || manifest.ops.length === 0 ? ['*'] : manifest.ops;
}

const ofKey =
  (prefix: string) =>
  (others: readonly Fact[]): boolean =>
    others.some((o) => o.key === prefix);

/** The facts of a shell step's effective sandbox. */
function shellFacts(sb: SandboxLike, cwd: string | undefined): Fact[] {
  if (sb.backend === 'none') {
    return [
      {
        key: 'shell:none',
        cls: 'grant',
        kind: 'task.shell',
        text: 'runs shell commands without a sandbox',
      },
    ];
  }
  const byNone = ofKey('shell:none');
  const out: Fact[] = [
    {
      key: 'shell:bwrap',
      cls: 'grant',
      kind: 'task.shell',
      text: 'runs shell commands in a bwrap sandbox',
      coveredBy: byNone,
    },
  ];
  // The step's cwd is bound writable (actions/shell.ts).
  for (const p of [...sb.rw_binds, ...(cwd === undefined ? [] : [cwd])]) {
    out.push({
      key: `shell:bwrap:rw:${p}`,
      cls: 'grant',
      kind: 'task.shell',
      text: `runs shell commands with ${quote(p)} writable`,
      items: [p],
      coveredBy: byNone,
    });
  }
  for (const p of sb.ro_binds) {
    out.push({
      key: `shell:bwrap:ro:${p}`,
      cls: 'grant',
      kind: 'task.shell',
      text: `runs shell commands with ${quote(p)} readable`,
      items: [p],
      coveredBy: (o) => byNone(o) || o.some((f) => f.key === `shell:bwrap:rw:${p}`),
    });
  }
  if (sb.network === undefined) {
    out.push({
      key: 'shell:bwrap:net:*',
      cls: 'grant',
      kind: 'task.shell',
      text: 'runs shell commands with the host network',
      coveredBy: byNone,
    });
  } else {
    for (const h of sb.network.allow) {
      out.push({
        key: `shell:bwrap:net:${h}`,
        cls: 'grant',
        kind: 'task.shell',
        text: `runs shell commands with network access to ${quote(h)}`,
        items: [h],
        coveredBy: (o) => byNone(o) || o.some((f) => f.key === 'shell:bwrap:net:*'),
      });
    }
  }
  if (sb.extra_args.length > 0) {
    // Arguments to bwrap itself can undo any of the above: every change of them widens.
    out.push({
      key: `shell:bwrap:extra:${canonical(sb.extra_args)}`,
      cls: 'grant',
      kind: 'task.shell',
      text: `runs shell commands with bwrap extra_args ${quoteLong(maskArgv(sb.extra_args).join(' '))}`,
      coveredBy: byNone,
    });
  }
  return out;
}

/** The facts of one `agent` step, each scoped to the connector the agent runs on. */
function agentFacts(
  a: Extract<TaskAction, { kind: 'agent' }>,
  d: AgentFileConfig,
  manifests: ReadonlyMap<string, ConnectorConfig>,
): Fact[] {
  const c = a.connector ?? d.defaults.agent.connector ?? '';
  const m = manifests.get(c);
  const on = `the agent on ${quote(c)}`;
  const scope = `agent:${c}`;
  const out: Fact[] = [
    {
      key: scope,
      cls: 'grant',
      kind: 'task.agent',
      text: `runs an agent on connector ${quote(c)} (${m?.sandbox?.backend === 'bwrap' ? 'sandboxed' : 'not sandboxed'})`,
      items: [c],
    },
  ];
  for (const t of a.tools) {
    out.push({
      key: `${scope}:tool:${t}`,
      cls: 'grant',
      kind: 'task.agent',
      text: `lets ${on} use the tool kind ${quote(t)}`,
      items: [t],
    });
  }
  for (const e of a.bash_allow) {
    out.push({
      key: `${scope}:bash:${e}`,
      cls: 'grant',
      kind: 'task.agent',
      text: `lets ${on} run ${quoteLong(maskText(e))}`,
      items: [e],
      // The daemon's own decision: does the other side admit this entry as a command?
      coveredBy: (o) =>
        commandAllowed(
          e,
          o.filter((f) => f.key.startsWith(`${scope}:bash:`)).map((f) => f.items?.[0] ?? ''),
        ),
    });
  }
  if (a.unasked_execute === 'sandboxed') {
    out.push({
      key: `${scope}:unasked`,
      cls: 'grant',
      kind: 'task.agent',
      text: `lets ${on} run commands it does not ask for (unasked_execute: sandboxed)`,
    });
  }
  for (const g of a.mcp_servers) {
    for (const op of grantedOps(g.ops, manifests.get(g.connector))) {
      const every = `${scope}:mcp:${g.connector}:*`;
      out.push({
        key: `${scope}:mcp:${g.connector}:${op}`,
        cls: 'grant',
        kind: 'task.agent',
        text:
          op === '*'
            ? `lets ${on} call every op of connector ${quote(g.connector)}`
            : `lets ${on} call ${quote(op)} of connector ${quote(g.connector)}`,
        items: [g.connector, op],
        ...(op === '*' ? {} : { coveredBy: ofKey(every) }),
      });
    }
  }
  if (a.workspace.kind === 'git-worktree') {
    out.push({
      key: `${scope}:worktree:${a.workspace.repo}`,
      cls: 'grant',
      kind: 'task.agent',
      text: `lets ${on} work in a git worktree of ${quote(a.workspace.repo)}`,
      items: [a.workspace.repo],
    });
  }
  for (const gate of a.post) {
    out.push({
      key: `${scope}:post:${canonical(gate)}`,
      cls: 'guard',
      kind: 'task.agent',
      text: `checks the result of ${on} with the post gate ${quoteLong(canonical(maskDeep(gate)))}`,
    });
  }
  return out;
}

/** The facts of a task's trigger. */
function triggerFacts(task: TaskConfig): Fact[] {
  const t = task.trigger;
  if (t.kind === 'cron') {
    return [
      {
        key: `trigger:cron:${canonical(t)}`,
        cls: 'setting',
        slot: 'trigger.cron',
        kind: 'task.trigger',
        text: `runs on the schedule ${quote(t.schedule)}${t.tz === undefined ? '' : ` (${quote(t.tz)})`}`,
      },
    ];
  }
  if (t.kind !== 'event') {
    return [];
  }
  const out: Fact[] = (t.type_any ?? (t.type === undefined ? [] : [t.type])).map((p) => ({
    key: `trigger:type:${p}`,
    cls: 'grant' as const,
    kind: 'task.trigger',
    text: `starts on events ${quote(p)}`,
    items: [p],
    coveredBy: (o: readonly Fact[]) =>
      o.some((f) => f.key.startsWith('trigger:type:') && patternCovers(f.items?.[0] ?? '', p)),
  }));
  if (t.filter === undefined) {
    out.push({
      key: 'trigger:unfiltered',
      cls: 'grant',
      kind: 'task.trigger',
      text: 'starts on every event of its types: no filter',
    });
  } else {
    out.push({
      key: `trigger:filter:${t.filter}`,
      cls: 'setting',
      slot: 'trigger.filter',
      reading: true,
      kind: 'task.trigger',
      text: `filters its events by ${quoteLong(t.filter)}`,
    });
  }
  return out;
}

/** The path a task names, relative to the tree when it is inside, else `<tree>`-normalised. */
export function writtenPath(tree: ConfigTree, p: string): string {
  const abs = resolve(tree.root, p);
  if (isInsideDir(tree.root, abs)) {
    return relative(tree.root, abs) || '.';
  }
  if (isInsideDir(tree.realRoot, abs)) {
    return relative(tree.realRoot, abs) || '.';
  }
  return abs;
}

/** Where a step sends what it is given: a secret in it reaches that place. */
function destination(a: TaskAction, d: AgentFileConfig): string {
  switch (a.kind) {
    case 'shell':
      return 'shell step';
    case 'agent':
      return `agent on ${quote(a.connector ?? d.defaults.agent.connector ?? '')}`;
    case 'connector':
      return `connector ${quote(a.connector)} op ${quote(a.op)}`;
    case 'chat':
      return `chat on ${quote(a.connector)}`;
    default:
      return `${a.kind} step`;
  }
}

/** Variables of `${env.NAME}` a value names; with a secrets prefix they are secrets. */
function envNames(value: unknown): string[] {
  const out = new Set<string>();
  const walk = (v: unknown): void => {
    if (typeof v === 'string') {
      for (const m of v.matchAll(/\$\{[^}]*?\benv\.([A-Za-z_][A-Za-z0-9_]*)/g)) {
        out.add(m[1] ?? '');
      }
    } else if (Array.isArray(v)) {
      v.forEach(walk);
    } else if (v !== null && typeof v === 'object') {
      Object.values(v).forEach(walk);
    }
  };
  walk(value);
  return [...out];
}

/** A step without the fields of `COVERED_FIELDS` and without nested steps. */
function restOf(a: TaskAction): Record<string, unknown> {
  const skip = new Set([...(COVERED_FIELDS[a.kind] ?? []), 'steps']);
  return Object.fromEntries(Object.entries(a).filter(([k]) => !skip.has(k)));
}

/** What a step does, for a person: its command, prompt, input or args, masked. */
function restText(a: TaskAction): string {
  switch (a.kind) {
    case 'shell': {
      const env = Object.keys(a.env ?? {});
      return `runs ${quoteLong(maskArgv(a.cmd).join(' '))}${env.length > 0 ? `; env ${quoteList(env)}` : ''}`;
    }
    case 'agent':
      return `prompt ${quoteLong(maskText(a.prompt))}`;
    case 'connector':
      return `calls ${quote(a.op)} of connector ${quote(a.connector)} with args ${quoteLong(canonical(maskDeep(a.args)))}`;
    case 'llm':
      return `input ${quoteLong(maskText(typeof a.input === 'string' ? a.input : canonical(a.input)))}`;
    case 'wait':
      return `waits for ${quote(a.for.type)}`;
    default:
      return `a ${a.kind} step`;
  }
}

/** The facts, rests, limits and secrets of one task; paths `<tree>`-normalised by `norm`. */
export function profileTask(
  task: TaskConfig,
  tree: ConfigTree,
  norm: <T>(v: T) => T,
  secretPrefixes: readonly string[],
): TaskProfile {
  const d = norm(tree.raw);
  const manifests = new Map(tree.connectors.map((c) => [c.name, c]));
  const facts: Fact[] = triggerFacts(norm(task));
  const rests: StepRest[] = [];
  const limits = new Map<string, StepLimit>();
  const secrets: TaskProfile['secrets'] = [];
  const limit = (
    name: string,
    own: number | undefined,
    fallback: number | undefined,
    from?: string,
  ): void => {
    const value = own ?? fallback;
    const before = limits.get(name);
    const loosest =
      before === undefined
        ? value
        : before.value === undefined || value === undefined
          ? undefined
          : Math.max(before.value, value);
    limits.set(name, {
      name,
      value: loosest,
      from: own === undefined && from !== undefined ? from : before?.from,
    });
  };
  for (const { action, at } of taskActions(task, 'action')) {
    const a = norm(action);
    for (const s of collectTemplateRefs(a.kind === 'sequence' ? { ...a, steps: [] } : a).secrets) {
      secrets.push({ name: s, dest: destination(a, d) });
    }
    for (const v of envNames(a.kind === 'sequence' ? { ...a, steps: [] } : a)) {
      if (secretPrefixes.some((p) => v.startsWith(p))) {
        secrets.push({ name: `env ${v}`, dest: destination(a, d) });
      }
    }
    for (const f of modelFiles(a)) {
      const p = writtenPath(tree, f.path);
      facts.push({
        key: `file:${f.kind}:${p}`,
        cls: 'grant',
        kind: a.kind === 'chat' ? 'chat.file' : 'task.file',
        text: `sends ${quote(p)} to a model (${f.kind})`,
        items: [p],
        file: p,
      });
    }
    switch (a.kind) {
      case 'shell':
        facts.push(...shellFacts(a.sandbox ?? d.defaults.sandbox, a.cwd));
        break;
      case 'agent':
        facts.push(...agentFacts(a, d, manifests));
        limit(
          'agent.max_tool_calls',
          a.max_tool_calls,
          d.defaults.agent.max_tool_calls,
          'defaults.agent.max_tool_calls',
        );
        limit(
          'agent.budget.max_usd',
          a.budget?.max_usd,
          d.defaults.agent.budget?.max_usd,
          'defaults.agent.budget.max_usd',
        );
        break;
      case 'connector':
        facts.push({
          key: `connector:${a.connector}:${a.op}`,
          cls: 'grant',
          kind: 'task.connector',
          text: `calls ${quote(a.op)} of connector ${quote(a.connector)}`,
          items: [a.connector, a.op],
        });
        if (a.op === 'ask' && a.args.tap_only !== true) {
          const id =
            typeof a.args.correlation_id === 'string'
              ? a.args.correlation_id
              : canonical(a.args.text);
          facts.push({
            key: `ask:${a.connector}:${id}`,
            cls: 'grant',
            kind: 'chat.tap_only',
            text: `asks on connector ${quote(a.connector)} a question that may be answered in words: ${quoteLong(maskText(typeof a.args.text === 'string' ? a.args.text : canonical(a.args.text)))}`,
          });
        }
        break;
      case 'wait':
        facts.push({
          key: `wait:${a.for.type}`,
          cls: 'grant',
          kind: 'task.wait',
          text: `waits for events ${quote(a.for.type)}`,
          items: [a.for.type],
          coveredBy: (o) =>
            o.some(
              (f) => f.key.startsWith('wait:') && patternCovers(f.items?.[0] ?? '', a.for.type),
            ),
        });
        break;
      case 'llm':
      case 'decide':
        limit(`${a.kind}.budget.max_usd`, a.budget?.max_usd, undefined);
        break;
      default:
        break;
    }
    if (a.kind !== 'sequence' && a.kind !== 'chat') {
      const fields = restOf(a);
      rests.push({ kind: a.kind, at, fields, key: canonical(fields), text: restText(a) });
    }
  }
  return { facts: dedupe(facts), rests, limits, secrets };
}

function dedupe(facts: Fact[]): Fact[] {
  const seen = new Map<string, Fact>();
  for (const f of facts) {
    if (!seen.has(f.key)) {
      seen.set(f.key, f);
    }
  }
  return [...seen.values()];
}

/** One reported difference of two fact sets. */
export interface FactChange {
  level: 'widened' | 'changed' | 'narrowed';
  fact: Fact;
  /** For a setting paired old → new: the old fact. */
  was?: Fact;
  gained: boolean;
}

/** The facts gained and lost between two sets, without those the other side covers. */
export function compareFacts(before: readonly Fact[], after: readonly Fact[]): FactChange[] {
  const keysB = new Set(before.map((f) => f.key));
  const keysA = new Set(after.map((f) => f.key));
  const gained = after.filter((f) => !keysB.has(f.key) && f.coveredBy?.(before) !== true);
  const lost = before.filter((f) => !keysA.has(f.key) && f.coveredBy?.(after) !== true);
  const out: FactChange[] = [];
  for (const f of gained) {
    if (f.cls === 'setting') {
      const was = lost.find((l) => l.cls === 'setting' && l.slot === f.slot);
      if (was !== undefined) {
        lost.splice(lost.indexOf(was), 1);
      }
      out.push({ level: 'changed', fact: f, gained: true, ...(was === undefined ? {} : { was }) });
    } else {
      out.push({ level: f.cls === 'grant' ? 'widened' : 'narrowed', fact: f, gained: true });
    }
  }
  for (const f of lost) {
    out.push({
      level: f.cls === 'grant' ? 'narrowed' : f.cls === 'guard' ? 'widened' : 'changed',
      fact: f,
      gained: false,
    });
  }
  return out;
}
