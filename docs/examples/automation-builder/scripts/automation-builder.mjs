#!/usr/bin/env node
// The deterministic half of the automation builder (docs/recipes/automation-builder.md),
// run by the tasks in tasks.d/automation-builder.yaml. Node built-ins, git and oa only.
// Always the copy in the live configuration directory, by absolute path: never the copy
// in an agent's worktree, which the agent can write.
//
//   automation-builder.mjs check --repo <dir> --allow <dirs> --protect <paths>
//       A `post` gate of automation_build, run in the agent's worktree after `git add`:
//       checks what the index would commit against the commit the worktree started from,
//       by the rules below and with `oa diff` on a checkout outside the agents' work
//       directory. Exit 0, or 1 with the problems on stderr for the agent's next attempt.
//   automation-builder.mjs propose --repo <dir> --branch main --run <run_id>
//       --max-chars <n> --max-total <n> --allow <dirs> --protect <paths>
//       Reads the commit on branch agent/<run_id> and the commit it was made on, and
//       decides whether the change can be offered: { offer, outcome, base, commit,
//       question, change, message }. Changes nothing.
//   automation-builder.mjs settle --repo <dir> --branch main --run <run_id> --outcome <propose's>
//       --base <sha> --commit <sha> --choice <Apply|Discard|''> --allow <dirs> --protect <paths>
//       Applies exactly <commit> on Apply, or drops it: { outcome, applied, commit, message }.
//
// propose and settle print one JSON object on stdout and exit 1 only on an error they did
// not expect, after undoing a merge they made, so the task's retry runs them again.
//
// <repo> is the configuration directory, a git work tree on <branch>. A change may touch
// only paths below one of the comma separated directories <dirs>, none of whose
// components starts with a dot, and none of the comma separated paths <paths> (files or
// directories): the builder's own files.

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseArgs, TextDecoder } from 'node:util';

const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const RUN = /^[A-Za-z0-9_-]{1,100}$/;
const BRANCH = /^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/;
/** Lines of `oa diff`'s problems that a message quotes before it says how many it left out. */
const PROBLEM_LINES = 20;

class Unexpected extends Error {}

/**
 * Whether a code point must be escaped to show what the text really holds: the rule of
 * `unsafeCodePoint` in packages/core/src/text-escape.ts, which a test keeps equal to this.
 */
export function unsafeCodePoint(cp) {
  return (
    cp < 0x20 ||
    (cp >= 0x7f && cp <= 0xa0) ||
    cp === 0xad ||
    cp === 0x034f ||
    cp === 0x061c ||
    cp === 0x115f ||
    cp === 0x1160 ||
    cp === 0x1680 ||
    cp === 0x17b4 ||
    cp === 0x17b5 ||
    (cp >= 0x180b && cp <= 0x180f) ||
    (cp >= 0x2000 && cp <= 0x200f) ||
    (cp >= 0x2028 && cp <= 0x202f) ||
    (cp >= 0x205f && cp <= 0x206f) ||
    cp === 0x3000 ||
    cp === 0x3164 ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    cp === 0xfeff ||
    cp === 0xffa0 ||
    (cp >= 0xfff9 && cp <= 0xfffb) ||
    (cp >= 0xd800 && cp <= 0xdfff) ||
    (cp >= 0xe0000 && cp <= 0xe0fff)
  );
}

/** One line as it holds: every unsafe character as `\u{…}`. */
export function visible(line) {
  let out = '';
  for (const ch of line) {
    const cp = ch.codePointAt(0) ?? 0;
    out += unsafeCodePoint(cp) ? `\\u{${cp.toString(16)}}` : ch;
  }
  return out;
}

/** A path or value in double quotes, for a message: `"` and `\` escaped, then made visible. */
function quote(text) {
  return `"${visible(text.replaceAll('\\', '\\\\').replaceAll('"', '\\"'))}"`;
}

