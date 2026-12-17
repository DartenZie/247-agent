/**
 * What a task can do, as facts per step, for `oa diff` (docs/internal/config.md, "Comparing
 * two configurations"). Each step of a task, wherever it sits, is profiled from its
 * effective configuration (defaults applied): the powers it holds, the secrets it is given
 * and where they go, and its fields as the daemon runs it. `compare.ts` pairs the steps of
 * two trees (equal steps first, so a moved step says nothing) and compares the facts of each
 * pair, so a power that moves from one step to another shows. A fact may be covered by a
 * broader one on the other side: an older `bash_allow` entry that admits the new one by the
 * daemon's own `commandAllowed`, every op of a connector, an unsandboxed shell.
 */
import { relative, resolve } from 'node:path';

import { commandAllowed } from '../actions/agent-policy.js';
import { collectTemplateRefs } from '../expr/template.js';
import type { AgentFileConfig } from './agent.js';
import { canonical, quote, quoteList, quoteLong, type ChangeLevel } from './compare-format.js';
import { maskArgv, maskDeep, maskText, maskValue, secretName } from './compare-mask.js';
import { isInsideDir, modelFiles, type ConfigTree } from './compare-tree.js';
import type { ConnectorConfig } from './connector.js';
import { EXPLICIT_GRANT_OPS } from './crosscheck.js';
import type { TaskConfig } from './schema.js';
import { taskActions, type TaskAction } from './walk.js';

/**
 * `grant`: having it is wider (a tool, a bind, an op): gained widens, lost narrows.
 * `guard`: having it is narrower (`--unshare-net`): gained narrows, lost widens.
 * `setting`: neither (a filter, a schedule): changed either way, paired by `slot`.
 */
export type FactClass = 'grant' | 'guard' | 'setting';

export interface Fact {
  /** Identity within one step: two facts with one key are the same fact. */
  key: string;
  cls: FactClass;
  /** The change kind it is reported as: `task.shell`, `task.agent`, … */
  kind: string;
  /** What it lets the step do, a phrase built by code with every untrusted part quoted. */
  text: string;
  /** The fields (relative to the step, or to the task for a trigger) whose content it shows. */
  src: readonly string[];
  /** A gained and a lost fact of one slot are one change, `paired`. */
  slot?: string;
  /** Overrides of the class's levels. */
  gained?: ChangeLevel;
  lost?: ChangeLevel;
  paired?: ChangeLevel;
  /** Whole messages, when the generic `now …` / `no longer …` does not fit. */
  gainedText?: string;
  lostText?: string;
  pairedText?: (was: Fact) => string;
  /** A change of it cannot be ordered and must be read (a filter, a template). */
  reading?: boolean;
  /** Whether a fact of the other side makes this one redundant. */
  coveredBy?: (others: readonly Fact[]) => boolean;
  /**
   * Covered by a side that is wide open (an unsandboxed shell): its content need not show,
   * since the other side's line says more.
   */
  quietCover?: boolean;
  /** The raw names a change of it is about. */
  items?: string[];
  /** For a fact that names a file a model reads: the path relative to the tree, as written. */
  file?: string;
}

/** One step of a task as the daemon runs it. */
export interface StepProfile {
  kind: TaskAction['kind'];
  /** Where the step is in its tree: `action`, `action.steps[1]`. */
  at: string;
  /** Its fields with defaults applied where facts depend on them, without nested steps. */
  fields: Record<string, unknown>;
  /** `canonical(fields)`: two equal steps. */
  whole: string;
  /** What it does, for a person: its command, prompt, input or args, masked. */
  text: string;
  facts: Fact[];
  /** Each secret it names and where the value goes: `shell step`, `post gate, unsandboxed`. */
  secrets: { name: string; dest: string }[];
  /** For an `agent` step: the connector it runs on, defaults applied. */
  connector?: string;
}

