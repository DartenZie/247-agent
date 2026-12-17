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

/** Characters of one quoted value; a longer one is cut with `…` inside the quotes. */
export const QUOTE_CHARS = 120;
/** Items of one list a message names; the rest are counted. */
export const LIST_ITEMS = 20;
/** Characters of a command, an `exec` or a prompt a message shows before it is cut. */
export const LONG_CHARS = 300;

/** An untrusted value for a message: escaped, cut at `QUOTE_CHARS`, in double quotes. */
export function quote(value: unknown): string {
  const text = typeof value === 'string' ? value : canonical(value);
  const chars = Array.from(text);
  const cut = chars.length > QUOTE_CHARS ? `${chars.slice(0, QUOTE_CHARS - 1).join('')}…` : text;
  return `"${escapeText(cut)}"`;
}

/**
 * A command, an `exec` or a prompt for a message: escaped and in double quotes like `quote`,
 * cut at `LONG_CHARS` with a note after the quotes that says how much is shown.
 */
export function quoteLong(value: string): string {
  const chars = Array.from(value);
  if (chars.length <= LONG_CHARS) {
    return `"${escapeText(value)}"`;
  }
  return `"${escapeText(chars.slice(0, LONG_CHARS).join(''))}…" (cut: ${String(LONG_CHARS)} of ${String(chars.length)} characters shown)`;
}

/** Quoted items joined by `, `; past `LIST_ITEMS` the rest are counted (`and 3 more`). */
export function quoteList(items: readonly string[]): string {
  const shown = items.slice(0, LIST_ITEMS).map(quote).join(', ');
  return items.length > LIST_ITEMS
    ? `${shown} and ${String(items.length - LIST_ITEMS)} more`
    : shown;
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
 * Any value for a line of the floor: `unset`, a number or boolean, a string quoted and cut
 * at `LONG_CHARS`, anything else as JSON with sorted keys, escaped and cut, with a note.
 */
export function showLong(v: unknown): string {
  if (v === undefined) {
    return 'unset';
  }
  if (v === null || typeof v === 'number' || typeof v === 'boolean') {
    return String(v);
  }
  if (typeof v === 'string') {
    return quoteLong(v);
  }
  const chars = Array.from(canonical(v));
  const text = escapeText(chars.slice(0, LONG_CHARS).join(''), false);
  return chars.length > LONG_CHARS
    ? `${text}… (cut: ${String(LONG_CHARS)} of ${String(chars.length)} characters shown)`
    : text;
}

/** A value as one text: a string as it is, anything else as JSON with sorted keys. */
function plainText(v: unknown): string {
  return typeof v === 'string' ? v : canonical(v);
}

/** Characters shown before the first difference of a long pair. */
const LEAD_CHARS = 60;

/**
 * Two values for an `old → new` line. A long pair is shown from just before where the two
 * first differ, so a change at the end of a long prompt is not cut away; `…` marks text
 * left out, and a value cut at the end says how much it shows.
 */
export function showPair(a: unknown, b: unknown): [string, string] {
  const scalar = (v: unknown): boolean =>
    v === undefined || v === null || typeof v === 'number' || typeof v === 'boolean';
  if (scalar(a) || scalar(b)) {
    return [showLong(a), showLong(b)];
  }
  const ta = Array.from(plainText(a));
  const tb = Array.from(plainText(b));
  if (ta.length <= LONG_CHARS && tb.length <= LONG_CHARS) {
    return [showLong(a), showLong(b)];
  }
  let i = 0;
  while (i < ta.length && i < tb.length && ta[i] === tb[i]) {
    i += 1;
  }
  const start = Math.max(0, i - LEAD_CHARS);
  const one = (v: unknown, chars: string[]): string => {
    const part = chars.slice(start, start + LONG_CHARS).join('');
    const cut = start + LONG_CHARS < chars.length;
    const text = typeof v === 'string' ? escapeText(part) : escapeText(part, false);
    const body = `${start > 0 ? '…' : ''}${text}${cut ? '…' : ''}`;
    const shown = typeof v === 'string' ? `"${body}"` : body;
    return start > 0 || cut
      ? `${shown} (${String(Math.min(LONG_CHARS, chars.length - start))} of ${String(chars.length)} characters shown)`
      : shown;
  };
  return [one(a, ta), one(b, tb)];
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