/** git with hooks and the fsmonitor off, as the daemon runs it for agent workspaces. */
function git(repo, args, { env, input, ok = [0], buffer = false } = {}) {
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
      encoding: buffer ? 'buffer' : 'utf8',
      env: env ?? process.env,
      input,
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  if (r.error !== undefined) {
    throw new Unexpected(`git: ${r.error.message}`);
  }
  if (!ok.includes(r.status)) {
    throw new Unexpected(
      `git ${args[0]} failed (exit ${String(r.status)}): ${visible(String(r.stderr).trim())}`,
    );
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

/** The rules of a change: the directories it may touch and the builder's own files. */
function rulesOf(o) {
  const allow = parseList(o.allow);
  if (allow.length === 0) {
    throw new Unexpected('--allow is missing: the directories a change may touch');
  }
  return { live: o.repo, allow, protect: parseList(o.protect) };
}

/** The changed entries between two trees: `{ status, oldMode, newMode, blob, path }`. */
function changedEntries(repo, oldTree, newTree) {
  const out = git(repo, ['diff', '--raw', '-z', '--no-renames', '--no-ext-diff', oldTree, newTree])
    .stdout.split('\0')
    .filter((s) => s !== '');
  const entries = [];
  for (let i = 0; i + 1 < out.length; i += 2) {
    const [oldMode, newMode, , blob, status] = out[i].slice(1).split(' ');
    entries.push({ status, oldMode, newMode, blob, path: out[i + 1] });
  }
  return entries;
}

/** Why `path` is outside what a change may touch, or null. */
function pathRefusal(path, rules) {
  if (path.split('/').some((part) => part.startsWith('.'))) {
    return `it changes ${quote(path)}: a change touches no path with a part that starts with a dot. Change such files by hand`;
  }
  const hit = rules.protect.find((p) => path === p || path.startsWith(`${p}/`));
  if (hit !== undefined) {
    return `it changes ${quote(path)}, a file of the automation builder itself. Change the builder by hand`;
  }
  if (!rules.allow.some((dir) => path.startsWith(`${dir}/`))) {
    return `it changes ${quote(path)}, outside ${rules.allow.map((d) => `${d}/`).join(', ')}. Change other files by hand`;
  }
  return null;
}

const UTF8 = new TextDecoder('utf-8', { fatal: true });

/**
 * Why the change from `oldTree` to `newTree` must not be offered or applied, in words for
 * the chat, or null. The rules hold for every change, whatever `oa diff` makes of it: only
 * paths the rules allow, every file a regular file of UTF-8 text (no symlinks, submodules,
 * binary files), nothing that lands on a path the live repository ignores (such as the
 * secrets file), no added line that looks like a literal credential, and each file written
 * byte for byte as its lines show it (no attribute or filter that converts it on checkout).
 * `checkoutDir` holds `newTree` as git checks it out.
 */
function refusal(repo, oldTree, newTree, rules, checkoutDir) {
  const entries = changedEntries(repo, oldTree, newTree);
  for (const e of entries) {
    const why = pathRefusal(e.path, rules);
    if (why !== null) {
      return why;
    }
    if (e.status !== 'D' && e.newMode !== '100644' && e.newMode !== '100755') {
      const what =
        e.newMode === '120000'
          ? 'a symbolic link'
          : e.newMode === '160000'
            ? 'a submodule'
            : `mode ${e.newMode}`;
      return `it makes ${quote(e.path)} ${what}, which a chat message cannot show`;
    }
  }
  const present = entries.filter((e) => e.status !== 'D');
  if (present.length > 0) {
    const ignored = git(rules.live, ['check-ignore', '--no-index', '-z', '--stdin'], {
      input: present.map((e) => e.path).join('\0') + '\0',
      ok: [0, 1],
    })
      .stdout.split('\0')
      .filter((s) => s !== '');
    if (ignored.length > 0) {
      return `it writes ${quote(ignored[0])}, a path the repository ignores, such as the secrets file`;
    }
  }
  for (const e of present) {
    const bytes = git(repo, ['cat-file', 'blob', e.blob], { buffer: true }).stdout;
    let text;
    try {
      text = UTF8.decode(bytes);
    } catch {
      text = null;
    }
    if (text === null || text.includes('\0')) {
      return `${quote(e.path)} is not UTF-8 text, which a chat message cannot show`;
    }
    let written;
    try {
      written = readFileSync(join(checkoutDir, e.path));
    } catch {
      written = null;
    }
    if (written === null || !written.equals(bytes)) {
      return `git would write ${quote(e.path)} differently from what its lines show (an attribute or filter converts it)`;
    }
    for (const line of addedLines(repo, oldTree, newTree, e.path)) {
      if (
        CREDENTIAL_ASSIGNMENT.test(line) ||
        CREDENTIAL_SHAPE.test(line) ||
        CREDENTIAL_IN_URL.test(line)
      ) {
        return `a line it adds to ${quote(e.path)} looks like a literal credential. A secret belongs in the secrets backend and is named in the configuration as \${secrets.<name>}`;
      }
    }
  }
  return null;
}

/** The lines `newTree` adds to `path` against `oldTree`. */
function addedLines(repo, oldTree, newTree, path) {
  const raw = git(repo, [
    'diff',
    '--no-color',
    '--no-ext-diff',
    '--no-textconv',
    '--no-renames',
    '--unified=0',
    oldTree,
    newTree,
    '--',
    `:(literal)${path}`,
  ]).stdout;
  const lines = raw.split('\n');
  // The `+++` line of the header comes before the first hunk; after it, `+` is content.
  const hunk = lines.findIndex((l) => l.startsWith('@@'));
  return hunk === -1
    ? []
    : lines.slice(hunk).flatMap((l) => (l.startsWith('+') ? [l.slice(1)] : []));
}

/**
 * The change line by line, as `git diff` shows it without the blob ids and the ---/+++
 * lines (the `diff --git` line names the file), every line made visible.
 */
function lineDiff(repo, oldTree, newTree) {
  const raw = git(repo, [
    'diff',
    '--no-color',
    '--no-ext-diff',
    '--no-textconv',
    '--no-renames',
    '--unified=2',
    oldTree,
    newTree,
  ]).stdout;
  const lines = [];
  let inHeader = false;
  for (const line of raw.split('\n')) {
    if (line.startsWith('diff --git ')) {
      inHeader = true;
    } else if (inHeader) {
      if (line.startsWith('@@')) {
        inHeader = false;
      } else if (line.startsWith('index ') || line.startsWith('--- ') || line.startsWith('+++ ')) {
        continue;
      }
    }
    lines.push(visible(line));
  }
  while (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines.join('\n');
}

/** Writes `tree` into a new directory `dir` as git checks it out, through an index of its own. */
function checkout(repo, tree, dir, index) {
  const env = { ...process.env, GIT_INDEX_FILE: index };
  mkdirSync(dir);
  git(repo, ['read-tree', tree], { env });
  git(repo, ['--work-tree', dir, 'checkout-index', '--all', '--force'], { env });
}

/**
 * A temporary directory outside the agents' work directory (the system's temporary
 * directory), removed when `fn` returns: `oa diff` refuses a tree inside that directory.
 */
function withTemp(fn) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'oa-automation-')));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The lines `oa diff` printed, all of them, without the temporary directories, made visible. */
function outputLines(output, dirs) {
  let text = output;
  for (const d of dirs) {
    text = text.split(`${d}/`).join('').split(d).join('.');
  }
  return text.trimEnd().split('\n').map(visible);
}

