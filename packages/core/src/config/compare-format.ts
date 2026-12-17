/**
 * The change record of `oa diff` and the quoting that keeps untrusted text from shaping its
 * output (docs/internal/config.md, "Comparing two configurations"). Every name, path or
 * value from a tree goes through `quote`: one line, in double quotes, with every control,
 * format and line-separator character escaped, so a name cannot start a line of its own or
 * pass for the command's words.
 */

import { escapeText } from '../text-escape.js';

/** Ordered: what may do more comes first. */
export const CHANGE_LEVELS = ['widened', 'changed', 'narrowed'] as const;
export type ChangeLevel = (typeof CHANGE_LEVELS)[number];

/** Ordered: the sections of the output within a level. */
export const CHANGE_SECTIONS = [
  'chat',
  'tree',
  'secrets',
  'agent',
  'connectors',
  'tasks',
  'files',
] as const;
export type ChangeSection = (typeof CHANGE_SECTIONS)[number];

/** One finding. `message` is built by code; every untrusted part of it is quoted. */
export interface ConfigChange {
  level: ChangeLevel;
  section: ChangeSection;
  /** A stable code: `chat.start`, `task.added`, `secret.reference`, … */
  kind: string;
  /** What it is about, quoted: `task "deploy"`, `connector "chat"`, `agent.yaml`. */
  subject: string;
  message: string;
  task?: string;
  connector?: string;
  secret?: string;
  file?: string;
  /** A config path inside the subject: `action.steps[1]`, `defaults.sandbox`. */
  path?: string;
  /** The names a set change added or removed, raw. */
  items?: string[];
  /**
   * A change that cannot be judged by its kind (a command, a filter, a prompt, a template):
   * listed first among the changed lines, and the text says it needs reading.
   */
  needs_reading?: true;
  /**
   * Internal, never printed: the config paths whose new content this line shows, so the
   * floor of `compare.ts` does not show them again.
   */
  shows?: string[];
}

/** A change before its subject and section are filled in. */
export type ChangeDraft = Omit<ConfigChange, 'section' | 'subject'> &
  Partial<Pick<ConfigChange, 'section' | 'subject'>>;

/**
 * Characters of a pair of values up to which both are shown whole. A longer pair shows
 * where the two differ, with the equal stretches between counted (`showPair`). Nothing a
 * line names is ever cut: the only limit on length is `--max-chars`, in whole lines.
 */
export const LONG_CHARS = 300;
/** Characters of equal text kept on each side of a difference. */
const CONTEXT_CHARS = 40;
/** Edits past which a pair is shown whole rather than as its differences. */
const MAX_EDITS = 2000;

/** An untrusted value for a message: escaped, whole, in double quotes. */
export function quote(value: unknown): string {
  const text = typeof value === 'string' ? value : canonical(value);
  return `"${escapeText(text)}"`;
}

/** A command, an `exec` or a prompt for a message: as `quote`, whole. */
export function quoteLong(value: string): string {
  return quote(value);
}

/** Quoted items joined by `, `, every one of them. */
export function quoteList(items: readonly string[]): string {
  return items.map(quote).join(', ');
}

/** A value for a message: `unset`, a number, a list of strings, else quoted. */
export function show(v: unknown): string {
  if (v === undefined) {
    return 'unset';
  }
  if (typeof v === 'number' || typeof v === 'boolean') {
    return String(v);
  }
  if (Array.isArray(v) && v.every((x) => typeof x === 'string')) {
    return v.length === 0 ? '[]' : `[${quoteList(v)}]`;
  }
  return quote(v);
}

/**
 * Any value for a line, whole: `unset`, a number or boolean, a string quoted, anything
 * else as JSON with sorted keys, escaped.
 */
export function showLong(v: unknown): string {
  if (v === undefined) {
    return 'unset';
  }
  if (v === null || typeof v === 'number' || typeof v === 'boolean') {
    return String(v);
  }
  if (typeof v === 'string') {
    return quote(v);
  }
  return escapeText(canonical(v), false);
}

/** A value as one text: a string as it is, anything else as JSON with sorted keys. */
function plainText(v: unknown): string {
  return typeof v === 'string' ? v : canonical(v);
}

/** One run of a character diff: equal on both sides, only in the old, only in the new. */
interface DiffRun {
  op: 'equal' | 'old' | 'new';
  chars: string[];
}

