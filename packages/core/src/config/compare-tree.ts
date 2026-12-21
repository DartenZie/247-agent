/**
 * One side of `oa diff` (docs/internal/config.md, "Comparing two configurations"): an
 * `agent.yaml` and everything it loads, validated by `checkConfigFile`, plus an inventory of
 * the files in its directory. The tree is untrusted input: nothing outside it is parsed, a
 * symlink is never followed by the inventory, and the secrets file is never opened.
 */
import { createHash } from 'node:crypto';
import {
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  statSync,
  constants as fsConstants,
} from 'node:fs';
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';

import { errorMessage } from '../errors.js';
import { parseYamlText } from '../parse-text.js';
import { AgentFile, parseAgent, type AgentConfig, type AgentFileConfig } from './agent.js';
import { checkConfigFile, formatCheck } from './check.js';
import { looksLikeManifest, type ConnectorConfig } from './connector.js';
import { expandConfigPaths, loadConnectors, loadTasks } from './load.js';
import type { EventNameConfig, TaskConfig } from './schema.js';
import { taskActions, type TaskAction } from './walk.js';

/** Entries the inventory lists at most per tree; past it the rest is reported as not compared. */
export const TREE_ENTRY_LIMIT = 20_000;

/**
 * One entry of a tree's inventory, by its path relative to the tree. A file is hashed whole,
 * as a stream; `hash` is undefined when it cannot be read, and such a file is never equal to
 * anything. `unreadable`: a directory that cannot be listed.
 */
export type TreeEntry =
  | { kind: 'file'; size: number; hash: string | undefined; exec: boolean }
  | { kind: 'symlink'; target: string; out: boolean }
  | { kind: 'unreadable' }
  | { kind: 'other' };

/** What refers to a file: a task's step or a connector. */
export type ReferenceKind = 'prompt' | 'schema' | 'skill' | 'script' | 'program';

/**
 * A file the configuration refers to (a prompt, a schema, a skill directory, a script a
 * shell step runs, a program a manifest runs) and who does.
 */
export interface TreeReference {
  /** As written, resolved against the tree. */
  path: string;
  /** As written, relative to the tree's root when it lies inside, else `path`. */
  written: string;
  /** Path relative to the tree's real root; undefined when it lies outside. */
  rel: string | undefined;
  /** Set when the written path is inside but its real path is not: a symlink leads out. */
  linkOut: boolean;
  kind: ReferenceKind;
  /** `task "x"` or `connector "y"`, quoted by the caller. */
  owner: { task: string } | { connector: string };
}

/** A loaded, valid configuration tree. */
export interface ConfigTree {
  /** The argument as given. */
  arg: string;
  /** The directory of `agent.yaml`, absolute, and its real path. */
  root: string;
  realRoot: string;
  agentFile: string;
  agent: AgentConfig;
  /** `agent.yaml` as the schema returns it, paths as written. */
  raw: AgentFileConfig;
  tasks: TaskConfig[];
  /** What the tasks files call event types. */
  events: EventNameConfig[];
  connectors: ConnectorConfig[];
  /** Real paths, relative to `realRoot`, of `agent.yaml`, the tasks files and the manifests. */
  configFiles: Set<string>;
  references: TreeReference[];
  /**
   * Paths relative to `realRoot` the inventory skips, with why: the secrets file and
   * directory, the database, the socket and the agent work directory.
   */
  excluded: Map<string, RuntimePath>;
}

export type TreeLoad =
  | { ok: true; tree: ConfigTree }
  /** `usage`: the argument is not an agent.yaml or a directory holding one. */
  | { ok: false; usage: boolean; lines: string[] };

/** A deep copy of `value` with the tree's own directory replaced by `<tree>` in every string. */
/** Keys whose string values (or list items) are file paths: `./a` and `a/` are `a`. */
const PATH_KEYS = new Set([
  'path',
  'db',
  'socket',
  'work_dir',
  'system_file',
  'cwd',
  'schema',
  'output_schema',
  'repo',
  'tasks',
  'connectors',
  'skills',
  'rw_binds',
  'ro_binds',
]);

