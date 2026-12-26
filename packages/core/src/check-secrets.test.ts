/**
 * `scripts/check-secrets.mjs`, the first step of `npm run lint`: a file with a value in the
 * format of a real credential fails, and the report never repeats the value. Every sample is
 * built at run time, so this file holds none.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const script = fileURLToPath(new URL('../../../scripts/check-secrets.mjs', import.meta.url));

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'oa-secrets-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function check(text: string): { status: number | null; output: string } {
  const file = join(dir, 'sample.txt');
  writeFileSync(file, text);
  const r = spawnSync(process.execPath, [script, file], { encoding: 'utf8' });
  return { status: r.status, output: r.stdout + r.stderr };
}

const x = (n: number): string => 'x'.repeat(n);

describe('check-secrets', () => {
  it.each([
    ['Telegram bot token', `123456789:${x(35)}`],
    // The shape GitHub raised an alert for: a six-digit id and 34 characters, in a URL.
    ['Telegram bot token', `https://api.telegram.org/bot123456:${x(34)}/sendMessage`],
    ['GitHub token', `ghp_${x(36)}`],
    ['GitHub token', `github_pat_${x(82)}`],
    ['GitLab token', `glpat-${x(20)}`],
    ['Slack token', `xoxb-${'1'.repeat(12)}-${'1'.repeat(12)}-${x(24)}`],
    ['Anthropic API key', `sk-ant-api03-${x(95)}`],
    ['OpenRouter API key', `sk-or-v1-${'a'.repeat(64)}`],
    ['AWS access key id', `AKIA${'X'.repeat(16)}`],
    ['Google API key', `AIza${x(35)}`],
    ['npm token', `npm_${x(36)}`],
    ['private key', `${['-----BEGIN', 'OPENSSH', 'PRIVATE KEY-----'].join(' ')}\n${x(64)}`],
  ])('reports a %s by file and line, without the value', (kind, value) => {
    const r = check(`first line\ntoken: ${value}\n`);
    expect(r.status).toBe(1);
    expect(r.output).toContain(`sample.txt:2: ${kind}`);
    expect(r.output).not.toContain('xxxxxx');
    expect(r.output).not.toContain('XXXXXX');
    expect(r.output).not.toContain('aaaaaa');
  });

  it('accepts secret references, short placeholders and message ids', () => {
    const r = check(
      [
        'token: ${secrets.telegram_token}',
        'token: 123456:<token>',
        'key: sk-ant-test',
        'push with ghp_abc',
        `message: 1760000000000:${x(36)}`,
      ].join('\n'),
    );
    expect(r.output).toContain('0 findings');
    expect(r.status).toBe(0);
  });

  it('exits 2 for a file it cannot read', () => {
    const r = spawnSync(process.execPath, [script, join(dir, 'missing')], { encoding: 'utf8' });
    expect(r.status).toBe(2);
  });
});