/**
 * The shortest edit script from `a` to `b` (Myers), as runs; undefined past `maxEdits`
 * edits, where showing both whole says more than the differences would.
 */
export function diffChars(
  a: readonly string[],
  b: readonly string[],
  maxEdits: number,
): DiffRun[] | undefined {
  const n = a.length;
  const m = b.length;
  const limit = Math.min(n + m, maxEdits);
  const off = limit + 1;
  const v = new Int32Array(2 * limit + 3);
  const trace: Int32Array[] = [];
  let found = false;
  for (let d = 0; d <= limit && !found; d += 1) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x =
        k === -d || (k !== d && (v[off + k - 1] ?? 0) < (v[off + k + 1] ?? 0))
          ? (v[off + k + 1] ?? 0)
          : (v[off + k - 1] ?? 0) + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x += 1;
        y += 1;
      }
      v[off + k] = x;
      if (x >= n && y >= m) {
        found = true;
        break;
      }
    }
  }
  if (!found) {
    return undefined;
  }
  const steps: { op: DiffRun['op']; ch: string }[] = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 1; d >= 0; d -= 1) {
    const t = trace[d] ?? v;
    const k = x - y;
    const prevK =
      k === -d || (k !== d && (t[off + k - 1] ?? 0) < (t[off + k + 1] ?? 0)) ? k + 1 : k - 1;
    const prevX = d === 0 ? 0 : (t[off + prevK] ?? 0);
    const prevY = d === 0 ? 0 : prevX - prevK;
    while (x > prevX && y > prevY) {
      steps.push({ op: 'equal', ch: a[x - 1] ?? '' });
      x -= 1;
      y -= 1;
    }
    if (d > 0) {
      if (x === prevX) {
        steps.push({ op: 'new', ch: b[y - 1] ?? '' });
      } else {
        steps.push({ op: 'old', ch: a[x - 1] ?? '' });
      }
    }
    x = prevX;
    y = prevY;
  }
  const runs: DiffRun[] = [];
  for (const st of steps.reverse()) {
    const last = runs.at(-1);
    if (last?.op === st.op) {
      last.chars.push(st.ch);
    } else {
      runs.push({ op: st.op, chars: [st.ch] });
    }
  }
  return runs;
}

/** A side of a pair: text shown, and equal stretches left out, by their length. */
type Piece = { text: string } | { equal: number };

/**
 * Two values for an `old → new` line. A pair up to `LONG_CHARS` is shown whole. A longer
 * one shows every place where the two differ, each with `CONTEXT_CHARS` of equal text
 * around it, and a stretch of equal text between them as `… 700 equal characters …`.
 * The notes stand outside the quotes, so text in a value cannot pass for one. A pair too
 * different for that is shown whole.
 */
export function showPair(a: unknown, b: unknown): [string, string] {
  const scalar = (v: unknown): boolean =>
    v === undefined || v === null || typeof v === 'number' || typeof v === 'boolean';
  if (scalar(a) || scalar(b) || typeof a !== typeof b) {
    return [showLong(a), showLong(b)];
  }
  const ta = Array.from(plainText(a));
  const tb = Array.from(plainText(b));
  if (ta.length <= LONG_CHARS && tb.length <= LONG_CHARS) {
    return [showLong(a), showLong(b)];
  }
  const runs = diffChars(ta, tb, MAX_EDITS);
  if (runs === undefined) {
    return [showLong(a), showLong(b)];
  }
  const side = (keep: DiffRun['op']): Piece[] => {
    const out: Piece[] = [];
    const push = (chars: readonly string[]): void => {
      const last = out.at(-1);
      if (last !== undefined && 'text' in last) {
        last.text += chars.join('');
      } else if (chars.length > 0) {
        out.push({ text: chars.join('') });
      }
    };
    runs.forEach((r, i) => {
      if (r.op !== 'equal') {
        if (r.op === keep) {
          push(r.chars);
        }
        return;
      }
      const head = i === 0 ? 0 : CONTEXT_CHARS;
      const tail = i === runs.length - 1 ? 0 : CONTEXT_CHARS;
      // A note only where it leaves out more than it costs.
      if (r.chars.length <= head + tail + 30) {
        push(r.chars);
        return;
      }
      push(r.chars.slice(0, head));
      out.push({ equal: r.chars.length - head - tail });
      push(r.chars.slice(r.chars.length - tail));
    });
    return out;
  };
  const render = (pieces: Piece[], isString: boolean): string =>
    pieces
      .map((p) =>
        'text' in p
          ? isString
            ? `"${escapeText(p.text)}"`
            : escapeText(p.text, false)
          : `… ${String(p.equal)} equal characters …`,
      )
      .join(' ');
  const isString = typeof a === 'string';
  return [render(side('old'), isString), render(side('new'), isString)];
}

