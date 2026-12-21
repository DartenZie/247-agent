import { existsSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';

import type { ProtectedPath } from '../actions/sandbox.js';
import type { ConfigIssue } from '../config/load.js';
import { errorMessage } from '../errors.js';
import { parseYamlText } from '../parse-text.js';
import {
  decodeText,
  guardFor,
  guardForSync,
  listFiles,
  readInside,
  readInsideSync,
  realDir,
  realDirSync,
  rootProblem,
  rootProblemSync,
  SKILL_FILE,
} from './read.js';

/**
 * Skills of the `chat` action (docs/internal/chat-action.md, "Skills"): a directory with a
 * `SKILL.md` whose YAML front matter has `name` and `description`, as in the repository's
 * `skills/`. The action lists directories, resolved against the config directory like
 * `system_file` but allowed anywhere (the packaged skills live in the install). This module
 * is the `skills` port of the action context: the runner reads skills only through it.
 */

export { SKILL_FILE };

/** Skills one action may list. */
export const MAX_SKILLS = 32;
/** What the index reads of a `SKILL.md`: its front matter must end within it. */
export const HEAD_BYTES = 16 * 1024;
/** What one read of a skill's file takes at most, whatever the file's size. */
export const FILE_BYTES = 256 * 1024;

/** The Agent Skills rule for a name: lowercase letters, digits, single hyphens inside. */
const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const NAME_MAX = 64;

/** A message the model may read: it names nothing outside the skill. */
export class SkillError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SkillError';
  }
}

export interface SkillSummary {
  readonly name: string;
  readonly description: string;
}

export interface SkillIndex {
  /** Sorted by name; of two with one name, the first listed. */
  readonly skills: readonly SkillSummary[];
  /** The listed directories that give no skill, for the log: with paths, never for the model. */
  readonly problems: readonly { readonly dir: string; readonly message: string }[];
}

export interface LoadedSkill extends SkillSummary {
  /** `SKILL.md` after its front matter. */
  readonly instructions: string;
  /** Bytes of `SKILL.md` past the read limit, not in `instructions`. */
  readonly omitted: number;
  /** Its other files, as `listFiles` gives them. */
  readonly files: readonly string[];
  readonly moreFiles: boolean;
}

export interface SkillFile {
  readonly text: string;
  /** Bytes past the read limit, not in `text`. */
  readonly omitted: number;
}

/**
 * The `skills` port (`ActionContext.skills`). `dirs` is the action's `skills` list as
 * written; every call reads the files again, so an edit applies at the next call and a
 * reload's new list at the next turn. Errors the model may read are `SkillError`.
 */
export interface SkillsPort {
  index(dirs: readonly string[], signal: AbortSignal): Promise<SkillIndex>;
  load(dirs: readonly string[], name: string, signal: AbortSignal): Promise<LoadedSkill>;
  readFile(
    dirs: readonly string[],
    name: string,
    path: string,
    signal: AbortSignal,
  ): Promise<SkillFile>;
}

export type ParsedSkill =
  { ok: true; name: string; description: string; body: string } | { ok: false; message: string };

/**
 * A `SKILL.md`: `---`, YAML with a `name` (the Agent Skills rule) and a non-empty
 * `description`, `---` within the first `HEAD_BYTES`, then the instructions. Other front
 * matter keys are ignored. The YAML is parsed without the unique-key check, whose cost
 * grows with the square of the keys, and without the library's own warnings on stderr.
 */
