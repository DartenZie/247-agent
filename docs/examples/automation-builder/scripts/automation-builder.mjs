#!/usr/bin/env node
// The deterministic half of the automation builder (docs/recipes/automation-builder.md),
// run by the `automation_review` task in tasks.d/automation-builder.yaml. Node built-ins,
// git and oa only. Prints one JSON object on stdout; exits 1 only on an error it did not
// expect, after undoing a merge it made, so the task's retry runs it again.
//
//   automation-builder.mjs propose --repo <dir> --branch main --run <run_id> --max-chars <n> --protect <paths>
//       Reads the commit the agent left on branch agent/<run_id> and the commit it started
//       from, and decides whether the change can be offered: { offer, outcome, base, commit,
//       question, message }. Changes nothing.
//   automation-builder.mjs settle --repo <dir> --branch main --run <run_id> --outcome <propose's>
//       --base <sha> --commit <sha> --choice <Apply|Discard|''> --protect <paths>
//       Applies exactly <commit> on Apply, or drops it: { outcome, applied, message }.
//
// <repo> is the configuration directory, a git work tree on <branch>. <paths> is a comma
// separated list of paths (files or directories, relative to <repo>) that a change must not
// touch: the builder's own files.

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { parseArgs } from 'node:util';

const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const RUN = /^[A-Za-z0-9_-]{1,100}$/;
const BRANCH = /^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/;
/** Lines of `oa diff`'s problems that a message quotes before it says how many it left out. */
const PROBLEM_LINES = 20;

class Unexpected extends Error {}

/** git with hooks and the fsmonitor off, as the daemon runs it for agent workspaces. */
function git(repo, args, { env, input, ok = [0] } = {}) {
  const r = spawnSync(
    'git',
    [
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'core.fsmonitor=false',
      '-c',
      'core.quotePath=true',
      '-C',
      repo,
      ...args,
    ],
    {
      encoding: 'utf8',
      env: env ?? process.env,
      input,
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  if (r.error !== undefined) {
    throw new Unexpected(`git: ${r.error.message}`);
  }
  if (!ok.includes(r.status)) {
    throw new Unexpected(`git ${args[0]} failed (exit ${String(r.status)}): ${r.stderr.trim()}`);
  }
  return r;
}

function oa(args, cwd) {
  const r = spawnSync('oa', args, { encoding: 'utf8', cwd, maxBuffer: 64 * 1024 * 1024 });
  if (r.error !== undefined) {
    throw new Unexpected(`oa: ${r.error.message}`);
  }
  return r;
}

const short = (sha) => sha.slice(0, 12);

/**
 * Characters that would display as nothing or as something else (controls, line and
 * paragraph separators, direction marks, zero-width and private-use characters) as
 * `\u{…}` escapes, so a line shows what it holds and cannot pass for another line.
 */
function visible(line) {
  return line.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cn}]/gu, (c) =>
    `\\u{${c.codePointAt(0).toString(16)}}`,
  );
}

