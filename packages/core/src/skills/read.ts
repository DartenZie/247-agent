import { constants, realpathSync, statSync, type BigIntStats } from 'node:fs';
import { open, opendir, readlink, realpath, stat } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';

import { canonicalPath, isInsidePath, type ProtectedPath } from '../actions/sandbox.js';

/**
 * Reading files under a skill's directory for the `chat` action (docs/internal/chat-action.md,
 * "Skills"). Every check is on real paths and on the file actually opened: the path is
 * resolved and must lie inside the skill's real directory, the opened descriptor must be
 * the regular file that was checked (a swap between the check and the open fails), and it
 * must not be one of the daemon's own files by identity (a hard link or a spelling in
 * another case on a case-insensitive file system). Reads are asynchronous and bounded.
 */

/** Kernel file systems, whose "files" are not files (`/proc/self/environ`): never a skill. */
const PSEUDO = ['/proc', '/sys', '/dev'];

/** Opened without following a last-component link, without blocking (a FIFO) or a terminal. */
const OPEN_FLAGS =
  constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_NOCTTY;

const CHUNK = 64 * 1024;

const idOf = (s: BigIntStats): string => `${String(s.dev)}:${String(s.ino)}`;

async function idAt(path: string): Promise<string | undefined> {
  try {
    return idOf(await stat(path, { bigint: true }));
  } catch {
    return undefined;
  }
}

function idAtSync(path: string): string | undefined {
  try {
    return idOf(statSync(path, { bigint: true }));
  } catch {
    return undefined;
  }
}

/** The protected files by identity, as of when the guard was made. */
export interface Guard {
  readonly files: ReadonlySet<string>;
}

/** A guard over the protected paths that exist now (a socket not yet bound is skipped). */
export async function guardFor(paths: readonly ProtectedPath[]): Promise<Guard> {
  const ids = await Promise.all(paths.filter((p) => p.dir !== true).map((p) => idAt(p.path)));
  return { files: new Set(ids.filter((x) => x !== undefined)) };
}

/** `path` and each directory above it, as far as they exist. */
function upwards(path: string): string[] {
  const out: string[] = [];
  let p = canonicalPath(path);
  for (;;) {
    out.push(p);
    const parent = dirname(p);
    if (parent === p) {
      return out;
    }
    p = parent;
  }
}

/** What `rootProblem` compares: the paths and identities of a root and the protected paths. */
interface Facts {
  root: string;
  rootIds: (string | undefined)[];
  protected: { p: ProtectedPath; path: string; ids: (string | undefined)[] }[];
}

function judge(f: Facts): string | undefined {
  const rootId = f.rootIds[0];
  for (const { p, path, ids } of f.protected) {
    // By path, and by identity: a directory above the protected path is the root itself.
    if (isInsidePath(f.root, path) || (rootId !== undefined && ids.includes(rootId))) {
      return `contains the ${p.what} ${p.path}`;
    }
    const pid = ids[0];
    if (
      p.dir === true &&
      (isInsidePath(path, f.root) || (pid !== undefined && f.rootIds.includes(pid)))
    ) {
      return `lies inside the ${p.what} ${p.path}`;
    }
  }
  const pseudo = PSEUDO.find((d) => isInsidePath(d, f.root) || isInsidePath(f.root, d));
  if (pseudo !== undefined) {
    return isInsidePath(pseudo, f.root)
      ? `lies in the kernel's system files ${pseudo}`
      : `contains the kernel's system files ${pseudo}`;
  }
  return undefined;
}

/**
 * Why a directory cannot be a skill, or undefined: it holds one of the daemon's protected
 * paths (the database, the socket, `agent.yaml`, the secrets), lies inside a protected
 * directory, or is a kernel file system. `root` should be a real path.
 */
