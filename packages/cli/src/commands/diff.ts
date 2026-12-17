import { parseArgs } from 'node:util';

import {
  CHANGE_LEVELS,
  compareConfigTrees,
  escapeText,
  escapeJson,
  loadConfigTree,
  type ConfigComparison,
  type ConfigTree,
} from '@247-agent/core';

import { EXIT, UsageError, type Io } from '../io.js';

export const DIFF_USAGE = `usage: oa diff [--json] [--max-chars <n>] <old> <new>

Compares two configurations, each an agent.yaml or the directory that holds it, and prints
what changed: first what the new one may do that the old one could not (widened), then
every other change, those that need reading first, then what it may no longer do
(narrowed). Needs no daemon. A task is compared by what it can do, wherever its steps sit;
chat permissions by effect: the tasks chat may start, the events it may publish, the tasks
and waits those events reach. Values that may be secrets are masked and the secrets file
is never read. Both trees must validate; a tasks file or manifest that leads out of its
tree is not read.

options:
  --json              print the comparison as JSON
  --max-chars <n>     text only: stop before n characters (at least 200), at a line, and
                      say how much was left out

exit: 0 compared (with or without changes), 1 a tree is invalid or cannot be read, 2 usage
`;

/** The shortest `--max-chars`: the summary, a few lines and the note on what was left out. */
const MIN_CHARS = 200;

/** The summary line: the count of each level, or `no changes`. */
function summary(r: ConfigComparison): string {
  if (!r.changed) {
    return 'no changes';
  }
  return CHANGE_LEVELS.map((l) => `${String(r.counts[l])} ${l}`).join(', ');
}

/** The text report, one change per line, each line complete on its own. */
export function diffLines(r: ConfigComparison): string[] {
  const width = Math.max(...CHANGE_LEVELS.map((l) => l.length));
  return [
    summary(r),
    ...r.changes.map((c) => `${c.level.padEnd(width)}  ${c.subject}: ${c.message}`),
    ...r.not_compared.map(
      (x) =>
        `${'-'.padEnd(width)}  not compared: "${escapeText(x.file)}", ${x.reason}${x.tree === undefined ? '' : ` (${x.tree} tree only)`}`,
    ),
  ];
}

/**
 * The first lines that fit in `max` characters with the note on what was left out: the
 * summary always, then changes in output order, so the widened ones go first.
 */
export function shorten(lines: string[], r: ConfigComparison, max: number): string[] {
  if (lines.join('\n').length <= max) {
    return lines;
  }
  const note = (kept: number): string => {
    const left = r.changes.slice(Math.max(0, kept - 1));
    const by = CHANGE_LEVELS.map(
      (l) => `${String(left.filter((c) => c.level === l).length)} ${l}`,
    ).join(', ');
    return `… shortened: ${String(lines.length - kept)} of ${String(lines.length - 1)} lines left out (${by}); oa diff without --max-chars prints them all`;
  };
  let kept = 1;
  let size = (lines[0] ?? '').length;
  while (kept < lines.length) {
    const next = size + 1 + (lines[kept] ?? '').length;
    if (next + 1 + note(kept + 1).length > max) {
      break;
    }
    size = next;
    kept += 1;
  }
  return [...lines.slice(0, kept), note(kept)];
}

export function diff(args: string[], io: Io): number {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      json: { type: 'boolean' },
      'max-chars': { type: 'string' },
    },
  });
  if (positionals.length !== 2) {
    throw new UsageError('diff: takes two configurations: oa diff <old> <new>');
  }
  let max: number | undefined;
  if (values['max-chars'] !== undefined) {
    if (values.json === true) {
      throw new UsageError('diff: --max-chars applies to the text output, not to --json');
    }
    max = Number(values['max-chars']);
    if (!Number.isInteger(max) || max < MIN_CHARS) {
      throw new UsageError(`diff: --max-chars must be an integer of at least ${String(MIN_CHARS)}`);
    }
  }
  const [oldArg, newArg] = positionals as [string, string];
  const sides: [string, string][] = [
    ['old', oldArg],
    ['new', newArg],
  ];
  const trees: ConfigTree[] = [];
  let usage = false;
  for (const [label, arg] of sides) {
    const r = loadConfigTree(arg);
    if (r.ok) {
      trees.push(r.tree);
      continue;
    }
    usage ||= r.usage;
    for (const line of r.lines) {
      io.err(`${label}: ${escapeText(line, false)}`);
    }
  }
  if (usage) {
    io.err(DIFF_USAGE);
    return EXIT.usage;
  }
  const [o, n] = trees;
  if (o === undefined || n === undefined) {
    return EXIT.failed;
  }
  const report = compareConfigTrees(o, n);
  if (values.json === true) {
    io.out(escapeJson(report, 2));
    return EXIT.ok;
  }
  const lines = diffLines(report);
  for (const line of max === undefined ? lines : shorten(lines, report, max)) {
    io.out(line);
  }
  return EXIT.ok;
}
