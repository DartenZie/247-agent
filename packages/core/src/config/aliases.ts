/**
 * Older names of task fields (#132, docs/internal/config.md "Older field names"). Each is
 * read as its new name until 1.0: parsing moves the value to the new name before the schema
 * sees it, so the rest of the core knows one name per concept. Giving both names in one
 * place is an error that names both; each use of an older name is a warning, from
 * `oa validate` and once per load in the daemon's log.
 *
 * The normalisers are pure and idempotent: a normalised value comes back unchanged. The
 * executor runs them over what it stored before an upgrade too (`pinnedTask`, and each
 * runner over its own action), so a run pinned under an older name still runs.
 */

/** One older name where it stands, relative to what was normalised. */
export interface AliasUse {
  /** The path of the older name: `['trigger', 'type_any']`. */
  path: (string | number)[];
  /** The older name as written: `type_any`, `result.schema`. */
  old: string;
  /** The name to write instead: `type`. */
  name: string;
  /** Where the value is after normalising: `['trigger', 'type']`. */
  newPath: (string | number)[];
}

export interface Normalised {
  value: unknown;
  /** Each older name read, at its path. */
  uses: AliasUse[];
  /** Each place both names were given; the value keeps the new one. */
  conflicts: AliasUse[];
}

/** An older name of a field of one kind of object: `old` is a path in it, `name` a key. */
interface Alias {
  old: readonly string[];
  name: string;
}

const TRIGGER_ALIASES: readonly Alias[] = [{ old: ['type_any'], name: 'type' }];
const ACTION_ALIASES: Partial<Record<string, readonly Alias[]>> = {
  llm: [{ old: ['input'], name: 'prompt' }],
  agent: [{ old: ['result', 'schema'], name: 'output_schema' }],
};
const POST_GATE_ALIASES: readonly Alias[] = [{ old: ['shell'], name: 'cmd' }];

type Path = (string | number)[];

function isRecord(x: unknown): x is Record<string, unknown> {
  return x !== null && typeof x === 'object' && !Array.isArray(x);
}

/** `obj` with each alias moved to its new name; `obj` itself when it holds none. */
function applyAliases(
  obj: Record<string, unknown>,
  aliases: readonly Alias[],
  at: Path,
  out: Normalised,
): Record<string, unknown> {
  let value = obj;
  for (const alias of aliases) {
    const [head, ...rest] = alias.old;
    if (head === undefined || !(head in value)) {
      continue;
    }
    let old: unknown;
    let without: Record<string, unknown>;
    if (rest.length === 0) {
      ({ [head]: old, ...without } = value);
    } else {
      // A nested older name (`result.schema`): only one level deep is needed.
      const [leaf] = rest;
      const parent = value[head];
      if (leaf === undefined || !isRecord(parent) || !(leaf in parent)) {
        continue;
      }
      const { [leaf]: inner, ...others } = parent;
      old = inner;
      without = { ...value, [head]: others };
    }
    const use = {
      path: [...at, ...alias.old],
      old: alias.old.join('.'),
      name: alias.name,
      newPath: [...at, alias.name],
    };
    if (alias.name in value) {
      out.conflicts.push(use);
      value = without;
      continue;
    }
    out.uses.push(use);
    value = { ...without, [alias.name]: old };
  }
  return value;
}

function normaliseTriggerInto(raw: unknown, at: Path, out: Normalised): unknown {
  if (!isRecord(raw) || raw.kind !== 'event') {
    return raw;
  }
  return applyAliases(raw, TRIGGER_ALIASES, at, out);
}

function normaliseActionInto(raw: unknown, at: Path, out: Normalised): unknown {
  if (!isRecord(raw) || typeof raw.kind !== 'string') {
    return raw;
  }
  let value = applyAliases(raw, ACTION_ALIASES[raw.kind] ?? [], at, out);
  if (raw.kind === 'sequence' && Array.isArray(value.steps)) {
    const steps: unknown[] = value.steps;
    const next = steps.map((s, k) => normaliseActionInto(s, [...at, 'steps', k], out));
    if (next.some((s, k) => s !== steps[k])) {
      value = { ...value, steps: next };
    }
  }
  if (raw.kind === 'agent' && Array.isArray(value.post)) {
    const post: unknown[] = value.post;
    const next = post.map((g, k) =>
      isRecord(g) ? applyAliases(g, POST_GATE_ALIASES, [...at, 'post', k], out) : g,
    );
    if (next.some((g, k) => g !== post[k])) {
      value = { ...value, post: next };
    }
  }
  return value;
}

function fresh(): Normalised {
  return { value: undefined, uses: [], conflicts: [] };
}

/** An action (a sequence with its steps, an agent with its post gates) under its new names. */
export function normaliseAction(raw: unknown, at: Path = []): Normalised {
  const out = fresh();
  out.value = normaliseActionInto(raw, at, out);
  return out;
}

/** A task's trigger and action under their new names. Anything that is not a task passes. */
export function normaliseTask(raw: unknown, at: Path = []): Normalised {
  const out = fresh();
  if (!isRecord(raw)) {
    out.value = raw;
    return out;
  }
  const trigger = normaliseTriggerInto(raw.trigger, [...at, 'trigger'], out);
  const action = normaliseActionInto(raw.action, [...at, 'action'], out);
  out.value = trigger === raw.trigger && action === raw.action ? raw : { ...raw, trigger, action };
  return out;
}

/** `normaliseAction`'s value: what a runner parses, so an action stored under older names runs. */
export function currentAction(raw: unknown): unknown {
  return normaliseAction(raw).value;
}

/**
 * A task definition a run pinned (`runs.config`), as this build reads it: older names
 * moved, and an event trigger's `type` a list as the schema returns it now. The stored
 * definition passed the schema when it was pinned, so nothing else needs checking.
 */
export function pinnedTask(raw: unknown): unknown {
  const { value } = normaliseTask(raw);
  if (!isRecord(value) || !isRecord(value.trigger) || typeof value.trigger.type !== 'string') {
    return value;
  }
  return { ...value, trigger: { ...value.trigger, type: [value.trigger.type] } };
}

/**
 * Where pattern `i` of an event trigger's `type` stands, as written: `type` itself when it
 * is the only one (a string, or a list of one), else `type[i]`.
 */
export function typePath(types: readonly string[], i: number): Path {
  return types.length === 1 ? ['type'] : ['type', i];
}

/** The warning for one use of an older name. */
export function aliasWarning(use: AliasUse): string {
  return `"${use.old}" is an older name of "${use.name}" and is still read; write "${use.name}" instead`;
}

/** The error for both names given in one place. */
export function aliasConflict(use: AliasUse): string {
  return `"${use.name}" and its older name "${use.old}" are both given; keep only "${use.name}"`;
}

/**
 * The older names a tasks file uses, one per use, at `tasks[<i>].<path>`, before the schema
 * normalises them away. `doc` is the parsed YAML of the file.
 */
export function tasksFileAliases(doc: unknown): AliasUse[] {
  if (!isRecord(doc) || !Array.isArray(doc.tasks)) {
    return [];
  }
  const tasks: unknown[] = doc.tasks;
  return tasks.flatMap((t, i) => normaliseTask(t, ['tasks', i]).uses);
}