/** `oa diff`'s problems for a message that offers nothing: the first ones, and how many more. */
function problemLines(stderr, dirs) {
  const problems = outputLines(stderr, dirs);
  const shown = problems.slice(0, PROBLEM_LINES);
  const left = problems.length - shown.length;
  return [...shown, ...(left > 0 ? [`… and ${String(left)} more lines.`] : [])];
}

/**
 * Checks out both trees, applies the rules and runs `oa diff` on the checkouts:
 * `{ refused }`, `{ invalid: lines }`, or `{ text, summary, lines }`.
 */
function examine(repo, oldTree, newTree, rules, { compare = true } = {}) {
  return withTemp((dir) => {
    const oldDir = join(dir, 'old');
    const newDir = join(dir, 'new');
    checkout(repo, newTree, newDir, join(dir, 'new.index'));
    const why = refusal(repo, oldTree, newTree, rules, newDir);
    if (why !== null) {
      return { refused: why };
    }
    if (!compare) {
      return {};
    }
    checkout(repo, oldTree, oldDir, join(dir, 'old.index'));
    const text = oa(['diff', oldDir, newDir]);
    if (text.status === 1) {
      return { invalid: problemLines(text.stderr, [oldDir, newDir, dir]) };
    }
    if (text.status !== 0) {
      throw new Unexpected(`oa diff exited ${String(text.status)}`);
    }
    const json = oa(['diff', '--json', oldDir, newDir]);
    if (json.status !== 0) {
      throw new Unexpected(`oa diff --json exited ${String(json.status)}`);
    }
    return {
      text: outputLines(text.stdout, [oldDir, newDir, dir]).join('\n'),
      summary: JSON.parse(json.stdout),
      lines: lineDiff(repo, oldTree, newTree),
    };
  });
}