/**
 * `old → new` from two texts already masked. Where only masked text differs both read
 * alike, so the line says that they do differ.
 */
export function arrow(before: string, after: string): string {
  return `${before} → ${after}${before === after ? ' (the difference is in a masked value)' : ''}`;
}

/** A limit where more, or none (undefined), is wider. */
export function capLevel(o: unknown, n: unknown): ChangeLevel {
  const num = (v: unknown): number => (typeof v === 'number' ? v : Number.POSITIVE_INFINITY);
  return num(n) > num(o) ? 'widened' : num(n) < num(o) ? 'narrowed' : 'changed';
}

/** A limit for a message: `none` when unset. */
export function showCap(v: unknown): string {
  return v === undefined ? 'none' : show(v);
}

/** JSON with object keys sorted, so two equal values have the same text. */
export function canonical(value: unknown): string {
  const text = JSON.stringify(sortKeys(value)) as string | undefined;
  return text ?? 'undefined';
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeys);
  }
  if (value !== null && typeof value === 'object') {
    const o = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(o)
        .sort()
        .filter((k) => o[k] !== undefined)
        .map((k) => [k, sortKeys(o[k])]),
    );
  }
  return value;
}

/** A config path from keys and indexes: `action.steps[1].args`, `env["odd key"]`. */
export function configPath(segments: readonly (string | number)[]): string {
  let out = '';
  for (const s of segments) {
    if (typeof s === 'number') {
      out += `[${String(s)}]`;
    } else if (/^[A-Za-z_][A-Za-z0-9_-]*$/.test(s)) {
      out += out === '' ? s : `.${s}`;
    } else {
      out += `[${quote(s)}]`;
    }
  }
  return out;
}

/**
 * Kinds in the order a reader needs them within one subject: what a chat task may start
 * and reach before what it may read. Kinds not listed follow, by name.
 */
const KIND_ORDER = [
  'chat.action',
  'chat.start',
  'chat.confirm',
  'chat.emit',
  'chat.reach',
  'chat.wait',
  'chat.veto',
  'chat.tap_only',
  'chat.tools',
  'chat.inspect',
  'chat.field',
  'chat.setting',
  'chat.file',
  'task.added',
  'task.removed',
  'task.changed',
  'connector.added',
  'connector.removed',
  'connector.changed',
];

function kindRank(kind: string): number {
  const i = KIND_ORDER.indexOf(kind);
  return i === -1 ? KIND_ORDER.length : i;
}

/** A change with its keys in one order, so the JSON reads the same every time. */
function ordered(c: ConfigChange): ConfigChange {
  const { level, section, kind, subject, message, ...rest } = c;
  const optional = (
    ['task', 'connector', 'secret', 'file', 'path', 'items', 'needs_reading'] as const
  ).filter((k) => rest[k] !== undefined);
  return {
    level,
    section,
    kind,
    subject,
    message,
    ...Object.fromEntries(optional.map((k) => [k, rest[k]])),
  };
}

/** Sorts changes into the output order: level, section, subject, kind, then the message. */
export function sortChanges(changes: ConfigChange[]): ConfigChange[] {
  const rank = <T>(list: readonly T[], x: T): number => list.indexOf(x);
  return changes
    .map(ordered)
    .sort(
      (a, b) =>
        rank(CHANGE_LEVELS, a.level) - rank(CHANGE_LEVELS, b.level) ||
        Number(b.needs_reading === true) - Number(a.needs_reading === true) ||
        rank(CHANGE_SECTIONS, a.section) - rank(CHANGE_SECTIONS, b.section) ||
        cmp(a.subject, b.subject) ||
        kindRank(a.kind) - kindRank(b.kind) ||
        cmp(a.kind, b.kind) ||
        cmp(a.message, b.message),
    );
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
