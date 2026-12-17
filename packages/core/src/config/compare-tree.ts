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
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { parse as parseYaml } from 'yaml';

import { errorMessage } from '../errors.js';
import { AgentFile, parseAgent, type AgentConfig, type AgentFileConfig } from './agent.js';
import { checkConfigFile, formatCheck } from './check.js';
import { looksLikeManifest, type ConnectorConfig } from './connector.js';
import { expandConfigPaths, loadConnectors, loadTasks } from './load.js';
import type { TaskConfig } from './schema.js';
import { taskActions } from './walk.js';

/** Entries the inventory lists at most per tree; past it the rest is reported as not compared. */
export const TREE_ENTRY_LIMIT = 20_000;
/** Files larger than this are compared by size, not by content. */
export const TREE_HASH_LIMIT = 32 * 1024 * 1024;

/** One entry of a tree's inventory, by its path relative to the tree. */
export type TreeEntry =
  | { kind: 'file'; size: number; hash: string | undefined }
  | { kind: 'symlink'; target: string; out: boolean }
  | { kind: 'other' };

/** A file the configuration refers to (a prompt, a schema, a skill directory) and who does. */
export interface TreeReference {
  /** As written in the task, resolved against the tree. */
  path: string;
  /** Path relative to the tree's real root; undefined when it lies outside. */
  rel: string | undefined;
  /** Set when the written path is inside but its real path is not: a symlink leads out. */
  linkOut: boolean;
  kind: 'prompt' | 'schema' | 'skill';
  task: string;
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
  connectors: ConnectorConfig[];
  /** Real paths, relative to `realRoot`, of `agent.yaml`, the tasks files and the manifests. */
  configFiles: Set<string>;
  references: TreeReference[];
  /**
   * Paths relative to `realRoot` the inventory skips, with why: the secrets file and
   * directory, the database, the socket and the agent work directory.
   */
  excluded: Map<string, string>;
}

export type TreeLoad =
  | { ok: true; tree: ConfigTree }
  /** `usage`: the argument is not an agent.yaml or a directory holding one. */
  | { ok: false; usage: boolean; lines: string[] };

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

/** Paths the inventory must not open, relative to the tree, with the reason. */
function runtimePaths(agent: AgentConfig): { path: string; why: string }[] {
  const base = dirname(agent.file);
  const out = [
    { path: agent.db, why: 'the database' },
    { path: `${agent.db}-wal`, why: 'the database' },
    { path: `${agent.db}-shm`, why: 'the database' },
    { path: `${agent.db}-journal`, why: 'the database' },
    { path: agent.socket, why: 'the daemon socket' },
    { path: `${agent.socket}.net`, why: 'the proxy socket directory' },
    { path: agent.workDir, why: 'the agent work directory' },
  ];
  if (agent.secrets.backend === 'file') {
    out.push({ path: resolve(base, agent.secrets.path), why: 'the secrets file, never read' });
  }
  if (agent.secrets.backend === 'systemd-credentials' && agent.secrets.dir !== undefined) {
    out.push({
      path: resolve(base, agent.secrets.dir),
      why: 'the credentials directory, never read',
    });
  }
  return out;
}

/** The files a task refers to: prompts, result schemas and chat skill directories. */
function taskReferences(
  task: TaskConfig,
  base: string,
): { path: string; kind: TreeReference['kind'] }[] {
  const out: { path: string; kind: TreeReference['kind'] }[] = [];
  for (const { action } of taskActions(task, 'action')) {
    if (
      (action.kind === 'llm' || action.kind === 'agent' || action.kind === 'chat') &&
      action.system_file !== undefined
    ) {
      out.push({ path: resolve(base, action.system_file), kind: 'prompt' });
    }
    if (action.kind === 'agent' && action.result.schema !== undefined) {
      out.push({ path: resolve(base, action.result.schema), kind: 'schema' });
    }
    if (action.kind === 'chat') {
      for (const s of action.skills ?? []) {
        out.push({ path: resolve(base, s), kind: 'skill' });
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
    doc = parseYaml(text);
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
  for (const task of loaded.config.tasks) {
    for (const r of taskReferences(task, root)) {
      const lexicalInside = isInsideDir(root, r.path) || isInsideDir(realRoot, r.path);
      const rel = lexicalInside ? relOf(r.path) : undefined;
      references.push({
        path: r.path,
        rel,
        linkOut: lexicalInside && rel === undefined && realOf(r.path) !== undefined,
        kind: r.kind,
        task: task.name,
      });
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
function excludedPaths(agent: AgentConfig, root: string, realRoot: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const { path, why } of runtimePaths(agent)) {
    for (const base of [root, realRoot]) {
      if (isInsideDir(base, path)) {
        const rel = relative(base, path);
        if (rel !== '' && !out.has(rel)) {
          out.set(rel, why);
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

/**
 * Lists every file under the tree's real root by `lstat`, never following a symlink, never
 * opening anything but a regular file, and skipping `.git` and `exclude` (paths relative to
 * the root, a directory with everything below it). A regular file is hashed up to
 * `TREE_HASH_LIMIT` bytes; a symlink is recorded with its target and whether that target
 * resolves outside the tree.
 */
export function inventoryTree(realRoot: string, exclude: ReadonlySet<string>): TreeInventory {
  const entries = new Map<string, TreeEntry>();
  let truncated = false;
  const skipped = (rel: string): boolean =>
    rel === '.git' || [...exclude].some((x) => rel === x || rel.startsWith(`${x}${sep}`));
  const visit = (dir: string): void => {
    let names: string[];
    try {
      names = readdirSync(dir).sort();
    } catch {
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
        entries.set(rel, { kind: 'file', size: st.size, hash: hashRegularFile(abs) });
      } else {
        entries.set(rel, { kind: 'other' });
      }
    }
  };
  visit(realRoot);
  return { entries, truncated };
}

/**
 * The SHA-256 of a regular file, opened without following a symlink and checked to be a
 * regular file once open; undefined when it cannot be read or is larger than
 * `TREE_HASH_LIMIT`.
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
    if (!st.isFile() || st.size > TREE_HASH_LIMIT) {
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