/** The gate: what the worktree's index would commit, against the commit it started from. */
function gate(o) {
  const rules = rulesOf(o);
  const cwd = process.cwd();
  const base = git(cwd, ['rev-parse', '--verify', 'HEAD^{commit}']).stdout.trim();
  const tree = git(cwd, ['write-tree']).stdout.trim();
  const r = examine(cwd, base, tree, rules);
  if (r.refused !== undefined) {
    throw new GateFailure([`This change cannot be offered: ${r.refused}.`]);
  }
  if (r.invalid !== undefined) {
    throw new GateFailure(['oa diff found the configuration invalid:', ...r.invalid]);
  }
  return null;
}

class GateFailure extends Error {
  constructor(lines) {
    super(lines.join('\n'));
  }
}

/** The commit on the agent's branch and the one it was made on, or why there is none. */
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

/** How a person reads the change on the server, as the daemon's user. */
function readOnServer(repo, base, commit) {
  return `sudo -u ${userInfo().username} -H git -C ${repo} diff ${short(base)} ${short(commit)}`;
}

function propose(o) {
  const repo = o.repo;
  const run = check('run', o.run, RUN);
  const branch = check('branch', o.branch, BRANCH);
  const maxChars = Number(check('max-chars', o['max-chars'], /^[1-9][0-9]*$/));
  const maxTotal = Number(check('max-total', o['max-total'] ?? '0', /^[0-9]+$/));
  const rules = rulesOf(o);
  const p = proposal(repo, run);
  const none = { offer: false, run_id: run, question: null, change: null };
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
  const c = short(commit);
  const ids = { ...none, base, commit };
  const r = examine(repo, base, commit, rules);
  if (r.refused !== undefined) {
    return {
      ...ids,
      outcome: 'refused',
      message: `The automation builder's change (commit ${c}) is not offered: ${r.refused}. Nothing was applied.`,
    };
  }
  if (r.invalid !== undefined) {
    return {
      ...ids,
      outcome: 'invalid',
      message: [
        `The automation builder's change (commit ${c}) is not offered: oa diff found a configuration invalid. Nothing was applied.`,
        ...r.invalid,
      ].join('\n'),
    };
  }
  if (r.summary.changed !== true && r.lines === '') {
    return {
      ...ids,
      outcome: 'no_change',
      message: `The automation builder made no change to the configuration (run ${run}), so there is nothing to apply.`,
    };
  }
  const answer = `Apply merges exactly commit ${c} into ${branch}, checks it with oa validate and reloads the daemon. Discard drops it. Tap a button or reply with Apply or Discard; the assistant cannot answer this question.`;
  const body = ['What it changes, by oa diff:', r.text, '', 'The change, line by line:', r.lines];
  const whole = [
    `The automation builder proposes a configuration change (run ${run}).`,
    `Commit: ${commit}`,
    `Made on: ${branch} at ${short(base)}`,
    '',
    ...body,
    '',
    answer,
  ].join('\n');
  if (whole.length <= maxChars) {
    return { ...ids, offer: true, outcome: 'offer', question: whole, message: null };
  }
  const change = [
    `Change in commit ${commit}, proposed by the automation builder (run ${run}), made on ${branch} at ${short(base)}.`,
    '',
    ...body,
    '',
    `End of the change in commit ${c}.`,
  ].join('\n');
  if (change.length <= maxTotal) {
    const counts = r.summary.counts ?? {};
    const question = [
      `The automation builder proposes a configuration change (run ${run}).`,
      `Commit: ${commit}`,
      `Made on: ${branch} at ${short(base)}`,
      `oa diff: ${String(counts.widened ?? 0)} widened, ${String(counts.changed ?? 0)} changed, ${String(counts.narrowed ?? 0)} narrowed.`,
      `The messages above, from "Change in commit ${c}" to "End of the change in commit ${c}", are the whole change.`,
      '',
      answer,
    ].join('\n');
    return { ...ids, offer: true, outcome: 'offer', question, change, message: null };
  }
  const limit = Math.max(maxChars, maxTotal);
  return {
    ...ids,
    outcome: 'too_long',
    message: [
      `The automation builder's change (commit ${c}) is not offered: it takes ${String(change.length)} characters, more than the ${String(limit)} this chat is given for one change. Nothing was applied.`,
      `It stays on branch agent/${run}. To read it on the server: ${readOnServer(repo, base, commit)}. Or ask for a smaller change.`,
    ].join('\n'),
  };
}