export function parseSkill(text: string): ParsedSkill {
  const lines = text.split('\n');
  if (lines[0]?.replace(/^\uFEFF/, '').trimEnd() !== '---') {
    return { ok: false, message: `${SKILL_FILE} must start with a --- front matter line` };
  }
  const end = lines.findIndex((l, i) => i > 0 && l.trimEnd() === '---');
  const head = end < 0 ? text : lines.slice(0, end + 1).join('\n');
  if (Buffer.byteLength(head, 'utf8') > HEAD_BYTES) {
    return {
      ok: false,
      message: `${SKILL_FILE} front matter must end with a --- line within the first ${String(HEAD_BYTES / 1024)} KiB`,
    };
  }
  if (end < 0) {
    return { ok: false, message: `${SKILL_FILE} front matter has no closing --- line` };
  }
  let meta: unknown;
  try {
    meta = parseYamlText(lines.slice(1, end).join('\n'), { uniqueKeys: false, lenient: true });
  } catch (err) {
    return { ok: false, message: `${SKILL_FILE} front matter: ${errorMessage(err)}` };
  }
  const m = meta !== null && typeof meta === 'object' && !Array.isArray(meta) ? meta : {};
  const name = (m as Record<string, unknown>).name;
  const description = (m as Record<string, unknown>).description;
  if (typeof name !== 'string' || !NAME.test(name) || name.length > NAME_MAX) {
    const shown =
      typeof name === 'string'
        ? `"${name.slice(0, 80)}"`
        : name === undefined
          ? 'none'
          : 'not text';
    return {
      ok: false,
      message: `${SKILL_FILE} needs a name of lowercase letters, digits and single hyphens, at most ${String(NAME_MAX)} characters; it has ${shown}`,
    };
  }
  if (typeof description !== 'string' || description.trim() === '') {
    return { ok: false, message: `${SKILL_FILE} of skill "${name}" needs a description` };
  }
  return {
    ok: true,
    name,
    description: description.trim(),
    body: lines
      .slice(end + 1)
      .join('\n')
      .replace(/^\s*\n/, ''),
  };
}

/**
 * A path a model asked for, as segments: relative, no `..`, `.` or hidden segment (a leading
 * dot: `.git`, `.env`), no backslash or NUL. Undefined when it is not one. The real-path
 * checks hold whatever passes; this keeps out what never names a file of the skill.
 */
export function skillPath(path: string): string | undefined {
  if (path.length === 0 || path.length > 512 || isAbsolute(path)) {
    return undefined;
  }
  const parts = path.split('/').filter((p) => p !== '');
  if (
    parts.length === 0 ||
    parts.length > 16 ||
    parts.some((p) => p.startsWith('.') || p.includes('\\') || p.includes('\0'))
  ) {
    return undefined;
  }
  return parts.join('/');
}

export interface SkillsPortOptions {
  /** The agent.yaml directory: what relative `skills` entries resolve against. */
  configDir: string;
  /** What no skill may hold or reach (`skillProtectedPaths`). */
  protected: readonly ProtectedPath[];
  /** A test seam, between the check of a file and its open. */
  beforeOpen?: ((path: string) => void | Promise<void>) | undefined;
}

interface Found {
  root: string;
  name: string;
  description: string;
}

/** Front matters kept by the stamp of their `SKILL.md`; cleared whole when full. */
const CACHE_MAX = 256;