/** A path spelled one way: `./a/../b/` is `b`. A template or pattern is left as written. */
function samePath(p: string): string {
  if (p === '' || p.includes('${')) {
    return p;
  }
  const n = posix.normalize(p);
  return n.length > 1 && n.endsWith('/') ? n.slice(0, -1) : n;
}

export function normalizer(tree: Pick<ConfigTree, 'root' | 'realRoot'>): <T>(value: T) => T {
  const roots = [...new Set([tree.root, tree.realRoot])]
    .filter((r) => r !== sep)
    .sort((a, b) => b.length - a.length)
    .map((r) => new RegExp(`${r.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=/|$)`, 'g'));
  const walk = (v: unknown, key = ''): unknown => {
    if (typeof v === 'string') {
      const s = roots.reduce((x, re) => x.replace(re, '<tree>'), v);
      return PATH_KEYS.has(key) ? samePath(s) : s;
    }
    if (Array.isArray(v)) {
      return v.map((x) => walk(x, key));
    }
    if (v !== null && typeof v === 'object') {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, k)]));
    }
    return v;
  };
  return <T>(value: T) => walk(value) as T;
}

/** Whether `p` is `root` or below it, both absolute. */
export function isInsideDir(root: string, p: string): boolean {
  const rel = relative(root, p);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

/** The real path of `p`, or undefined when it does not resolve (missing, a dangling link). */
function realOf(p: string): string | undefined {
  try {
    return realpathSync(p);
  } catch {
    return undefined;
  }
}

/**
 * Where an `agent.yaml` argument points: the file itself, or `agent.yaml` in a directory.
 */
function locate(arg: string): { file: string } | { error: string } {
  let isDir: boolean;
  try {
    isDir = statSync(arg).isDirectory();
  } catch (err) {
    return { error: `${arg}: cannot read: ${errorMessage(err)}` };
  }
  return { file: resolve(isDir ? join(arg, 'agent.yaml') : arg) };
}

/** A path the daemon owns at run time, which the inventory does not list. */
export interface RuntimePath {
  why: string;
  /** False for what is never opened: the secrets, the database, the socket. */
  readable: boolean;
}

/** Paths the inventory must not list, with the reason; only some of them may be opened. */
function runtimePaths(agent: AgentConfig): ({ path: string } & RuntimePath)[] {
  const base = dirname(agent.file);
  const out = [
    { path: agent.db, why: 'the database', readable: false },
    { path: `${agent.db}-wal`, why: 'the database', readable: false },
    { path: `${agent.db}-shm`, why: 'the database', readable: false },
    { path: `${agent.db}-journal`, why: 'the database', readable: false },
    { path: agent.socket, why: 'the daemon socket', readable: false },
    { path: `${agent.socket}.net`, why: 'the proxy socket directory', readable: false },
    { path: agent.workDir, why: 'the agent work directory', readable: true },
  ];
  if (agent.secrets.backend === 'file') {
    out.push({
      path: resolve(base, agent.secrets.path),
      why: 'the secrets file, never read',
      readable: false,
    });
  }
  if (agent.secrets.backend === 'systemd-credentials' && agent.secrets.dir !== undefined) {
    out.push({
      path: resolve(base, agent.secrets.dir),
      why: 'the credentials directory, never read',
      readable: false,
    });
  }
  return out;
}

/** The files of one step whose content goes to a model: prompts, a result schema, skills. */
export function modelFiles(a: TaskAction): { path: string; kind: 'prompt' | 'schema' | 'skill' }[] {
  const out: { path: string; kind: 'prompt' | 'schema' | 'skill' }[] = [];
  if (
    (a.kind === 'llm' || a.kind === 'agent' || a.kind === 'chat') &&
    a.system_file !== undefined
  ) {
    out.push({ path: a.system_file, kind: 'prompt' });
  }
  if ((a.kind === 'llm' || a.kind === 'agent') && typeof a.output_schema === 'string') {
    out.push({ path: a.output_schema, kind: 'schema' });
  }
  if (a.kind === 'chat') {
    for (const s of a.skills ?? []) {
      out.push({ path: s, kind: 'skill' });
    }
  }
  return out;
}

/**
 * The words of an argument list that name a file in the tree: each argument, and each word
 * of one (`sh -c "scripts/a.sh x"`), resolved against `base`, that exists. Templates are
 * skipped: what they render to is not known.
 */
function namedFiles(argv: readonly string[], base: string, root: string): string[] {
  const out = new Set<string>();
  for (const arg of argv) {
    // Each shell word, with templates and `${VAR}` cut out and `@file`, `--opt=file` split.
    const words = arg.replace(/\$\{[^}]*\}/g, ' ').split(/[\s;&|()<>'"`$=,]+/);
    for (const raw of [arg, ...words]) {
      const word = raw.replace(/^@/, '');
      if (word === '' || word.includes('${') || word.startsWith('-')) {
        continue;
      }
      const abs = resolve(base, word);
      if (abs === root || !isInsideDir(root, abs)) {
        continue;
      }
      try {
        lstatSync(abs);
        out.add(abs);
      } catch {
        // not a file of the tree
      }
    }
  }
  return [...out];
}

/** The files a task refers to: prompts, result schemas, chat skills, scripts it runs. */
function taskReferences(
  task: TaskConfig,
  base: string,
  roots: readonly string[],
): { path: string; kind: ReferenceKind }[] {
  const out: { path: string; kind: ReferenceKind }[] = [];
  for (const { action } of taskActions(task, 'action')) {
    for (const f of modelFiles(action)) {
      out.push({ path: resolve(base, f.path), kind: f.kind });
    }
    if (action.kind === 'shell') {
      const cwd = action.cwd === undefined ? base : resolve(base, action.cwd);
      for (const root of roots) {
        for (const p of namedFiles(action.cmd, cwd, root)) {
          out.push({ path: p, kind: 'script' });
        }
      }
    }
  }
  return out;
}

/**
 * Loads and validates one side. Everything the configuration parses (agent.yaml, the tasks
 * files, the manifests) must lie inside the tree by its real path and must not be the
 * secrets file: a path that leads out is reported and not read, which fails the side.
 * Only then does `checkConfigFile` run, so the validator reads nothing outside the tree
 * either, except a chat skill directory written as a path outside it, which the daemon
 * would read as well.
 */
export function loadConfigTree(arg: string): TreeLoad {
  const located = locate(arg);
  if ('error' in located) {
    return { ok: false, usage: false, lines: [located.error] };
  }
  const agentFile = located.file;
  const root = dirname(agentFile);
  const realRoot = realOf(root);
  if (realRoot === undefined) {
    return { ok: false, usage: false, lines: [`${root}: cannot read the directory`] };
  }
  const leadsOut = (p: string): boolean => {
    if (!isInsideDir(root, p) && !isInsideDir(realRoot, p)) {
      return true;
    }
    const real = realOf(p);
    return real !== undefined && !isInsideDir(realRoot, real);
  };
  if (leadsOut(agentFile)) {
    return {
      ok: false,
      usage: false,
      lines: [`${agentFile}: leads out of ${root} (a symlink): not followed`],
    };
  }
  let text: string;
  try {
    text = readFileSync(agentFile, 'utf8');
  } catch (err) {
    return {
      ok: false,
      usage: false,
      lines: [`${agentFile}: cannot read file: ${errorMessage(err)}`],
    };
  }
  let doc: unknown;
  try {
    doc = parseYamlText(text);
  } catch {
    doc = undefined;
  }
  if (
    looksLikeManifest(doc) ||
    (doc !== null &&
      typeof doc === 'object' &&
      'tasks' in doc &&
      Array.isArray(doc.tasks) &&
      doc.tasks.some((t: unknown) => typeof t === 'object'))
  ) {
    return {
      ok: false,
      usage: true,
      lines: [
        `${agentFile}: not an agent.yaml: oa diff compares two agent.yaml files or the directories that hold them`,
      ],
    };
  }
  const parsed = parseAgent(text, agentFile);
  if (!parsed.ok) {
    return { ok: false, usage: false, lines: failedLines(agentFile) };
  }
  const agent = parsed.config;
  const secretPaths = runtimePaths(agent)
    .filter((r) => r.why.endsWith('never read'))
    .map((r) => realOf(r.path) ?? r.path);
  const isSecret = (p: string): boolean => {
    const real = realOf(p) ?? p;
    return secretPaths.some((s) => real === s || isInsideDir(s, real));
  };
  const configPaths = [...agent.tasks, ...agent.connectorPaths];
  // The listed paths first, so a directory that leads out is not even listed.
  for (const paths of [configPaths, () => expandConfigPaths(configPaths)]) {
    const refused: string[] = [];
    for (const p of typeof paths === 'function' ? paths() : paths) {
      if (leadsOut(p)) {
        refused.push(`${p}: leads out of ${root}: not followed`);
      } else if (isSecret(p)) {
        refused.push(`${p}: the secrets of this configuration: not read`);
      }
    }
    if (refused.length > 0) {
      return { ok: false, usage: false, lines: [...new Set(refused)] };
    }
  }
  const checks = checkConfigFile(agentFile);
  if (checks.some((c) => !c.ok)) {
    return {
      ok: false,
      usage: false,
      lines: checks.filter((c) => !c.ok).flatMap((c) => formatCheck(c)),
    };
  }
  const loaded = loadTasks(agent.tasks);
  const connectors = loadConnectors(agent.connectorPaths, agent.connectors);
  if (loaded.config === undefined || connectors.connectors === undefined) {
    // checkConfigFile passed, so this only happens when a file changed meanwhile.
    return {
      ok: false,
      usage: false,
      lines: [`${agentFile}: the configuration changed while it was read`],
    };
  }
  const relOf = (p: string): string | undefined => {
    const real = realOf(p);
    return real !== undefined && isInsideDir(realRoot, real) ? relative(realRoot, real) : undefined;
  };
  const configFiles = new Set<string>();
  for (const p of [agentFile, ...expandConfigPaths(configPaths)]) {
    const rel = relOf(p);
    if (rel !== undefined) {
      configFiles.add(rel);
    }
  }
  const references: TreeReference[] = [];
  const add = (path: string, kind: ReferenceKind, owner: TreeReference['owner']): void => {
    const lexicalInside = isInsideDir(root, path) || isInsideDir(realRoot, path);
    const rel = lexicalInside ? relOf(path) : undefined;
    const written = isInsideDir(root, path)
      ? relative(root, path)
      : isInsideDir(realRoot, path)
        ? relative(realRoot, path)
        : path;
    references.push({
      path,
      written,
      rel,
      linkOut: lexicalInside && rel === undefined && realOf(path) !== undefined,
      kind,
      owner,
    });
  };
  const roots = [...new Set([root, realRoot])];
  for (const task of loaded.config.tasks) {
    for (const r of taskReferences(task, root, roots)) {
      add(r.path, r.kind, { task: task.name });
    }
  }
  for (const c of connectors.connectors) {
    const base = c.cwd === undefined ? root : resolve(root, c.cwd);
    for (const r of roots) {
      for (const p of namedFiles(c.exec ?? [], base, r)) {
        add(p, 'program', { connector: c.name });
      }
    }
  }
  const raw = AgentFile.parse(doc ?? {});
  return {
    ok: true,
    tree: {
      arg,
      root,
      realRoot,
      agentFile,
      agent,
      raw,
      tasks: loaded.config.tasks,
      events: loaded.config.events ?? [],
      connectors: connectors.connectors,
      configFiles,
      references,
      excluded: excludedPaths(agent, root, realRoot),
    },
  };
}

function failedLines(file: string): string[] {
  return checkConfigFile(file)
    .filter((c) => !c.ok)
    .flatMap((c) => formatCheck(c));
}

/** `runtimePaths` inside the tree, relative to its real root. */
function excludedPaths(
  agent: AgentConfig,
  root: string,
  realRoot: string,
): Map<string, RuntimePath> {
  const out = new Map<string, RuntimePath>();
  for (const { path, why, readable } of runtimePaths(agent)) {
    for (const base of [root, realRoot]) {
      if (isInsideDir(base, path)) {
        const rel = relative(base, path);
        if (!out.has(rel)) {
          out.set(rel === '' ? '.' : rel, { why, readable });
        }
      }
    }
  }
  return out;
}

/** What the inventory of a tree holds. */
export interface TreeInventory {
  entries: Map<string, TreeEntry>;
  /** Set when the tree had more than `TREE_ENTRY_LIMIT` entries. */
  truncated: boolean;
}

/** Whether `rel` is `dir` or below it, both relative to one root. */
export function underRel(rel: string, dir: string): boolean {
  return rel === dir || rel.startsWith(`${dir}${sep}`);
}

/**
 * Lists every file under the tree's real root by `lstat`, never following a symlink, never
 * opening anything but a regular file, and skipping `.git` and `exclude` (paths relative to
 * the root, a directory with everything below it). A regular file is hashed whole, as a
 * stream, and its executable bit kept; a symlink is recorded with its target and whether
 * that target resolves outside the tree; a directory that cannot be listed is recorded as
 * unreadable.
 */
export function inventoryTree(realRoot: string, exclude: ReadonlySet<string>): TreeInventory {
  const entries = new Map<string, TreeEntry>();
  let truncated = false;
  const skipped = (rel: string): boolean =>
    rel === '.git' || [...exclude].some((x) => underRel(rel, x));
  const visit = (dir: string): void => {
    let names: string[];
    try {
      names = readdirSync(dir).sort();
    } catch {
      const rel = relative(realRoot, dir);
      entries.set(rel === '' ? '.' : rel, { kind: 'unreadable' });
      return;
    }
    for (const name of names) {
      if (truncated) {
        return;
      }
      const abs = join(dir, name);
      const rel = relative(realRoot, abs);
      if (skipped(rel)) {
        continue;
      }
      let st;
      try {
        st = lstatSync(abs);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        visit(abs);
        continue;
      }
      if (entries.size >= TREE_ENTRY_LIMIT) {
        truncated = true;
        return;
      }
      if (st.isSymbolicLink()) {
        let target = '';
        try {
          target = readlinkSync(abs);
        } catch {
          // recorded with an empty target
        }
        const real = realOf(abs);
        const lexical = resolve(dirname(abs), target);
        entries.set(rel, {
          kind: 'symlink',
          target,
          out:
            !isInsideDir(realRoot, lexical) || (real !== undefined && !isInsideDir(realRoot, real)),
        });
      } else if (st.isFile()) {
        entries.set(rel, {
          kind: 'file',
          size: st.size,
          hash: hashRegularFile(abs),
          exec: (st.mode & 0o111) !== 0,
        });
      } else {
        entries.set(rel, { kind: 'other' });
      }
    }
  };
  visit(realRoot);
  return { entries, truncated };
}

/**
 * The SHA-256 of a regular file, read as a stream, opened without following a symlink and
 * checked to be a regular file once open; undefined when it cannot be read.
 */
export function hashRegularFile(path: string): string | undefined {
  let fd: number;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch {
    return undefined;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      return undefined;
    }
    const hash = createHash('sha256');
    const buf = Buffer.alloc(64 * 1024);
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) {
        break;
      }
      hash.update(buf.subarray(0, n));
    }
    return hash.digest('hex');
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}
