import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

import type { ZodError } from 'zod';

import { errorMessage } from '../errors.js';
import { parseYamlText } from '../parse-text.js';
import { aliasWarning, tasksFileAliases, type AliasUse } from './aliases.js';
import { loadManifestFile, type ConnectorConfig } from './connector.js';
import { nameClashes } from './display-name.js';
import { locateIssues } from './locate.js';
import {
  TasksFile,
  type EventNameConfig,
  type TaskConfig,
  type TasksFileConfig,
} from './schema.js';
import { readConfigText } from './read-file.js';

export interface ConfigIssue {
  /** Dotted/indexed path like `tasks[1].trigger.filter`; empty for file-level problems. */
  path: string;
  message: string;
  /** The `name` of the task the path is in, for an issue in a tasks file. */
  task?: string;
  /** 1-based line of the offending key, when the file holds the path. */
  line?: number;
}

export type LoadResult =
  | {
      ok: true;
      file: string;
      config: TasksFileConfig;
      /** Adds `task` and `line` to issues found later in this file (`locateIssues`). */
      locate: (issues: readonly ConfigIssue[]) => ConfigIssue[];
      /** One warning per older field name the file uses (`config/aliases.ts`), located. */
      aliases: ConfigIssue[];
    }
  | { ok: false; file: string; issues: ConfigIssue[] };

/** A zod-style path as an issue path: `tasks[1].trigger.filter`. */
export function formatPath(path: readonly PropertyKey[]): string {
  let out = '';
  for (const p of path) {
    if (typeof p === 'number') {
      out += `[${String(p)}]`;
    } else {
      out += out === '' ? String(p) : `.${String(p)}`;
    }
  }
  return out;
}

export function issuesFromZod(err: ZodError): ConfigIssue[] {
  return err.issues.map((i) => ({ path: formatPath(i.path), message: i.message }));
}

/** Parses and validates the YAML text of a tasks file. Never throws. */
export function parseTasks(text: string, file: string): LoadResult {
  let doc: unknown;
  try {
    doc = parseYamlText(text);
  } catch (err) {
    return { ok: false, file, issues: [{ path: '', message: errorMessage(err) }] };
  }
  const result = TasksFile.safeParse(doc);
  const uses = tasksFileAliases(doc);
  if (!result.success) {
    const issues = issuesFromZod(result.error).map((i) => ({
      ...i,
      path: asWritten(i.path, uses),
    }));
    return { ok: false, file, issues: locateIssues(text, issues) };
  }
  const locate = (issues: readonly ConfigIssue[]): ConfigIssue[] => locateIssues(text, issues);
  const aliases = uses.map((use) => ({
    path: formatPath(use.path),
    message: aliasWarning(use),
  }));
  return { ok: true, file, config: result.data, locate, aliases: locate(aliases) };
}

/**
 * An issue path in the file as written: an issue inside a value given under an older name
 * (`tasks[0].trigger.type[1]`, found after normalising) is reported at that name
 * (`tasks[0].trigger.type_any[1]`), so its line is found and the path matches the text.
 */
function asWritten(path: string, uses: readonly AliasUse[]): string {
  for (const use of uses) {
    const now = formatPath(use.newPath);
    if (path === now || path.startsWith(`${now}.`) || path.startsWith(`${now}[`)) {
      return formatPath(use.path) + path.slice(now.length);
    }
  }
  return path;
}

/** Reads and validates a tasks file. Never throws; a missing file is an issue. */
export function loadTasksFile(path: string): LoadResult {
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
  return parseTasks(text, path);
}

const YAML_FILE = /\.ya?ml$/;

/** A config path after expansion; `unreadable` is why a directory could not be listed. */
interface ConfigPath {
  file: string;
  unreadable?: string;
}

/**
 * Expands each path to itself (a file) or to its `*.yaml` files in name order (a
 * directory such as `tasks.d`). Never throws: a missing path is returned as is so the
 * loader reports it, and a directory that cannot be listed comes back with the reason.
 */
function listConfigPaths(paths: readonly string[]): ConfigPath[] {
  const out: ConfigPath[] = [];
  for (const p of paths) {
    let isDir = false;
    try {
      isDir = statSync(p).isDirectory();
    } catch {
      // reported by the loader as unreadable
    }
    if (!isDir) {
      out.push({ file: p });
      continue;
    }
    let names: string[];
    try {
      names = readdirSync(p).sort();
    } catch (err) {
      out.push({ file: p, unreadable: errorMessage(err) });
      continue;
    }
    for (const name of names) {
      if (YAML_FILE.test(name)) {
        out.push({ file: join(p, name) });
      }
    }
  }
  return out;
}

/**
 * Expands each path to itself (a file) or to its `*.yaml` files in name order (a
 * directory such as `tasks.d`). A missing path, or a directory that cannot be listed, is
 * returned as is so the loader reports it.
 */
export function expandConfigPaths(paths: readonly string[]): string[] {
  return listConfigPaths(paths).map((p) => p.file);
}

function unreadableDir(file: string, reason: string): Extract<LoadResult, { ok: false }> {
  return { ok: false, file, issues: [{ path: '', message: `cannot read directory: ${reason}` }] };
}

/** Every file's result plus, when all pass, the merged config. */
export interface TasksLoadResult {
  ok: boolean;
  files: LoadResult[];
  /** Merged tasks and event names of every file, in file order; only when `ok`. */
  config?: TasksFileConfig;
}