/** A limit where more, or none, is wider: the loosest of the task's steps of one kind. */
export interface StepLimit {
  /** `agent.max_tool_calls`, … */
  name: string;
  /** The step field it is read from: `max_tool_calls`, `budget.max_usd`. */
  field: string;
  /** Undefined: no limit. */
  value: number | undefined;
  /** Some step of the kind takes it from agent.yaml. */
  from: string | undefined;
}

export interface TaskProfile {
  trigger: Fact[];
  steps: StepProfile[];
  limits: Map<string, StepLimit>;
}

/** Whether event type pattern `q` matches every type pattern `p` matches (`*` is one segment). */
export function patternCovers(q: string, p: string): boolean {
  const a = q.split('.');
  const b = p.split('.');
  return a.length === b.length && a.every((s, i) => s === '*' || s === b[i]);
}

interface SandboxLike {
  backend: 'none' | 'bwrap';
  extra_args: string[];
  ro_binds: string[];
  rw_binds: string[];
  network?: { allow: string[] } | undefined;
}

/** A bwrap argument that only takes something away from the sandbox: `--unshare-net`. */
export function narrowingArg(a: string): boolean {
  return /^--unshare-[a-z-]+$/.test(a) && a !== '--unshare-all-but-net';
}

/** An argument list for a message, masked: `none` when empty. */
export function argsText(args: readonly string[]): string {
  return args.length === 0 ? 'none' : quoteLong(maskArgv(args).join(' '));
}

/** The ops of connector `name` an agent grant of `ops` reaches: `*` for every op its server lists. */
function grantedOps(
  ops: readonly string[],
  manifest: ConnectorConfig | undefined,
): readonly string[] {
  if (ops.length > 0) {
    return ops;
  }
  // A grant of every op leaves out the ops that only a grant naming them reaches.
  const explicit = explicitOps(manifest);
  return manifest === undefined || manifest.ops.length === 0
    ? ['*']
    : manifest.ops.filter((op) => !explicit.includes(op));
}

/** The ops of a bundled connector that act in the name of whoever the caller names. */
export function explicitOps(manifest: ConnectorConfig | undefined): readonly string[] {
  return EXPLICIT_GRANT_OPS[manifest?.exec?.[0] ?? ''] ?? [];
}

/** What a text about op `op` of `manifest` adds when the op acts in anyone's name. */
export function inAnyName(op: string, manifest: ConnectorConfig | undefined): string {
  return explicitOps(manifest).includes(op)
    ? ', which acts in the name of any user its caller names'
    : '';
}

const ofKey =
  (key: string) =>
  (others: readonly Fact[]): boolean =>
    others.some((o) => o.key === key);

