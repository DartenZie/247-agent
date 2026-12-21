import { z } from 'zod';

import { errorMessage } from '../errors.js';
import { parseJsonText } from '../parse-text.js';
import { NonRetryableError } from './types.js';

/**
 * `output_schema` of an `llm` or `agent` action given as a path: a JSON Schema file
 * relative to the agent.yaml directory, read like `system_file` (static, under the
 * configuration directory, checked by `oa validate`).
 */
export const OutputSchemaFile = z
  .string()
  .min(1)
  .refine(
    (p) => !p.includes('${'),
    'output_schema is a static path or an inline JSON Schema; put dynamic content in "prompt"',
  );

/**
 * What is wrong with the text of an `output_schema` file, or the schema it holds. An `llm`
 * action needs `"type": "object"` at the top (`object`), as the inline form does; an
 * `agent` result is checked on top of `{status, summary}` and takes any schema object.
 */
export function parseSchemaText(
  text: string,
  file: string,
  opts: { object: boolean },
): { ok: true; schema: Record<string, unknown> } | { ok: false; error: string } {
  let doc: unknown;
  try {
    // A syntax error names the line and column, never the text (#341).
    doc = parseJsonText(text);
  } catch (err) {
    return { ok: false, error: `output_schema ${file}: ${errorMessage(err)}` };
  }
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) {
    return { ok: false, error: `output_schema ${file} must be a JSON Schema object` };
  }
  const schema = doc as Record<string, unknown>;
  if (opts.object && schema.type !== 'object') {
    return {
      ok: false,
      error: `output_schema ${file} must be a JSON Schema with "type": "object"`,
    };
  }
  return { ok: true, schema };
}

/** The schema of an `output_schema` file, or a non-retryable failure of the run. */
export function readSchemaFile(
  read: (file: string) => string,
  file: string,
  opts: { object: boolean },
): Record<string, unknown> {
  const r = parseSchemaText(read(file), file, opts);
  if (!r.ok) {
    throw new NonRetryableError(r.error);
  }
  return r.schema;
}
