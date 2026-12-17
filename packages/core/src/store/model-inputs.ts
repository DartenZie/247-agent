import type { Database, Statement } from 'better-sqlite3';

import { redact } from '../secrets/redact.js';
import type { JsonValue } from './types.js';

/**
 * What each model call of a run was sent (docs/internal/store.md, `model_inputs`): kept with
 * the run and deleted with it by `retention.runs`, so a strange answer can be debugged after
 * the conversation's entries are gone. The calls of one turn repeat the turn's history, so a
 * row stores only what differs from the call before it in the same run.
 */

/** One model call's input as the API returns it. Secrets are redacted before it is stored. */
export type ModelInput =
  | {
      /** A call of a tool loop (`ctx.llm.converse`): the chat turn's replies. */
      kind: 'converse';
      provider: string;
      model: string;
      system: JsonValue[];
      messages: JsonValue[];
      tools: JsonValue[];
      tool_choice?: string | undefined;
      max_tokens: number;
      effort?: string | undefined;
    }
  | {
      /** A single completion (`ctx.llm.call`): a conversation's summary. */
      kind: 'call';
      provider: string;
      model: string;
      system?: string | undefined;
      input: string;
      max_tokens: number;
      effort?: string | undefined;
    };

export interface ModelInputRecord {
  /** The call's name in the run: `reply:<n>` for the turn's n-th call, `summary:<when>`. */
  name: string;
  /** When it was recorded: just before the call was made. */
  ts: string;
  input: ModelInput;
}

/** `ctx.modelInputs`: records the input of the run's model calls. Bound to one run. */
export interface ModelInputsPort {
  /**
   * Records what call `name` sends, before it is made. Recording a name again (the same call
   * repeated by a retry) replaces it. Never throws: inspection must not fail a turn.
   */
  record(name: string, input: ModelInput): void;
}

interface Row {
  id: number;
  run_id: string;
  name: string;
  ts: string;
  base: number | null;
  keep: number;
  input: string;
}

/** A stored input: the full input, or a converse input with only what its base lacks. */
type Stored =
  | Extract<ModelInput, { kind: 'call' }>
  | (Omit<Extract<ModelInput, { kind: 'converse' }>, 'system' | 'tools'> & {
      /** Null: the same as the base's. */
      system: JsonValue[] | null;
      tools: JsonValue[] | null;
    });

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

export class ModelInputStore {
  private readonly getStmt: Statement;
  private readonly byIdStmt: Statement;
  private readonly baseStmt: Statement;
  private readonly dependentsStmt: Statement;
  private readonly insertStmt: Statement;
  private readonly updateStmt: Statement;
  private readonly listStmt: Statement;
  private readonly deleteForRunStmt: Statement;

  constructor(private readonly db: Database) {
    this.getStmt = db.prepare('SELECT * FROM model_inputs WHERE run_id = ? AND name = ?');
    this.byIdStmt = db.prepare('SELECT * FROM model_inputs WHERE id = ?');
    // The newest converse input of the run before `id`: what a new call most likely extends.
    this.baseStmt = db.prepare(
      `SELECT * FROM model_inputs
       WHERE run_id = ? AND id < ? AND json_extract(input, '$.kind') = 'converse'
       ORDER BY id DESC LIMIT 1`,
    );
    this.dependentsStmt = db.prepare('SELECT * FROM model_inputs WHERE base = ? ORDER BY id');
    this.insertStmt = db.prepare(
      `INSERT INTO model_inputs (run_id, name, ts, base, keep, input)
       VALUES (@run_id, @name, @ts, @base, @keep, @input)`,
    );
    this.updateStmt = db.prepare(
      'UPDATE model_inputs SET ts = @ts, base = @base, keep = @keep, input = @input WHERE id = @id',
    );
    this.listStmt = db.prepare('SELECT * FROM model_inputs WHERE run_id = ? ORDER BY id');
    this.deleteForRunStmt = db.prepare('DELETE FROM model_inputs WHERE run_id = ?');
  }