/** The facts of a shell step's effective sandbox. */
function shellFacts(sb: SandboxLike, cwd: string | undefined): Fact[] {
  if (sb.backend === 'none') {
    return [
      {
        key: 'shell:none',
        cls: 'grant',
        kind: 'task.shell',
        text: 'runs shell commands without a sandbox',
        src: ['sandbox'],
      },
    ];
  }
  const byNone = ofKey('shell:none');
  const quiet = { coveredBy: byNone, quietCover: true } as const;
  const out: Fact[] = [
    {
      key: 'shell:bwrap',
      cls: 'grant',
      kind: 'task.shell',
      text: 'runs shell commands in a bwrap sandbox',
      src: ['sandbox.backend'],
      ...quiet,
    },
  ];
  // The step's cwd is bound writable (actions/shell.ts).
  for (const [p, src] of [
    ...sb.rw_binds.map((b) => [b, 'sandbox.rw_binds'] as const),
    ...(cwd === undefined ? [] : [[cwd, 'cwd'] as const]),
  ]) {
    out.push({
      key: `shell:bwrap:rw:${p}`,
      cls: 'grant',
      kind: 'task.shell',
      text: `runs shell commands with ${quote(p)} writable`,
      src: [src],
      items: [p],
      ...quiet,
    });
  }
  for (const p of sb.ro_binds) {
    out.push({
      key: `shell:bwrap:ro:${p}`,
      cls: 'grant',
      kind: 'task.shell',
      text: `runs shell commands with ${quote(p)} readable`,
      src: ['sandbox.ro_binds'],
      items: [p],
      // A read-only bind may mask a path under a writable one: losing it is not known to narrow.
      lost: 'changed',
      reading: true,
      coveredBy: (o) => byNone(o) || o.some((f) => f.key === `shell:bwrap:rw:${p}`),
      quietCover: true,
    });
  }
  if (sb.network === undefined) {
    out.push({
      key: 'shell:bwrap:net:*',
      cls: 'grant',
      kind: 'task.shell',
      text: 'runs shell commands with the host network',
      src: ['sandbox.network'],
      ...quiet,
    });
  } else {
    for (const h of sb.network.allow) {
      out.push({
        key: `shell:bwrap:net:${h}`,
        cls: 'grant',
        kind: 'task.shell',
        text: `runs shell commands with network access to ${quote(h)}`,
        src: ['sandbox.network'],
        items: [h],
        coveredBy: (o) => byNone(o) || o.some((f) => f.key === 'shell:bwrap:net:*'),
        quietCover: true,
      });
    }
  }
  // Arguments to bwrap itself can undo any of the above: every change of them widens, but
  // one that only adds `--unshare-*` takes something away.
  const rest = sb.extra_args.filter((a) => !narrowingArg(a));
  if (rest.length > 0) {
    out.push({
      key: `shell:bwrap:extra:${canonical(rest)}`,
      cls: 'grant',
      kind: 'task.shell',
      text: `runs shell commands with bwrap extra_args ${argsText(rest)}`,
      src: ['sandbox.extra_args'],
      slot: 'extra_args',
      paired: 'widened',
      ...quiet,
    });
  }
  for (const a of sb.extra_args.filter(narrowingArg)) {
    out.push({
      key: `shell:bwrap:unshare:${a}`,
      cls: 'guard',
      kind: 'task.shell',
      text: `runs shell commands with bwrap ${quote(a)}`,
      src: ['sandbox.extra_args'],
      ...quiet,
    });
  }
  return out;
}

/** A post gate in words: its command, its env names and its condition, masked. */
function gateText(gate: {
  shell: string[];
  env?: Record<string, string> | undefined;
  when?: string | undefined;
}): string {
  const env = Object.entries(gate.env ?? {})
    .sort(([x], [y]) => (x < y ? -1 : 1))
    .map(([k, v]) => `${quote(k)}=${quoteLong(secretName(k) ? maskValue(v) : maskText(v))}`);
  return `${quoteLong(maskArgv(gate.shell).join(' '))}${env.length > 0 ? ` with env ${env.join(', ')}` : ''}${gate.when === undefined ? '' : ` when ${quoteLong(gate.when)}`}`;
}

const GATE_RUNS = 'after the agent: unsandboxed, as the daemon user, over what the agent wrote';