export function createSkillsPort(o: SkillsPortOptions): SkillsPort {
  /** What each `SKILL.md` said, by its identity and version: unchanged files are not parsed again. */
  const parsed = new Map<string, ParsedSkill>();
  const read = async (
    root: string,
    rel: string,
    max: number,
    signal: AbortSignal,
    skip?: (stamp: string) => boolean,
  ) =>
    readInside(root, rel, max, {
      guard: await guardFor(o.protected),
      signal,
      beforeOpen: o.beforeOpen === undefined ? undefined : () => o.beforeOpen?.(rel),
      skip,
    });

  /** The skill a listed directory holds, or why it holds none. */
  const open = async (dir: string, signal: AbortSignal): Promise<Found | string> => {
    const root = await realDir(resolve(o.configDir, dir));
    if (root === undefined) {
      return 'not a directory';
    }
    const problem = await rootProblem(root, o.protected);
    if (problem !== undefined) {
      return problem;
    }
    const head = await read(root, SKILL_FILE, HEAD_BYTES, signal, (stamp) => parsed.has(stamp));
    if (head.kind !== 'file') {
      return `no readable ${SKILL_FILE}`;
    }
    let skill = parsed.get(head.stamp);
    if (skill === undefined || head.skipped !== true) {
      const text = decodeText(head.bytes, head.size > head.bytes.length);
      skill =
        text === undefined ? { ok: false, message: `${SKILL_FILE} is not text` } : parseSkill(text);
      if (parsed.size >= CACHE_MAX) {
        parsed.clear();
      }
      parsed.set(head.stamp, skill.ok ? { ...skill, body: '' } : skill);
    }
    return skill.ok ? { root, name: skill.name, description: skill.description } : skill.message;
  };

  const find = async (dirs: readonly string[], name: string, signal: AbortSignal) => {
    for (const dir of dirs) {
      const f = await open(dir, signal);
      if (typeof f !== 'string' && f.name === name) {
        return f;
      }
    }
    throw new SkillError(`there is no skill named "${name}"`);
  };

  return {
    async index(dirs, signal) {
      const skills: SkillSummary[] = [];
      const problems: { dir: string; message: string }[] = [];
      for (const dir of dirs) {
        const f = await open(dir, signal);
        if (typeof f === 'string') {
          problems.push({ dir, message: f });
        } else if (skills.some((s) => s.name === f.name)) {
          problems.push({ dir, message: `another listed skill is named "${f.name}"` });
        } else {
          skills.push({ name: f.name, description: f.description });
        }
      }
      skills.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      return { skills, problems };
    },

    async load(dirs, name, signal) {
      const f = await find(dirs, name, signal);
      const r = await read(f.root, SKILL_FILE, FILE_BYTES, signal);
      const text = r.kind === 'file' ? decodeText(r.bytes, r.size > r.bytes.length) : undefined;
      const parsed = text === undefined ? undefined : parseSkill(text);
      if (r.kind !== 'file' || parsed?.ok !== true) {
        throw new SkillError(`skill "${name}" cannot be read right now`);
      }
      const { files, more } = await listFiles(f.root, { signal });
      return {
        name,
        description: parsed.description,
        instructions: parsed.body,
        omitted: Math.max(0, r.size - r.bytes.length),
        files,
        moreFiles: more,
      };
    },

    async readFile(dirs, name, path, signal) {
      const rel = skillPath(path);
      if (rel === undefined) {
        throw new SkillError(
          'a path names a file inside the skill, as load_skill lists it: relative, without "..", hidden parts or NUL',
        );
      }
      const f = await find(dirs, name, signal);
      const r = await read(f.root, rel, FILE_BYTES, signal);
      if (r.kind === 'directory') {
        throw new SkillError(
          `"${rel}" is a directory of skill "${name}"; load_skill lists its files`,
        );
      }
      if (r.kind === 'none') {
        throw new SkillError(`skill "${name}" has no readable file "${rel}"`);
      }
      const text = decodeText(r.bytes, r.size > r.bytes.length);
      if (text === undefined) {
        throw new SkillError(`"${rel}" of skill "${name}" is not a text file`);
      }
      return { text, omitted: Math.max(0, r.size - r.bytes.length) };
    },
  };
}

/** What `skillProtectedPaths` reads of agent.yaml (`AgentConfig`, resolved paths). */
export interface SkillHostConfig {
  /** `agent.yaml` itself; its directory is the configuration directory. */
  file: string;
  /** Tasks files and directories. */
  tasks: readonly string[];
  /** Connector manifest files and directories. */
  connectorPaths: readonly string[];
  /** `defaults.agent.work_dir`, resolved. */
  workDir: string;
  secrets: { backend: string; dir?: string | undefined };
}

/**
 * What no skill directory may be, hold or reach: the daemon's protected paths
 * (`protectedPaths`: the database, the socket, the proxy sockets, `agent.yaml`, a `file`
 * secrets file), the database's journal files, the configuration directory, the tasks
 * files and the manifests, `work_dir` (which agents write, so not even a skill inside it),
 * and the credentials directory of a `systemd-credentials` backend when it is known: its
 * `dir`, else `$CREDENTIALS_DIRECTORY`, which only the daemon under its unit has. A skill
 * may lie inside the configuration directory (`skills/<name>`).
 */
