import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, expect, it, vi } from 'vitest';
import type * as Yaml from 'yaml';

const parses = vi.hoisted(() => ({ count: 0 }));

vi.mock('yaml', async (importOriginal) => {
  const real = await importOriginal<typeof Yaml>();
  return {
    ...real,
    parse: (...args: Parameters<typeof real.parse>): unknown => {
      parses.count += 1;
      return real.parse(...args) as unknown;
    },
  };
});

const { createSkillsPort } = await import('./skills.js');

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'oa-skills-cache-')));
const signal = new AbortController().signal;

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

it('parses a SKILL.md again only when the file changed', async () => {
  const d = join(dir, 'ops');
  mkdirSync(d);
  writeFileSync(join(d, 'SKILL.md'), '---\nname: ops\ndescription: Old.\n---\nbody\n');
  const port = createSkillsPort({ configDir: dir, protected: [] });

  await port.index(['ops'], signal);
  await port.index(['ops'], signal);
  await port.index(['ops'], signal);
  expect(parses.count).toBe(1);

  writeFileSync(join(d, 'SKILL.md'), '---\nname: ops\ndescription: New text.\n---\nbody\n');
  expect((await port.index(['ops'], signal)).skills).toEqual([
    { name: 'ops', description: 'New text.' },
  ]);
  expect(parses.count).toBe(2);
});