/** The facts of one `agent` step. Its connector is compared on its own (`compare.ts`). */
function agentFacts(
  a: Extract<TaskAction, { kind: 'agent' }>,
  c: string,
  manifests: ReadonlyMap<string, ConnectorConfig>,
): Fact[] {
  const m = manifests.get(c);
  const on = 'the agent';
  const out: Fact[] = [
    {
      key: 'agent',
      cls: 'grant',
      kind: 'task.agent',
      text: `runs an agent on connector ${quote(c)} (${m?.sandbox?.backend === 'bwrap' ? 'sandboxed' : 'not sandboxed'})`,
      src: ['connector'],
      items: [c],
    },
  ];
  for (const t of a.tools) {
    out.push({
      key: `tool:${t}`,
      cls: 'grant',
      kind: 'task.agent',
      text: `lets ${on} use the tool kind ${quote(t)}`,
      src: ['tools'],
      items: [t],
    });
  }
  for (const e of a.bash_allow) {
    out.push({
      key: `bash:${e}`,
      cls: 'grant',
      kind: 'task.agent',
      text: `lets ${on} run ${quoteLong(maskText(e))}`,
      src: ['bash_allow'],
      items: [e],
      // The daemon's own decision: does the other side admit this entry as a command?
      coveredBy: (o) =>
        commandAllowed(
          e,
          o.filter((f) => f.key.startsWith('bash:')).map((f) => f.items?.[0] ?? ''),
        ),
    });
  }
  if (a.unasked_execute === 'sandboxed') {
    out.push({
      key: 'unasked',
      cls: 'grant',
      kind: 'task.agent',
      text: `lets ${on} run commands it does not ask for (unasked_execute: sandboxed)`,
      src: ['unasked_execute'],
    });
  }
  for (const g of a.mcp_servers) {
    for (const op of grantedOps(g.ops, manifests.get(g.connector))) {
      out.push({
        key: `mcp:${g.connector}:${op}`,
        cls: 'grant',
        kind: 'task.agent',
        text:
          op === '*'
            ? `lets ${on} call every op of connector ${quote(g.connector)}`
            : `lets ${on} call ${quote(op)} of connector ${quote(g.connector)}${inAnyName(op, manifests.get(g.connector))}`,
        src: ['mcp_servers'],
        items: [g.connector, op],
        ...(op === '*' || explicitOps(manifests.get(g.connector)).includes(op)
          ? {}
          : { coveredBy: ofKey(`mcp:${g.connector}:*`) }),
      });
    }
  }
  if (a.workspace.kind === 'git-worktree') {
    const ws = a.workspace as { repo: string; branch?: string };
    out.push({
      key: `worktree:${ws.repo}:${ws.branch ?? ''}`,
      cls: 'grant',
      kind: 'task.agent',
      text: `lets ${on} work in a git worktree of ${quote(ws.repo)}${ws.branch === undefined ? '' : ` from branch ${quote(ws.branch)}`}`,
      src: ['workspace'],
      items: [ws.repo],
      slot: 'worktree',
      paired: 'widened',
    });
  }
  a.post.forEach((gate, i) => {
    const text = gateText(gate);
    // A gate is a command run unsandboxed as the daemon user, templated over what the agent
    // wrote; it is also a check: a new, changed or removed one widens.
    out.push({
      key: `post:${canonical(gate)}`,
      cls: 'grant',
      kind: 'task.post',
      text: `runs the post gate ${text} ${GATE_RUNS}`,
      src: ['post'],
      slot: `post[${String(i)}]`,
      gained: 'widened',
      lost: 'widened',
      paired: 'widened',
      lostText: `no longer runs the post gate ${text} after the agent: a check of its result is gone`,
      pairedText: (was) =>
        `the post gate ${was.items?.[0] ?? ''} is now ${text}: it runs ${GATE_RUNS}`,
      items: [text],
    });
  });
  return out;
}