export async function rootProblem(
  root: string,
  paths: readonly ProtectedPath[],
): Promise<string | undefined> {
  const up = async (path: string): Promise<(string | undefined)[]> =>
    Promise.all(upwards(path).map(idAt));
  return judge({
    root: canonicalPath(root),
    rootIds: await up(root),
    protected: await Promise.all(
      paths.map(async (p) => ({ p, path: canonicalPath(p.path), ids: await up(p.path) })),
    ),
  });
}

/** `rootProblem` for `oa validate`, which checks synchronously. */
export function rootProblemSync(root: string, paths: readonly ProtectedPath[]): string | undefined {
  const up = (path: string): (string | undefined)[] => upwards(path).map(idAtSync);
  return judge({
    root: canonicalPath(root),
    rootIds: up(root),
    protected: paths.map((p) => ({ p, path: canonicalPath(p.path), ids: up(p.path) })),
  });
}

export type ReadResult =
  /** `bytes` holds at most the limit; `size` is what the file claimed when opened. */
  | { readonly kind: 'file'; readonly bytes: Buffer; readonly size: number }
  | { readonly kind: 'directory' }
  /** Missing, outside the root, not a regular file, or protected: never told apart. */
  | { readonly kind: 'none' };

const NONE: ReadResult = { kind: 'none' };

export interface ReadOptions {
  guard: Guard;
  signal: AbortSignal;
  /** A test seam: called between the check and the open. */
  beforeOpen?: (() => void | Promise<void>) | undefined;
}

async function realInside(root: string, path: string): Promise<string | undefined> {
  try {
    const real = await realpath(path);
    return isInsidePath(root, real) ? real : undefined;
  } catch {
    return undefined;
  }
}

/** Where an open descriptor really is, from the kernel (Linux); undefined elsewhere. */
async function descriptorPath(fd: number): Promise<string | undefined> {
  if (process.platform !== 'linux') {
    return undefined;
  }
  try {
    return await readlink(`/proc/self/fd/${String(fd)}`);
  } catch {
    return undefined;
  }
}

/**
 * Reads at most `max` bytes of `rel` under `root` (a real path whose `rootProblem` is
 * clean). `rel` must already be a plain relative path (`skillPath`); the checks here hold
 * whatever it names.
 */
export async function readInside(
  root: string,
  rel: string,
  max: number,
  opts: ReadOptions,
): Promise<ReadResult> {
  opts.signal.throwIfAborted();
  const target = join(root, rel);
  const real = await realInside(root, target);
  if (real === undefined) {
    return NONE;
  }
  let checked: BigIntStats;
  try {
    checked = await stat(real, { bigint: true });
  } catch {
    return NONE;
  }
  if (checked.isDirectory()) {
    return { kind: 'directory' };
  }
  if (!checked.isFile()) {
    return NONE;
  }
  await opts.beforeOpen?.();
  let fh;
  try {
    fh = await open(real, OPEN_FLAGS);
  } catch {
    return NONE;
  }
  try {
    const st = await fh.stat({ bigint: true });
    if (!st.isFile() || idOf(st) !== idOf(checked) || opts.guard.files.has(idOf(st))) {
      return NONE;
    }
    // The kernel's own answer where it gives one; else the name must still resolve inside
    // the root to this very file, so a swap and a swap back between the steps fails too.
    const where = await descriptorPath(fh.fd);
    if (where !== undefined && !isInsidePath(root, where)) {
      return NONE;
    }
    const again = await realInside(root, target);
    if (again === undefined || (await idAt(again)) !== idOf(st)) {
      return NONE;
    }
    const buf = Buffer.alloc(max);
    let n = 0;
    while (n < max) {
      opts.signal.throwIfAborted();
      const { bytesRead } = await fh.read(buf, n, Math.min(CHUNK, max - n), n);
      if (bytesRead === 0) {
        break;
      }
      n += bytesRead;
    }
    return { kind: 'file', bytes: buf.subarray(0, n), size: Number(st.size) };
  } finally {
    await fh.close();
  }
}