/**
 * Loads and merges tasks files and `tasks.d` directories (docs/internal/architecture.md, docs/internal/config.md). A task
 * name or an event type's display name defined in two files is an issue on the second file. At least one task is required.
 */
export function loadTasks(paths: readonly string[]): TasksLoadResult {
  const files = listConfigPaths(paths).map((p) =>
    p.unreadable === undefined ? loadTasksFile(p.file) : unreadableDir(p.file, p.unreadable),
  );
  if (files.length === 0) {
    return {
      ok: false,
      files: [
        {
          ok: false,
          file: paths[0] ?? '',
          issues: [{ path: '', message: 'no tasks files found' }],
        },
      ],
    };
  }
  const seen = new Map<string, string>();
  const tasks: TaskConfig[] = [];
  const clashes = nameClashes();
  const events: EventNameConfig[] = [];
  const named = new Map<string, string>();
  let ok = true;
  const results: LoadResult[] = [];
  for (const r of files) {
    if (!r.ok) {
      ok = false;
      results.push(r);
      continue;
    }
    const issues: ConfigIssue[] = [];
    r.config.tasks.forEach((t, i) => {
      const first = seen.get(t.name);
      if (first !== undefined) {
        issues.push({
          path: `tasks[${String(i)}].name`,
          message: `duplicate task name "${t.name}" (also defined in ${first})`,
        });
      } else {
        seen.set(t.name, r.file);
        tasks.push(t);
        for (const { field, message } of clashes(t)) {
          issues.push({ path: `tasks[${String(i)}].${field}`, message });
        }
      }
    });
    r.config.events?.forEach((e, i) => {
      const first = named.get(e.type);
      if (first !== undefined) {
        issues.push({
          path: `events[${String(i)}].type`,
          message: `event type "${e.type}" is named twice (also in ${first})`,
        });
      } else {
        named.set(e.type, r.file);
        events.push(e);
      }
    });
    if (issues.length > 0) {
      ok = false;
      results.push({ ok: false, file: r.file, issues: r.locate(issues) });
    } else {
      results.push(r);
    }
  }
  if (!ok) {
    return { ok, files: results };
  }
  return {
    ok,
    files: results,
    config: { tasks, ...(events.length === 0 ? {} : { events }) },
  };
}

export interface ConnectorsLoadResult {
  ok: boolean;
  files: { ok: boolean; file: string; name?: string; issues?: ConfigIssue[] }[];
  /** All manifests, inline ones first; only when `ok`. */
  connectors?: ConnectorConfig[];
}

/**
 * Loads manifest files/directories and merges them with inline manifests. Names must be
 * unique, and a `poller` must name a process connector that serves its op.
 */
export function loadConnectors(
  paths: readonly string[],
  inline: readonly ConnectorConfig[] = [],
): ConnectorsLoadResult {
  const seen = new Map<string, string>();
  const all: { config: ConnectorConfig; file: string }[] = [];
  /** Every file in load order, with the issues found in it so far. */
  const entries: { file: string; name?: string; issues: ConfigIssue[] }[] = [];
  const entry = (file: string): { file: string; name?: string; issues: ConfigIssue[] } => {
    let e = entries.find((x) => x.file === file);
    if (e === undefined) {
      e = { file, issues: [] };
      entries.push(e);
    }
    return e;
  };
  const add = (c: ConnectorConfig, file: string): void => {
    const first = seen.get(c.name);
    if (first !== undefined) {
      entry(file).issues.push({
        path: 'name',
        message: `duplicate connector name "${c.name}" (also defined in ${first})`,
      });
      return;
    }
    seen.set(c.name, file);
    all.push({ config: c, file });
    entry(file).name = c.name;
  };
  for (const c of inline) {
    add(c, c.file);
  }
  for (const { file, unreadable } of listConfigPaths(paths)) {
    const r = unreadable === undefined ? loadManifestFile(file) : unreadableDir(file, unreadable);
    if (r.ok) {
      add(r.config, file);
    } else {
      entry(file).issues.push(...r.issues);
    }
  }
  for (const { config, file } of all) {
    const issue = checkPollerTarget(config, all);
    if (issue !== null) {
      entry(file).issues.push(issue);
    }
  }
  const files: ConnectorsLoadResult['files'] = entries.map((e) =>
    e.issues.length === 0
      ? { ok: true, file: e.file, ...(e.name === undefined ? {} : { name: e.name }) }
      : { ok: false, file: e.file, issues: e.issues },
  );
  const ok = files.every((f) => f.ok);
  return ok ? { ok, files, connectors: all.map((c) => c.config) } : { ok, files };
}

/** A poller's `config.connector`/`op` must resolve to a non-built-in `stdio` connector that serves the op. */
function checkPollerTarget(
  c: ConnectorConfig,
  all: readonly { config: ConnectorConfig }[],
): ConfigIssue | null {
  if (c.builtin !== 'poller') {
    return null;
  }
  const { connector, op } = c.config as { connector: string; op: string };
  const target = all.find((x) => x.config.name === connector)?.config;
  if (target === undefined) {
    return { path: 'config.connector', message: `unknown connector "${connector}"` };
  }
  if (target.builtin !== undefined || target.transport !== 'stdio') {
    return { path: 'config.connector', message: `connector "${connector}" serves no ops` };
  }
  if (target.ops.length > 0 && !target.ops.includes(op)) {
    return {
      path: 'config.op',
      message: `op "${op}" is not in the ops of connector "${connector}"`,
    };
  }
  return null;
}