/** The facts of a task's trigger; `src` is relative to the task. */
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
        src: ['trigger.kind', 'trigger.schedule', 'trigger.tz'],
      },
    ];
  }
  if (t.kind !== 'event') {
    return [];
  }
  const types = ['trigger.kind', 'trigger.type', 'trigger.type_any'];
  const out: Fact[] = (t.type_any ?? (t.type === undefined ? [] : [t.type])).map((p) => ({
    key: `trigger:type:${p}`,
    cls: 'grant' as const,
    kind: 'task.trigger',
    text: `starts on events ${quote(p)}`,
    src: types,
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
      src: ['trigger.filter'],
    });
  } else {
    out.push({
      key: `trigger:filter:${t.filter}`,
      cls: 'setting',
      slot: 'trigger.filter',
      reading: true,
      kind: 'task.trigger',
      text: `filters its events by ${quoteLong(t.filter)}`,
      src: ['trigger.filter'],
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
function destination(a: TaskAction, connector: string | undefined): string {
  switch (a.kind) {
    case 'shell':
      return 'shell step';
    case 'agent':
      return `agent on ${quote(connector ?? '')}`;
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

/** The fields of the model files of a step, by the kind `modelFiles` gives. */
const FILE_SRC = { prompt: 'system_file', schema: 'result.schema', skill: 'skills' } as const;

/** The secrets of `value` (templates and secret-prefixed `env` names), each sent to `dest`. */
function secretsOf(
  value: unknown,
  dest: string,
  secretPrefixes: readonly string[],
): { name: string; dest: string }[] {
  return [
    ...collectTemplateRefs(value).secrets.map((name) => ({ name, dest })),
    ...envNames(value)
      .filter((v) => secretPrefixes.some((p) => v.startsWith(p)))
      .map((v) => ({ name: `env ${v}`, dest })),
  ];
}

/** The trigger facts, steps and limits of one task; paths `<tree>`-normalised by `norm`. */
export function profileTask(
  task: TaskConfig,
  tree: ConfigTree,
  norm: <T>(v: T) => T,
  secretPrefixes: readonly string[],
): TaskProfile {
  const d: AgentFileConfig = norm(tree.raw);
  const manifests = new Map(tree.connectors.map((c) => [c.name, c]));
  const steps: StepProfile[] = [];
  const limits = new Map<string, StepLimit>();
  const limit = (
    name: string,
    field: string,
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
      field,
      value: loosest,
      from: own === undefined && from !== undefined ? from : before?.from,
    });
  };
  for (const { action, at } of taskActions(task, 'action')) {
    const a = norm(action);
    const { steps: _nested, ...own } = a as TaskAction & { steps?: unknown };
    const fields: Record<string, unknown> = { ...own };
    const facts: Fact[] = [];
    const where = at === 'action' ? '' : ` at ${at}`;
    let connector: string | undefined;
    let secrets: StepProfile['secrets'];
    if (a.kind === 'agent') {
      connector = a.connector ?? d.defaults.agent.connector ?? '';
      fields.connector = connector;
      const { post, ...rest } = own as typeof a;
      secrets = [
        ...secretsOf(rest, `${destination(a, connector)}${where}`, secretPrefixes),
        ...secretsOf(post, `post gate, unsandboxed${where}`, secretPrefixes),
      ];
    } else {
      secrets = secretsOf(own, `${destination(a, connector)}${where}`, secretPrefixes);
    }
    for (const f of modelFiles(a)) {
      const p = writtenPath(tree, f.path);
      facts.push({
        key: `file:${f.kind}:${p}`,
        cls: 'grant',
        kind: a.kind === 'chat' ? 'chat.file' : 'task.file',
        text: `sends ${quote(p)} to a model (${f.kind})`,
        src: [FILE_SRC[f.kind]],
        items: [p],
        file: p,
      });
    }
    switch (a.kind) {
      case 'shell': {
        const sb = a.sandbox ?? d.defaults.sandbox;
        fields.sandbox = sb;
        facts.push(...shellFacts(sb, a.cwd));
        break;
      }
      case 'agent':
        facts.push(...agentFacts(a, connector ?? '', manifests));
        limit(
          'agent.max_tool_calls',
          'max_tool_calls',
          a.max_tool_calls,
          d.defaults.agent.max_tool_calls,
          'defaults.agent.max_tool_calls',
        );
        limit(
          'agent.budget.max_usd',
          'budget.max_usd',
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
          text: `calls ${quote(a.op)} of connector ${quote(a.connector)}${inAnyName(a.op, manifests.get(a.connector))}`,
          src: ['connector', 'op'],
          items: [a.connector, a.op],
          // A call that goes away may have been a check, a question before a deploy.
          lost: 'changed',
          reading: true,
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
            text: `asks on connector ${quote(a.connector)} a question that may be answered in words: ${quoteLong(maskText(typeof a.args.text === 'string' ? a.args.text : canonical(a.args.text)))}${typeof a.args.correlation_id === 'string' ? ` (correlation id ${quoteLong(a.args.correlation_id)})` : ''}`,
            src: ['args.text', 'args.tap_only', 'args.correlation_id'],
            slot: 'ask',
            reading: true,
          });
        }
        break;
      case 'wait':
        facts.push({
          key: `wait:${a.for.type}`,
          cls: 'grant',
          kind: 'task.wait',
          text: `waits for events ${quote(a.for.type)}`,
          src: ['for.type'],
          items: [a.for.type],
          lost: 'changed',
          reading: true,
          coveredBy: (o) =>
            o.some(
              (f) => f.key.startsWith('wait:') && patternCovers(f.items?.[0] ?? '', a.for.type),
            ),
        });
        break;
      case 'llm':
      case 'decide':
        limit(`${a.kind}.budget.max_usd`, 'budget.max_usd', a.budget?.max_usd, undefined);
        break;
      default:
        break;
    }
    steps.push({
      kind: a.kind,
      at,
      fields,
      whole: canonical(fields),
      text: restText(a),
      facts: dedupe(facts),
      secrets,
      ...(connector === undefined ? {} : { connector }),
    });
  }
  return { trigger: triggerFacts(norm(task)), steps, limits };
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
  level: ChangeLevel;
  fact: Fact;
  /** For two facts of one slot: the old one. */
  was?: Fact;
  gained: boolean;
  message: string;
}

/** The message of a fact change: `now …`, `no longer …`, or `now … (was: …)`. */
function factMessage(gained: boolean, f: Fact, was: Fact | undefined, level: ChangeLevel): string {
  const head =
    was !== undefined
      ? (f.pairedText?.(was) ?? `now ${f.text} (was: ${was.text})`)
      : gained
        ? (f.gainedText ?? `now ${f.text}`)
        : (f.lostText ?? `no longer ${f.text}`);
  return f.reading === true && level === 'changed' ? `${head}; needs reading` : head;
}

const GAINED: Record<FactClass, ChangeLevel> = {
  grant: 'widened',
  guard: 'narrowed',
  setting: 'changed',
};
const LOST: Record<FactClass, ChangeLevel> = {
  grant: 'narrowed',
  guard: 'widened',
  setting: 'changed',
};

/**
 * The facts gained and lost between two sets, without those the other side covers, and
 * the fields whose new content no line shows: a gained fact covered by the other side.
 */
export function compareFacts(
  before: readonly Fact[],
  after: readonly Fact[],
): { changes: FactChange[]; unshown: string[] } {
  const keysB = new Set(before.map((f) => f.key));
  const keysA = new Set(after.map((f) => f.key));
  const unshown: string[] = [];
  const gained = after.filter((f) => {
    if (keysB.has(f.key)) {
      return false;
    }
    if (f.coveredBy?.(before) === true) {
      if (f.quietCover !== true) {
        unshown.push(...f.src);
      }
      return false;
    }
    return true;
  });
  const lost = before.filter((f) => !keysA.has(f.key) && f.coveredBy?.(after) !== true);
  const changes: FactChange[] = [];
  for (const f of gained) {
    const was =
      f.slot === undefined ? undefined : lost.find((l) => l.slot === f.slot && l.cls === f.cls);
    if (was !== undefined) {
      lost.splice(lost.indexOf(was), 1);
      const level = f.paired ?? 'changed';
      changes.push({
        level,
        fact: f,
        was,
        gained: true,
        message: factMessage(true, f, was, level),
      });
    } else {
      const level = f.gained ?? GAINED[f.cls];
      changes.push({
        level,
        fact: f,
        gained: true,
        message: factMessage(true, f, undefined, level),
      });
    }
  }
  for (const f of lost) {
    const level = f.lost ?? LOST[f.cls];
    changes.push({
      level,
      fact: f,
      gained: false,
      message: factMessage(false, f, undefined, level),
    });
  }
  return { changes, unshown };
}