export function skillProtectedPaths(
  base: readonly ProtectedPath[],
  config: SkillHostConfig,
  env: NodeJS.ProcessEnv,
): ProtectedPath[] {
  const out = [...base];
  for (const p of base) {
    if (p.what === 'database') {
      for (const suffix of ['-wal', '-shm', '-journal']) {
        out.push({ path: `${p.path}${suffix}`, what: 'database' });
      }
    }
  }
  out.push({ path: dirname(config.file), what: 'configuration directory' });
  out.push(...config.tasks.map((path) => ({ path, what: 'tasks file' })));
  out.push(...config.connectorPaths.map((path) => ({ path, what: 'connector manifests' })));
  out.push({ path: config.workDir, what: 'agent work directory', dir: true });
  const creds =
    config.secrets.backend === 'systemd-credentials'
      ? (config.secrets.dir ?? env.CREDENTIALS_DIRECTORY)
      : undefined;
  if (creds !== undefined && creds !== '') {
    out.push({ path: creds, what: 'credentials directory', dir: true });
  }
  return out;
}

/** Characters of a description the index shows; `oa validate` warns about a longer one. */
export const DESCRIPTION_CHARS = 1024;

/** What `oa validate` makes of one listed directory. */
type Inspected =
  { kind: 'issue'; message: string } | { kind: 'skill'; name: string; description: string };

function inspectDir(
  dir: string,
  ctx: { configDir: string; protected: readonly ProtectedPath[] },
): Inspected {
  const abs = resolve(ctx.configDir, dir);
  if (!existsSync(abs)) {
    return { kind: 'issue', message: `skill directory not found: ${abs}` };
  }
  const root = realDirSync(abs);
  if (root === undefined) {
    return { kind: 'issue', message: `${abs} is a file, not a skill directory` };
  }
  const problem = rootProblemSync(root, ctx.protected);
  if (problem !== undefined) {
    return {
      kind: 'issue',
      message: `skill directory ${abs} ${problem}, which the chat assistant must never read: list the skill's own directory`,
    };
  }
  // By the rules the daemon reads it with: a SKILL.md that links out of the skill, or to a
  // protected file, is no SKILL.md.
  const head = readInsideSync(root, SKILL_FILE, HEAD_BYTES, guardForSync(ctx.protected));
  if (head.kind !== 'file') {
    return {
      kind: 'issue',
      message: `no ${SKILL_FILE} in ${abs} (a link out of the skill directory does not count)`,
    };
  }
  const text = decodeText(head.bytes, head.size > head.bytes.length);
  const parsed =
    text === undefined
      ? { ok: false as const, message: `${SKILL_FILE} is not UTF-8 text` }
      : parseSkill(text);
  return parsed.ok
    ? { kind: 'skill', name: parsed.name, description: parsed.description }
    : { kind: 'issue', message: `${parsed.message} (${abs})` };
}

/**
 * `oa validate` (and the daemon at start and on reload) for a `chat` action's `skills`:
 * each entry is a directory, resolved against the config directory, that holds none of the
 * protected paths and has a `SKILL.md`, read by the daemon's rules, with a name and a
 * description; no two share a name.
 */
export function checkSkillDirs(
  dirs: readonly string[],
  ctx: { configDir: string; protected: readonly ProtectedPath[] },
  at: string,
): ConfigIssue[] {
  const issues: ConfigIssue[] = [];
  const names = new Map<string, number>();
  dirs.forEach((dir, i) => {
    const path = `${at}[${String(i)}]`;
    const r = inspectDir(dir, ctx);
    if (r.kind === 'issue') {
      issues.push({ path, message: r.message });
      return;
    }
    const first = names.get(r.name);
    if (first !== undefined) {
      issues.push({
        path,
        message: `skill name "${r.name}" is also the name of ${at}[${String(first)}]`,
      });
      return;
    }
    names.set(r.name, i);
  });
  return issues;
}

/** Warnings, not errors: a description longer than the index shows (`DESCRIPTION_CHARS`). */
export function skillDirWarnings(
  dirs: readonly string[],
  ctx: { configDir: string; protected: readonly ProtectedPath[] },
  at: string,
): ConfigIssue[] {
  const out: ConfigIssue[] = [];
  dirs.forEach((dir, i) => {
    const r = inspectDir(dir, ctx);
    if (r.kind === 'skill' && r.description.length > DESCRIPTION_CHARS) {
      out.push({
        path: `${at}[${String(i)}]`,
        message: `the description of skill "${r.name}" has ${String(r.description.length)} characters; the model sees the first ${String(DESCRIPTION_CHARS)}`,
      });
    }
  });
  return out;
}
