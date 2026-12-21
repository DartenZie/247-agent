/**
 * The `_meta` of `session/new` that takes tools away from an agent (docs/internal/agent-action.md,
 * "Tools the task does not grant"): an `acp` manifest's `session.without` maps an ACP tool
 * kind to the extra `_meta` that removes the agent program's tools of that kind, and each
 * kind the task's `tools` lacks contributes its entry. Plain data, merged by code.
 */
import type { JsonValue } from '../store/types.js';
import { TOOL_KINDS, type ToolKind } from './acp-types.js';

export type MetaObject = Record<string, JsonValue>;

/** `session.without` of a manifest: per tool kind, the `_meta` that removes it. */
export type SessionWithout = Partial<Record<ToolKind, MetaObject>>;

export type MetaMerge = { ok: true; value: MetaObject } | { ok: false; at: string };

function isObject(v: JsonValue): v is MetaObject {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function mergeValue(
  a: JsonValue,
  b: JsonValue,
  at: string,
): { ok: true; value: JsonValue } | { ok: false; at: string } {
  if (isObject(a) && isObject(b)) {
    return mergeMeta(a, b, at);
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    const seen = new Set(a.map((x) => JSON.stringify(x)));
    return { ok: true, value: [...a, ...b.filter((x) => !seen.has(JSON.stringify(x)))] };
  }
  if (!isObject(a) && !Array.isArray(a) && !isObject(b) && !Array.isArray(b) && a === b) {
    return { ok: true, value: a };
  }
  return { ok: false, at };
}

/**
 * Deep merge: objects merge key by key, arrays concatenate without the items `a` already
 * holds (compared as JSON), an equal scalar stays. Any other pair (two different scalars, a
 * scalar or an array against an object) is a conflict at its dotted path.
 */
export function mergeMeta(a: MetaObject, b: MetaObject, path = ''): MetaMerge {
  const out: MetaObject = { ...a };
  for (const [key, value] of Object.entries(b)) {
    const at = path === '' ? key : `${path}.${key}`;
    const mine = out[key];
    if (mine === undefined) {
      out[key] = value;
      continue;
    }
    const merged = mergeValue(mine, value, at);
    if (!merged.ok) {
      return merged;
    }
    out[key] = merged.value;
  }
  return { ok: true, value: out };
}

/**
 * What `session/new` gets for a task that grants `granted`: the merge of the entry of every
 * kind it does not grant, in `TOOL_KINDS` order, and those kinds (for the log). No entry
 * applies: no `_meta`. `oa validate` refuses entries that conflict (`withoutConflict`).
 */
export function withoutMeta(
  without: SessionWithout | undefined,
  granted: readonly string[],
): { meta: MetaObject | undefined; kinds: ToolKind[] } {
  const kinds = TOOL_KINDS.filter((k) => without?.[k] !== undefined && !granted.includes(k));
  if (without === undefined || kinds.length === 0) {
    return { meta: undefined, kinds };
  }
  const merged = mergeEntries(without, kinds);
  if (!merged.ok) {
    throw new Error(`session.without: the entries conflict at "${merged.at}"`);
  }
  return { meta: merged.value, kinds };
}

/**
 * The path at which two entries of `without` set different values, if any. Merging every
 * entry finds it, so no task's combination of withheld kinds can conflict.
 */
export function withoutConflict(without: SessionWithout): string | undefined {
  const merged = mergeEntries(without, TOOL_KINDS);
  return merged.ok ? undefined : merged.at;
}

function mergeEntries(without: SessionWithout, kinds: readonly ToolKind[]): MetaMerge {
  let meta: MetaObject = {};
  for (const kind of kinds) {
    const merged = mergeMeta(meta, without[kind] ?? {});
    if (!merged.ok) {
      return merged;
    }
    meta = merged.value;
  }
  return { ok: true, value: meta };
}
