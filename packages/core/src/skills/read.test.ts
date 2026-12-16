import { execFileSync } from 'node:child_process';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  decodeText,
  guardFor,
  listFiles,
  readInside,
  rootProblem,
  rootProblemSync,
  type Guard,
} from './read.js';

let base: string;
let root: string;
let outside: string;
let guard: Guard;
const signal = new AbortController().signal;

beforeEach(async () => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'oa-skill-read-')));
  root = join(base, 'skill');
  outside = join(base, 'private');
  mkdirSync(join(root, 'references'), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(root, 'SKILL.md'), '---\nname: s\ndescription: d\n---\nbody\n');
  writeFileSync(join(root, 'references', 'a.md'), 'alpha');
  writeFileSync(join(outside, 'secret.txt'), 'outside secret');
  writeFileSync(join(outside, 'agent.yaml'), 'db: state.db');
  guard = await guardFor([{ path: join(outside, 'agent.yaml'), what: 'config file' }]);
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

const read = (rel: string, max = 1024, hooks?: { beforeOpen?: () => void }) =>
  readInside(root, rel, max, { guard, signal, ...hooks });

const text = async (rel: string): Promise<string | undefined> => {
  const r = await read(rel);
  return r.kind === 'file' ? r.bytes.toString('utf8') : r.kind;
};

describe('readInside', () => {
  it('reads a file of the skill', async () => {
    expect(await text('references/a.md')).toBe('alpha');
  });

  it('follows a symlink that stays inside the skill', async () => {
    symlinkSync('references/a.md', join(root, 'alias.md'));
    symlinkSync(join(root, 'references'), join(root, 'refs'));
    expect(await text('alias.md')).toBe('alpha');
    expect(await text('refs/a.md')).toBe('alpha');
  });

  it('refuses a symlink out of the skill, to a file or through a directory, relative or absolute', async () => {
    symlinkSync('../private/secret.txt', join(root, 'rel.md'));
    symlinkSync(join(outside, 'secret.txt'), join(root, 'abs.md'));
    symlinkSync(outside, join(root, 'dir'));
    expect(await text('rel.md')).toBe('none');
    expect(await text('abs.md')).toBe('none');
    expect(await text('dir/secret.txt')).toBe('none');
  });

  it('gives the same answer for a file outside as for one that does not exist', async () => {
    symlinkSync(join(outside, 'secret.txt'), join(root, 'out.md'));
    symlinkSync(join(outside, 'nothing.txt'), join(root, 'gone.md'));
    expect(await read('out.md')).toEqual(await read('missing.md'));
    expect(await read('gone.md')).toEqual(await read('missing.md'));
  });

  it('refuses a hard link to a protected file, whatever its name inside the skill', async () => {
    linkSync(join(outside, 'agent.yaml'), join(root, 'notes.md'));
    expect(await text('notes.md')).toBe('none');
  });

  it('names a directory, and refuses what is not a regular file without blocking on it', async () => {
    expect(await text('references')).toBe('directory');
    execFileSync('mkfifo', [join(root, 'pipe')]);
    // A FIFO with no writer would block an open for reading forever.
    expect(await text('pipe')).toBe('none');
    symlinkSync('/dev/zero', join(root, 'zero'));
    expect(await text('zero')).toBe('none');
  });

  it('reads at most the limit, whatever the size the file claims', async () => {
    writeFileSync(join(root, 'big.md'), 'x'.repeat(5000));
    const r = await read('big.md', 100);
    expect(r).toMatchObject({ kind: 'file', size: 5000 });
    expect(r.kind === 'file' ? r.bytes.length : 0).toBe(100);
  });

  it('refuses a file swapped for a link out of the skill between the check and the open', async () => {
    // The check sees references/a.md inside the skill; then the directory becomes a link to
    // the private one, which holds a file of the same name.
    writeFileSync(join(outside, 'a.md'), 'swapped in');
    const r = await read('references/a.md', 1024, {
      beforeOpen: () => {
        renameSync(join(root, 'references'), join(base, 'old-references'));
        symlinkSync(outside, join(root, 'references'));
      },
    });
    expect(r.kind).toBe('none');
  });

  it('stops when the signal is aborted', async () => {
    const ac = new AbortController();
    ac.abort(new Error('stopped'));
    await expect(
      readInside(root, 'references/a.md', 1024, { guard, signal: ac.signal }),
    ).rejects.toThrow('stopped');
  });
});

