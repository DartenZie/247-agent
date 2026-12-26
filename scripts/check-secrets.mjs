#!/usr/bin/env node
// Refuses a value in the format of a real credential in any file git tracks or would add.
// The repository is public, so a pushed credential is leaked even if the next commit
// removes it. `npm run lint` runs this first; run it before every commit.
//
//   node scripts/check-secrets.mjs            # tracked and untracked files, minus ignored ones
//   node scripts/check-secrets.mjs <files…>   # only these
//
// There is no allowlist and no exemption for a sample value: GitHub's scanner raises an
// alert for those too. A test builds the value at run time (docs/internal/testing.md, "Lint").
// A finding names the file, the line and the kind, never the value, because CI logs are public.
//
// Exit 0 with no finding, 1 with one, 2 when it could not run.

import { execFileSync } from 'node:child_process';
import console from 'node:console';
import { lstatSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// The full format of each provider's credential, so a short placeholder (`sk-ant-test`) passes.
const FORMATS = [
  // Telegram's own are 8-10 digits and 35 characters; GitHub's scanner also takes near misses.
  ['Telegram bot token', /(?<!\d)\d{6,12}:[A-Za-z0-9_-]{34,36}(?![A-Za-z0-9_-])/],
  ['GitHub token', /gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{82}/],
  ['GitLab token', /glpat-[A-Za-z0-9_-]{20}/],
  ['Slack token', /xox[abposre]-\d{10,}-[A-Za-z0-9-]{20,}|xapp-\d-[A-Za-z0-9-]{40,}/],
  ['Anthropic API key', /sk-ant-[a-z]+\d\d-[A-Za-z0-9_-]{80,}/],
  ['OpenRouter API key', /sk-or-v1-[a-f0-9]{64}/],
  ['OpenAI API key', /sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{40,}/],
  ['AWS access key id', /(?<![A-Za-z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])/],
  ['Google API key', /AIza[A-Za-z0-9_-]{35}/],
  ['npm token', /npm_[A-Za-z0-9]{36}/],
  // The header alone is prose or a test's string; a key has base64 right after it.
  ['private key', /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----(?:\r?\n|\\n)\s*[A-Za-z0-9+/=]{40}/],
];

function listFiles() {
  const args = ['ls-files', '-z', '--cached', '--others', '--exclude-standard'];
  const out = execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 << 20 });
  // A tracked file can be deleted, and a symlink's target is listed under its own path.
  return [...new Set(out.split('\0').filter(Boolean))].filter((f) =>
    lstatSync(join(root, f), { throwIfNoEntry: false })?.isFile(),
  );
}

function scan(path) {
  const text = readFileSync(path, 'utf8');
  if (text.includes('\0')) {
    return []; // binary
  }
  return FORMATS.flatMap(([kind, format]) =>
    [...text.matchAll(new RegExp(format, 'g'))].map((m) => ({
      kind,
      line: text.slice(0, m.index).split('\n').length,
    })),
  );
}

try {
  const named = process.argv.slice(2);
  const files = named.length > 0 ? named : listFiles();
  let findings = 0;
  for (const file of files) {
    for (const { kind, line } of scan(named.length > 0 ? file : join(root, file))) {
      findings += 1;
      console.error(`${file}:${line}: ${kind}`);
    }
  }
  console.log(`check-secrets: ${files.length} files, ${findings} findings`);
  if (findings > 0) {
    console.error(
      'Remove each value. If it is real and was ever pushed, revoke it first. ' +
        'In a test, build it at run time (docs/internal/testing.md, "Lint").',
    );
    process.exitCode = 1;
  }
} catch (err) {
  console.error(`check-secrets: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 2;
}