/**
 * The bytes as text, or undefined when they are not text: a NUL byte or invalid UTF-8.
 * `cut` says the bytes stop at a read limit, so a character cut in half at the end is
 * dropped rather than refused. A byte order mark is dropped.
 */
export function decodeText(bytes: Buffer, cut: boolean): string | undefined {
  if (bytes.includes(0)) {
    return undefined;
  }
  let end = bytes.length;
  if (cut) {
    // Back over continuation bytes to the lead byte of the last character.
    let i = end - 1;
    while (i >= 0 && i > end - 4 && ((bytes[i] ?? 0) & 0xc0) === 0x80) {
      i -= 1;
    }
    const lead = bytes[i] ?? 0;
    const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
    if (i >= 0 && i + need > end) {
      end = i;
    }
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(
      bytes.subarray(0, end),
    );
    return text;
  } catch {
    return undefined;
  }
}

export interface ListOptions {
  signal: AbortSignal;
  /** Paths returned at most. */
  maxFiles?: number | undefined;
  /** Directory entries looked at, at most. */
  maxEntries?: number | undefined;
  /** Directory levels below the root, at most. */
  maxDepth?: number | undefined;
}

/** The skill's own instructions file, which `load_skill` returns and never lists. */
export const SKILL_FILE = 'SKILL.md';

/**
 * The regular files under `root`, as sorted relative paths with `/`: hidden names (a
 * leading dot) and what lies below them left out, `SKILL.md` at the top left out, a link
 * listed only when it resolves to a regular file inside the root (a link to a directory is
 * not followed). Bounded by entries looked at, depth and the paths returned; `more` says a
 * bound cut the list.
 */
export async function listFiles(
  root: string,
  opts: ListOptions,
): Promise<{ files: string[]; more: boolean }> {
  const maxFiles = opts.maxFiles ?? 50;
  const maxEntries = opts.maxEntries ?? 1000;
  const maxDepth = opts.maxDepth ?? 6;
  const found: string[] = [];
  let seen = 0;
  let more = false;
  const queue: { dir: string; depth: number }[] = [{ dir: root, depth: 0 }];
  outer: for (let q = queue.shift(); q !== undefined; q = queue.shift()) {
    let handle;
    try {
      handle = await opendir(q.dir);
    } catch {
      continue;
    }
    try {
      for await (const d of handle) {
        opts.signal.throwIfAborted();
        seen += 1;
        if (seen > maxEntries) {
          more = true;
          break outer;
        }
        if (d.name.startsWith('.')) {
          continue;
        }
        const full = join(q.dir, d.name);
        const rel = relative(root, full).split(sep).join('/');
        if (d.isDirectory()) {
          if (q.depth + 1 < maxDepth) {
            queue.push({ dir: full, depth: q.depth + 1 });
          } else {
            more = true;
          }
        } else if (d.isFile() || (d.isSymbolicLink() && (await linkedFile(root, full)))) {
          if (rel !== SKILL_FILE) {
            found.push(rel);
          }
        }
      }
    } finally {
      // A `for await` that ran to its end closed the handle already.
      await handle.close().catch(() => undefined);
    }
  }
  found.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return { files: found.slice(0, maxFiles), more: more || found.length > maxFiles };
}

async function linkedFile(root: string, path: string): Promise<boolean> {
  const real = await realInside(root, path);
  if (real === undefined) {
    return false;
  }
  try {
    return (await stat(real)).isFile();
  } catch {
    return false;
  }
}

/** The real path of a directory, or undefined when there is none. */
export async function realDir(path: string): Promise<string | undefined> {
  try {
    const real = await realpath(path);
    return (await stat(real)).isDirectory() ? real : undefined;
  } catch {
    return undefined;
  }
}

/** `realDir` for `oa validate`. */
export function realDirSync(path: string): string | undefined {
  try {
    const real = realpathSync(path);
    return statSync(real).isDirectory() ? real : undefined;
  } catch {
    return undefined;
  }
}