/**
 * Moves branch agent/<run> back to the commit it was made on, when it still holds the
 * proposal, so that retention may remove the worktree. The commit stays in git until git
 * prunes it, so a message may still name it.
 */
function drop(repo, run, base, commit) {
  const ref = `refs/heads/agent/${run}`;
  const at = git(repo, ['rev-parse', '--verify', '--quiet', ref], { ok: [0, 1] }).stdout.trim();
  if (at === commit) {
    git(repo, ['update-ref', '-m', 'automation builder: dropped', ref, base, commit]);
  }
}

/** The files `git status` lists in `repo`: uncommitted, staged or untracked. */
function dirtyFiles(repo) {
  return git(repo, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
    .stdout.split('\0')
    .filter((s) => s !== '' && /^[ MADRCU?!]{2} /.test(s))
    .map((s) => s.slice(3));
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
  /** A final outcome: the proposal is dropped, so retention can sweep its worktree. */
  const final = (outcome, message, applied = false) => {
    drop(repo, run, base, commit);
    return result(outcome, message, applied);
  };

  if (o.outcome !== 'offer') {
    // Not offered: propose said why. A change too long to show stays for the server.
    return o.outcome === 'too_long'
      ? result('too_long', null)
      : final(o.outcome ?? 'not_offered', null);
  }
  if (o.choice === 'Discard') {
    return final('discarded', `Discarded: commit ${c} was not applied.`);
  }
  if (o.choice !== 'Apply') {
    return o.choice === undefined || o.choice === ''
      ? final(
          'expired',
          `Expired: nobody answered Apply or Discard in time, so commit ${c} was not applied. An answer to the question now changes nothing.`,
        )
      : final('not_applied', `Not applied: the answer ${quote(o.choice)} is neither Apply nor Discard.`);
  }

  const parents = git(repo, ['rev-list', '--parents', '--max-count=1', commit]).stdout.trim();
  if (parents !== `${commit} ${base}`) {
    return final('not_applied', `Not applied: commit ${c} does not sit on ${short(base)}.`);
  }
  const head = git(repo, ['symbolic-ref', '--quiet', 'HEAD'], { ok: [0, 1] }).stdout.trim();
  const at = git(repo, ['rev-parse', '--verify', 'HEAD']).stdout.trim();
  if (head !== `refs/heads/${branch}` || (at !== base && at !== commit)) {
    return final(
      'moved_on',
      `Not applied: ${repo} is ${head === `refs/heads/${branch}` ? `at ${short(at)}` : `not on ${branch}`} now, not at ${short(base)} where commit ${c} was made. Nothing changed. Ask again for the change on the current configuration.`,
    );
  }
  // Whether this run merged before (a retry) or not: a person's edit is never overwritten.
  const dirty = dirtyFiles(repo);
  if (dirty.length > 0) {
    const files = `${String(dirty.length)} uncommitted or untracked files, such as ${quote(dirty[0])}`;
    return final(
      'dirty',
      at === base
        ? `Not applied: ${repo} has ${files}. Nothing changed. Commit, ignore or remove them, then ask again.`
        : `${branch} holds commit ${c} already, but ${repo} has ${files}, so it was neither checked nor reloaded nor put back. Commit or remove them, then run oa validate and oa reload on the server.`,
    );
  }
  if (at === base) {
    const r = examine(repo, base, commit, rulesOf(o), { compare: false });
    if (r.refused !== undefined) {
      return final('refused', `Not applied: ${r.refused}. Nothing changed.`);
    }
  }
  // From here on the directory may hold the commit. A failure puts it back at base with
  // `reset --keep`, which refuses rather than overwrite an edit made meanwhile.
  const rollback = () => {
    const now = git(repo, ['rev-parse', '--verify', 'HEAD']).stdout.trim();
    if (now === commit) {
      git(repo, ['reset', '--quiet', '--keep', base]);
    }
  };
  try {
    if (at === base) {
      const merge = git(
        repo,
        ['merge', '--ff-only', '--no-overwrite-ignore', '--quiet', commit],
        { ok: [0, 1, 128] },
      );
      if (merge.status !== 0) {
        rollback();
        const reason = visible(merge.stderr.trim().split('\n')[0] ?? '');
        return final(
          'not_applied',
          `Not applied: git refused to fast-forward ${branch} to commit ${c} (${reason}). Nothing changed.`,
        );
      }
    }
    const valid = oa(['validate', config], repo);
    if (valid.status !== 0) {
      rollback();
      return final(
        'invalid',
        `Not applied: oa validate refused the configuration with commit ${c}, so ${branch} is back at ${short(base)} and the daemon runs what it ran. Run oa validate ${config} on the server to see why.`,
      );
    }
    const reload = oa(['reload'], repo);
    if (reload.status !== 0) {
      rollback();
      const again = oa(['reload'], repo);
      return final(
        'reload_failed',
        again.status === 0
          ? `Not applied: the reload with commit ${c} failed, so ${branch} is back at ${short(base)} and the daemon runs what it ran. Its log says why.`
          : `Not applied: the reload with commit ${c} failed, so ${branch} is back at ${short(base)}. A second reload failed too: run oa reload on the server.`,
      );
    }
    const reloaded = reload.stdout.split('\n').find((l) => l.startsWith('reloaded:'));
    const restart = /restart required for: [a-z, ]+/.exec(reload.stderr)?.[0];
    return final(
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

function main(argv) {
  const [command, ...rest] = argv;
  const { values } = parseArgs({
    args: rest,
    options: {
      repo: { type: 'string' },
      branch: { type: 'string', default: 'main' },
      run: { type: 'string' },
      'max-chars': { type: 'string' },
      'max-total': { type: 'string' },
      allow: { type: 'string' },
      protect: { type: 'string' },
      outcome: { type: 'string' },
      base: { type: 'string' },
      commit: { type: 'string' },
      choice: { type: 'string' },
      config: { type: 'string' },
    },
    strict: true,
  });
  if (typeof values.repo !== 'string' || values.repo === '' || !statSync(values.repo).isDirectory()) {
    throw new Unexpected('--repo is missing or not a directory');
  }
  if (command === 'check') {
    return gate(values);
  }
  if (command === 'propose') {
    return propose(values);
  }
  if (command === 'settle') {
    return settle(values);
  }
  throw new Unexpected(`unknown command ${JSON.stringify(command ?? null)}: check, propose or settle`);
}

if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const out = main(process.argv.slice(2));
    process.stdout.write(out === null ? 'ok\n' : `${JSON.stringify(out)}\n`);
  } catch (err) {
    process.stderr.write(
      err instanceof GateFailure
        ? `${err.message}\n`
        : `automation-builder: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exitCode = 1;
  }
}