  /** See `ModelInputsPort.record`. */
  record(runId: string, name: string, input: ModelInput, ts: string): void {
    this.db.transaction(() => {
      const existing = this.getStmt.get(runId, name) as Row | undefined;
      if (existing !== undefined) {
        // A later call extends this one: give it the whole input before this one changes.
        for (const dep of this.dependentsStmt.all(existing.id) as Row[]) {
          this.updateStmt.run({
            id: dep.id,
            ts: dep.ts,
            base: null,
            keep: 0,
            input: JSON.stringify(this.full(dep)),
          });
        }
      }
      const id = existing?.id ?? Number.MAX_SAFE_INTEGER;
      const baseRow = this.baseStmt.get(runId, id) as Row | undefined;
      const row = { ts, ...this.encode(input, baseRow) };
      if (existing === undefined) {
        this.insertStmt.run({ run_id: runId, name, ...row });
      } else {
        this.updateStmt.run({ id: existing.id, ...row });
      }
    })();
  }

  /** The run's inputs, oldest first, each whole. */
  forRun(runId: string): ModelInputRecord[] {
    return (this.listStmt.all(runId) as Row[]).map((r) => ({
      name: r.name,
      ts: r.ts,
      input: this.full(r),
    }));
  }

  /** Retention: the inputs of these runs (step 1, before the runs). */
  deleteForRuns(runIds: readonly string[]): number {
    let n = 0;
    for (const id of runIds) {
      n += this.deleteForRunStmt.run(id).changes;
    }
    return n;
  }

  /** What to store for `input`: only what `baseRow` does not already hold. */
  private encode(
    input: ModelInput,
    baseRow: Row | undefined,
  ): { base: number | null; keep: number; input: string } {
    if (input.kind !== 'converse' || baseRow === undefined) {
      return { base: null, keep: 0, input: JSON.stringify(input) };
    }
    const base = this.full(baseRow);
    if (base.kind !== 'converse') {
      return { base: null, keep: 0, input: JSON.stringify(input) };
    }
    let keep = 0;
    while (
      keep < input.messages.length &&
      keep < base.messages.length &&
      same(input.messages[keep], base.messages[keep])
    ) {
      keep += 1;
    }
    const stored: Stored = {
      ...input,
      system: same(input.system, base.system) ? null : input.system,
      tools: same(input.tools, base.tools) ? null : input.tools,
      messages: input.messages.slice(keep),
    };
    return { base: baseRow.id, keep, input: JSON.stringify(stored) };
  }

  /** The whole input of a row, its base's messages and blocks put back. */
  private full(row: Row): ModelInput {
    const stored = JSON.parse(row.input) as Stored;
    if (stored.kind !== 'converse') {
      return stored;
    }
    const baseRow =
      row.base === null ? undefined : (this.byIdStmt.get(row.base) as Row | undefined);
    const base = baseRow === undefined ? undefined : this.full(baseRow);
    const b = base?.kind === 'converse' ? base : undefined;
    return {
      ...stored,
      system: stored.system ?? b?.system ?? [],
      tools: stored.tools ?? b?.tools ?? [],
      messages: [...(b?.messages.slice(0, row.keep) ?? []), ...stored.messages],
    };
  }
}

/** Replaces secret values in every string of a JSON value. */
function redactJson(value: JsonValue, hide: readonly (readonly [string, string])[]): JsonValue {
  if (typeof value === 'string') {
    return redact(value, hide);
  }
  if (Array.isArray(value)) {
    return value.map((v) => redactJson(v, hide));
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactJson(v, hide)]));
  }
  return value;
}

/**
 * The port for one run. Every string of an input passes `redact()` with `hide` first, so
 * a secret that reached the model (a value in a tool result or an extension's text) is not
 * kept; a failure to record is logged by `onError` and dropped.
 */
export function bindModelInputs(
  store: ModelInputStore,
  runId: string,
  opts: {
    hide: () => readonly (readonly [string, string])[];
    now: () => string;
    onError: (err: unknown) => void;
  },
): ModelInputsPort {
  return {
    record: (name, input) => {
      try {
        const hide = opts.hide();
        const clean =
          hide.length === 0
            ? input
            : (redactJson(input as unknown as JsonValue, hide) as unknown as ModelInput);
        store.record(runId, name, clean, opts.now());
      } catch (err) {
        opts.onError(err);
      }
    },
  };
}