describe('decodeText', () => {
  it('decodes UTF-8 and drops a byte order mark', () => {
    expect(decodeText(Buffer.from('﻿žluť', 'utf8'), false)).toBe('žluť');
  });

  it('refuses a NUL byte and invalid UTF-8 as not text', () => {
    expect(decodeText(Buffer.from([0x61, 0x00, 0x62]), false)).toBeUndefined();
    expect(decodeText(Buffer.from([0xff, 0xfe, 0x41]), false)).toBeUndefined();
  });

  it('drops a character the read limit cut in half', () => {
    const bytes = Buffer.from('ab€', 'utf8'); // € is three bytes
    expect(decodeText(bytes.subarray(0, 4), true)).toBe('ab');
    expect(decodeText(bytes.subarray(0, 4), false)).toBeUndefined();
  });
});

describe('listFiles', () => {
  it('lists the regular files, sorted, without hidden ones, SKILL.md or links out', async () => {
    mkdirSync(join(root, '.git'));
    writeFileSync(join(root, '.git', 'config'), 'x');
    writeFileSync(join(root, '.env'), 'TOKEN=1');
    writeFileSync(join(root, 'b.md'), 'b');
    symlinkSync('references/a.md', join(root, 'alias.md'));
    symlinkSync(join(outside, 'secret.txt'), join(root, 'out.md'));
    execFileSync('mkfifo', [join(root, 'pipe')]);
    expect(await listFiles(root, { signal })).toEqual({
      files: ['alias.md', 'b.md', 'references/a.md'],
      more: false,
    });
  });

  it('stops at its bounds and says there is more', async () => {
    for (let i = 0; i < 30; i += 1) {
      writeFileSync(join(root, `f${String(i).padStart(2, '0')}.md`), 'x');
    }
    const out = await listFiles(root, { signal, maxFiles: 10 });
    expect(out.files).toHaveLength(10);
    expect(out.files[0]).toBe('f00.md');
    expect(out.more).toBe(true);
  });
});

describe('rootProblem', () => {
  const prot = () => [
    { path: join(outside, 'agent.yaml'), what: 'config file' },
    { path: join(outside, 'state.db'), what: 'database' },
  ];

  it('accepts a directory that holds none of the protected paths', async () => {
    expect(await rootProblem(root, prot())).toBeUndefined();
    expect(rootProblemSync(root, prot())).toBeUndefined();
  });

  it('refuses a directory that holds a protected path, existing or not', async () => {
    expect(await rootProblem(base, prot())).toBe(
      `contains the config file ${join(outside, 'agent.yaml')}`,
    );
    rmSync(join(outside, 'agent.yaml'));
    expect(rootProblemSync(outside, prot())).toMatch(/^contains the config file/);
    expect(rootProblemSync('/', prot())).toMatch(/^contains/);
  });

  it('refuses a directory inside a protected directory', async () => {
    const p = [{ path: base, what: 'proxy socket directory', dir: true }];
    expect(await rootProblem(root, p)).toBe(`lies inside the proxy socket directory ${base}`);
  });

  it('refuses a holder spelled in another case on a case-insensitive file system', async () => {
    const upper = join(dirname(base), basename(base).toUpperCase());
    if (!existsSync(upper)) {
      return; // a case-sensitive file system: the spelling names another directory
    }
    expect(await rootProblem(upper, prot())).toMatch(/^contains the config file/);
    expect(rootProblemSync(upper, prot())).toMatch(/^contains the config file/);
  });

  it('refuses the kernel file systems', async () => {
    expect(rootProblemSync('/proc', [])).toBe("lies in the kernel's system files /proc");
    expect(await rootProblem('/dev', [])).toBe("lies in the kernel's system files /dev");
    // The file system root holds them, protected paths or not.
    expect(await rootProblem('/', [])).toBe("contains the kernel's system files /proc");
  });
});