/** Words that name a credential, set to a literal value rather than a `${…}` template. */
const CREDENTIAL_ASSIGNMENT =
  /(?:api[_-]?key|access[_-]?key|token|secret|passw(?:or)?d|authorization|private[_-]?key|credentials?)["']?\s*[:=]\s*["']?(?!\$\{)[^\s"'#,}]{8,}/i;
/** A password in a URL, `scheme://user:password@host`, unless a template. */
const CREDENTIAL_IN_URL = /[a-z][a-z0-9+.-]*:\/\/[^\s/:@]*:(?!\$\{)[^\s/@]+@/i;
/** The shapes of common keys and tokens. */
const CREDENTIAL_SHAPE =
  /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|glpat-[A-Za-z0-9_-]{20,})|-----BEGIN [A-Z ]*PRIVATE KEY-----/;

function parseList(text) {
  return (text ?? '')
    .split(',')
    .map((p) => p.trim().replace(/\/+$/, ''))
    .filter((p) => p !== '');
}

function check(name, value, pattern) {
  if (typeof value !== 'string' || !pattern.test(value)) {
    throw new Unexpected(`--${name} is missing or malformed: ${JSON.stringify(value ?? null)}`);
  }
  return value;
}

/** The changed entries between two commits: `{ status, oldMode, newMode, path }`. */
function changedEntries(repo, base, commit) {
  const out = git(repo, ['diff', '--raw', '-z', '--no-renames', '--no-ext-diff', base, commit])
    .stdout.split('\0')
    .filter((s) => s !== '');
  const entries = [];
  for (let i = 0; i + 1 < out.length; i += 2) {
    const [oldMode, newMode, , , status] = out[i].slice(1).split(' ');
    entries.push({ status, oldMode, newMode, path: out[i + 1] });
  }
  return entries;
}

/**
 * Why a change must not be offered or applied, in words for the chat, or null. The rules
 * hold for every change, whatever `oa diff` makes of it: the builder's own files stay as
 * they are, every changed file must be shown as text (no symlinks, submodules or binary
 * files), nothing may land on a path the repository ignores (such as the secrets file),
 * and no added line may look like a literal credential.
 */
function refusal(repo, base, commit, protectedPaths) {
  const entries = changedEntries(repo, base, commit);
  for (const e of entries) {
    const hit = protectedPaths.find((p) => e.path === p || e.path.startsWith(`${p}/`));
    if (hit !== undefined) {
      return `it changes ${JSON.stringify(e.path)}, a file of the automation builder itself. Change the builder by hand`;
    }
    if (e.status !== 'D' && (e.newMode === '120000' || e.newMode === '160000')) {
      return `it makes ${JSON.stringify(e.path)} a ${e.newMode === '120000' ? 'symbolic link' : 'submodule'}, which a chat message cannot show`;
    }
  }
  const present = entries.filter((e) => e.status !== 'D').map((e) => e.path);
  if (present.length > 0) {
    const ignored = git(repo, ['check-ignore', '--no-index', '-z', '--stdin'], {
      input: present.join('\0') + '\0',
      ok: [0, 1],
    })
      .stdout.split('\0')
      .filter((s) => s !== '');
    if (ignored.length > 0) {
      return `it writes ${JSON.stringify(ignored[0])}, a path the repository ignores, such as the secrets file`;
    }
  }
  const numstat = git(repo, ['diff', '--numstat', '-z', '--no-renames', '--no-textconv', base, commit])
    .stdout.split('\0')
    .filter((s) => s !== '');
  for (const row of numstat) {
    const [added, deleted, path] = row.split('\t');
    if (added === '-' && deleted === '-') {
      return `${JSON.stringify(path)} is a binary file, which a chat message cannot show`;
    }
  }
  const diff = lineDiff(repo, base, commit);
  for (const { file, line } of diff.added) {
    if (
      CREDENTIAL_ASSIGNMENT.test(line) ||
      CREDENTIAL_SHAPE.test(line) ||
      CREDENTIAL_IN_URL.test(line)
    ) {
      return `a line it adds to ${JSON.stringify(file)} looks like a literal credential. A secret belongs in the secrets backend and is named in the configuration as \${secrets.<name>}`;
    }
  }
  return null;
}

/**
 * The change line by line, as `git diff` shows it without the blob ids and the ---/+++
 * lines (the `diff --git` line names the file), every line made visible, and the lines it
 * adds with their file.
 */
function lineDiff(repo, base, commit) {
  const raw = git(repo, [
    'diff',
    '--no-color',
    '--no-ext-diff',
    '--no-textconv',
    '--no-renames',
    '--unified=2',
    base,
    commit,
  ]).stdout;
  const lines = [];
  const added = [];
  let file = '';
  let inHeader = false;
  for (const line of raw.split('\n')) {
    if (line.startsWith('diff --git ')) {
      inHeader = true;
      file = line.slice('diff --git '.length);
      lines.push(visible(line));
      continue;
    }
    if (inHeader) {
      if (line.startsWith('@@')) {
        inHeader = false;
      } else if (line.startsWith('index ') || line.startsWith('--- ') || line.startsWith('+++ ')) {
        continue;
      }
    } else if (line.startsWith('+')) {
      added.push({ file, line: line.slice(1) });
    }
    lines.push(visible(line));
  }
  while (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return { text: lines.join('\n'), added };
}

/** Writes the tree of `commit` into a new directory `dir`, through an index of its own. */
function checkout(repo, commit, dir, index) {
  const env = { ...process.env, GIT_INDEX_FILE: index };
  mkdirSync(dir);
  git(repo, ['read-tree', commit], { env });
  git(repo, ['--work-tree', dir, 'checkout-index', '--all', '--force'], { env });
}

/** The commit on the agent's branch and the one it started from, or why there is none. */
function proposal(repo, run) {
  const ref = `refs/heads/agent/${run}`;
  const found = git(repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { ok: [0, 1] });
  if (found.status !== 0) {
    return { missing: `branch agent/${run} does not exist` };
  }
  const commit = found.stdout.trim();
  const parents = git(repo, ['rev-list', '--parents', '--max-count=1', commit])
    .stdout.trim()
    .split(' ')
    .slice(1);
  if (parents.length !== 1) {
    return { missing: `commit ${short(commit)} has ${String(parents.length)} parents, not one` };
  }
  return { commit, base: parents[0] };
}

function propose(o) {
  const repo = o.repo;
  const run = check('run', o.run, RUN);
  const branch = check('branch', o.branch, BRANCH);
  const maxChars = Number(check('max-chars', o['max-chars'], /^[1-9][0-9]*$/));
  const p = proposal(repo, run);
  const none = { offer: false, run_id: run, question: null };
  if (p.missing !== undefined) {
    return {
      ...none,
      outcome: 'missing',
      base: null,
      commit: null,
      message: `The automation builder's change of run ${run} cannot be offered: ${p.missing}. Nothing was applied.`,
    };
  }
  const { base, commit } = p;
  const ids = { ...none, base, commit };
  const why = refusal(repo, base, commit, parseList(o.protect));
  if (why !== null) {
    return {
      ...ids,
      outcome: 'refused',
      message: `The automation builder's change (commit ${short(commit)}) is not offered: ${why}. Nothing was applied.`,
    };
  }
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'oa-automation-')));
  try {
    const oldDir = join(dir, 'old');
    const newDir = join(dir, 'new');
    checkout(repo, base, oldDir, join(dir, 'old.index'));
    checkout(repo, commit, newDir, join(dir, 'new.index'));
    const text = oa(['diff', oldDir, newDir]);
    if (text.status === 1) {
      const problems = text.stderr
        .split(`${oldDir}/`)
        .join('')
        .split(`${newDir}/`)
        .join('')
        .trimEnd()
        .split('\n')
        .map(visible);
      const shown = problems.slice(0, PROBLEM_LINES);
      const left = problems.length - shown.length;
      return {
        ...ids,
        outcome: 'invalid',
        message: [
          `The automation builder's change (commit ${short(commit)}) is not offered: oa diff found a configuration invalid. Nothing was applied.`,
          ...shown,
          ...(left > 0 ? [`… and ${String(left)} more lines.`] : []),
        ].join('\n'),
      };
    }
    if (text.status !== 0) {
      throw new Unexpected(`oa diff exited ${String(text.status)}: ${text.stderr.trim()}`);
    }
    const json = oa(['diff', '--json', oldDir, newDir]);
    if (json.status !== 0) {
      throw new Unexpected(`oa diff --json exited ${String(json.status)}: ${json.stderr.trim()}`);
    }
    const summary = JSON.parse(json.stdout);
    const lines = lineDiff(repo, base, commit).text;
    if (summary.changed !== true && lines === '') {
      return {
        ...ids,
        outcome: 'no_change',
        message: `The automation builder made no change to the configuration (run ${run}), so there is nothing to apply.`,
      };
    }
    const question = [
      `The automation builder proposes a configuration change (run ${run}).`,
      `Commit: ${commit}`,
      `Made on: ${branch} at ${short(base)}`,
      '',
      'What it changes, by oa diff:',
      text.stdout.trimEnd(),
      '',
      'The change, line by line:',
      lines,
      '',
      `Apply merges exactly commit ${short(commit)} into ${branch}, checks it with oa validate and reloads the daemon. Discard drops it. The assistant cannot answer this question: tap a button.`,
    ].join('\n');
    if (question.length > maxChars) {
      return {
        ...ids,
        outcome: 'too_long',
        message: [
          `The automation builder's change (commit ${short(commit)}) is not offered: what it changes takes ${String(question.length)} characters, more than the ${String(maxChars)} one question here can show whole. Nothing was applied.`,
          `It stays on branch agent/${run}. To read it on the server: git -C ${repo} diff ${short(base)} ${short(commit)}. Or ask for a smaller change.`,
        ].join('\n'),
      };
    }
    return { ...ids, offer: true, outcome: 'offer', question, message: null };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Moves branch agent/<run> back to the commit it started from, when it still holds the
 * proposal, so that retention may remove the worktree. The commit itself stays in git
 * until git prunes it.
 */
function drop(repo, run, base, commit) {
  const ref = `refs/heads/agent/${run}`;
  const at = git(repo, ['rev-parse', '--verify', '--quiet', ref], { ok: [0, 1] }).stdout.trim();
  if (at === commit) {
    git(repo, ['update-ref', '-m', 'automation builder: dropped', ref, base, commit]);
  }
}

function settle(o) {
  const repo = o.repo;
  const run = check('run', o.run, RUN);
  const branch = check('branch', o.branch, BRANCH);
  const base = check('base', o.base, SHA);
  const commit = check('commit', o.commit, SHA);
  const config = o.config ?? join(repo, 'agent.yaml');
  const c = short(commit);
  const result = (outcome, message, applied = false) => ({ outcome, applied, commit, message });

  if (o.outcome !== 'offer') {
    // Not offered: propose said why. A change too long to show stays for the server.
    if (o.outcome !== 'too_long') {
      drop(repo, run, base, commit);
    }
    return result(o.outcome ?? 'not_offered', null);
  }
  if (o.choice === 'Discard') {
    drop(repo, run, base, commit);
    return result('discarded', `Discarded: commit ${c} was not applied.`);
  }
  if (o.choice !== 'Apply') {
    drop(repo, run, base, commit);
    return o.choice === undefined || o.choice === ''
      ? result(
          'expired',
          `Expired: nobody tapped Apply or Discard in time, so commit ${c} was not applied. A tap on the question now changes nothing.`,
        )
      : result(
          'not_applied',
          `Not applied: the answer ${JSON.stringify(visible(o.choice))} is neither Apply nor Discard.`,
        );
  }

  const parents = git(repo, ['rev-list', '--parents', '--max-count=1', commit]).stdout.trim();
  if (parents !== `${commit} ${base}`) {
    return result('not_applied', `Not applied: commit ${c} does not sit on ${short(base)}.`);
  }
  const head = git(repo, ['symbolic-ref', '--quiet', 'HEAD'], { ok: [0, 1] }).stdout.trim();
  const at = git(repo, ['rev-parse', '--verify', 'HEAD']).stdout.trim();
  if (head !== `refs/heads/${branch}` || (at !== base && at !== commit)) {
    return result(
      'moved_on',
      `Not applied: ${repo} is ${head === `refs/heads/${branch}` ? `at ${short(at)}` : `not on ${branch}`} now, not at ${short(base)} where this change was made. Nothing changed. Ask again for the change on the current configuration.`,
    );
  }
  if (at === base) {
    const dirty = git(repo, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
      .stdout.split('\0')
      .filter((s) => s !== '');
    if (dirty.length > 0) {
      return result(
        'dirty',
        `Not applied: ${repo} has ${String(dirty.length)} uncommitted or untracked files, such as ${JSON.stringify(visible(dirty[0].slice(3)))}. Nothing changed. Commit, ignore or remove them, then ask again.`,
      );
    }
    const why = refusal(repo, base, commit, parseList(o.protect));
    if (why !== null) {
      return result('refused', `Not applied: ${why}. Nothing changed.`);
    }
  }
  // From here on the directory may hold the commit, whole or in part (a merge that failed
  // half way): anything that fails puts it back at base. Nothing else was there to lose,
  // since the directory was clean at base.
  const rollback = () => {
    const now = git(repo, ['rev-parse', '--verify', 'HEAD']).stdout.trim();
    if (now === commit || now === base) {
      git(repo, ['reset', '--quiet', '--hard', base]);
    }
  };
  try {
    if (at === base) {
      git(repo, ['merge', '--ff-only', '--quiet', commit]);
    }
    const valid = oa(['validate', config], repo);
    if (valid.status !== 0) {
      rollback();
      return result(
        'invalid',
        `Not applied: oa validate refused the configuration with commit ${c}, so ${branch} is back at ${short(base)} and the daemon runs what it ran. Run oa validate ${config} on the server to see why.`,
      );
    }
    const reload = oa(['reload'], repo);
    if (reload.status !== 0) {
      rollback();
      const again = oa(['reload'], repo);
      return result(
        'reload_failed',
        again.status === 0
          ? `Not applied: the reload with commit ${c} failed, so ${branch} is back at ${short(base)} and the daemon runs what it ran. Its log says why.`
          : `Not applied: the reload with commit ${c} failed, so ${branch} is back at ${short(base)}. A second reload failed too: run oa reload on the server.`,
      );
    }
    const reloaded = reload.stdout.split('\n').find((l) => l.startsWith('reloaded:'));
    const restart = /restart required for: [a-z, ]+/.exec(reload.stderr)?.[0];
    return result(
      'applied',
      `Applied commit ${c} to ${branch} and reloaded the daemon${reloaded === undefined ? '' : ` (${reloaded})`}.${restart === undefined ? '' : ` Not in effect until a restart: ${restart}.`}`,
      true,
    );
  } catch (err) {
    try {
      rollback();
    } catch (again) {
      throw new Unexpected(
        `${err instanceof Error ? err.message : String(err)}; putting ${branch} back at ${short(base)} failed too: ${again instanceof Error ? again.message : String(again)}`,
      );
    }
    throw err;
  }
}

function main() {
  const [command, ...rest] = process.argv.slice(2);
  const { values } = parseArgs({
    args: rest,
    options: {
      repo: { type: 'string' },
      branch: { type: 'string', default: 'main' },
      run: { type: 'string' },
      'max-chars': { type: 'string' },
      protect: { type: 'string' },
      outcome: { type: 'string' },
      base: { type: 'string' },
      commit: { type: 'string' },
      choice: { type: 'string' },
      config: { type: 'string' },
    },
    strict: true,
  });
  if (typeof values.repo !== 'string' || values.repo === '') {
    throw new Unexpected('--repo is missing');
  }
  if (command === 'propose') {
    return propose(values);
  }
  if (command === 'settle') {
    return settle(values);
  }
  throw new Unexpected(`unknown command ${JSON.stringify(command ?? null)}: propose or settle`);
}

try {
  process.stdout.write(`${JSON.stringify(main())}\n`);
} catch (err) {
  process.stderr.write(`automation-builder: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
}
