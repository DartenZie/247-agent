import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { errorMessage } from './errors.js';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url));

/** Every non-test `.ts` file under `dir`, repo-relative. */
function sources(dir: string): string[] {
  return readdirSync(join(ROOT, dir), { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.endsWith('.d.ts'))
    .map((f) => relative(ROOT, join(ROOT, dir, f)));
}

describe('errorMessage', () => {
  it('returns an Error message and stringifies anything else', () => {
    expect(errorMessage(new TypeError('boom'))).toBe('boom');
    expect(errorMessage('plain')).toBe('plain');
    expect(errorMessage(42)).toBe('42');
    expect(errorMessage(undefined)).toBe('undefined');
  });

  it('names the distinct errors of an AggregateError that has no message, within bounds', () => {
    const refused = (address: string): Error =>
      Object.assign(new Error(`connect ECONNREFUSED ${address}:443`), { code: 'ECONNREFUSED' });
    const twice = new AggregateError([refused('127.0.0.1'), refused('::1'), refused('::1')]);
    expect(errorMessage(twice)).toBe(
      'connect ECONNREFUSED 127.0.0.1:443; connect ECONNREFUSED ::1:443',
    );
    const many = new AggregateError(
      Array.from({ length: 9 }, (_, i) => refused(`10.0.0.${String(i)}`)),
    );
    expect(errorMessage(many)).toBe(
      `${[0, 1, 2, 3].map((i) => `connect ECONNREFUSED 10.0.0.${String(i)}:443`).join('; ')}; and 5 more`,
    );
    const long = new AggregateError([new Error('x'.repeat(1000))]);
    expect(errorMessage(long)).toHaveLength(300);
    expect(errorMessage(new AggregateError([], 'all failed'))).toBe('all failed');
    expect(errorMessage(new AggregateError([new Error('inner')], 'outer'))).toBe('outer');
  });

  it('is the only copy in the core and the CLI', () => {
    const inline = /(\b[\w.]+) instanceof Error \? \1\.message : String\(\1\)/;
    const offenders = [...sources('packages/core/src'), ...sources('packages/cli/src')].filter(
      (file) => {
        if (file === join('packages', 'core', 'src', 'errors.ts')) {
          return false;
        }
        const text = readFileSync(join(ROOT, file), 'utf8');
        return text.includes('function errorMessage(') || inline.test(text);
      },
    );
    expect(offenders).toEqual([]);
  });
});
