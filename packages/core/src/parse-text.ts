/**
 * How every YAML or JSON file a person names is parsed: `agent.yaml`, a tasks file, a
 * manifest, the secrets file, a skill's front matter, a result schema, an event or stub
 * file (#341). A syntax error says the line, the column and the kind of error, and never
 * quotes the text: the file may be a secrets file named by mistake. The `yaml` library's
 * message quotes the lines around the error and some of its messages hold a token, a tag
 * or an alias name; its warnings go to `process.emitWarning` the same way; V8's JSON
 * message quotes the start of the text. So the error is rebuilt from fixed words, with no
 * `cause`, and warnings are not printed.
 */
import { parse, YAMLError, type ErrorCode } from 'yaml';

/** A syntax error in a YAML or JSON text; its message holds no part of the text. */
export class TextSyntaxError extends Error {
  constructor(
    readonly format: 'YAML' | 'JSON',
    /** What is wrong, in fixed words. */
    readonly kind: string,
    /** 1-based, when the parser said where. */
    readonly line?: number,
    readonly column?: number,
    /** The `yaml` library's error code, for a YAML error that has one. */
    readonly code?: ErrorCode,
  ) {
    super(
      `${format} syntax error${line === undefined ? '' : ` at line ${String(line)}, column ${String(column)}`}: ${kind}`,
    );
    this.name = 'TextSyntaxError';
  }
}

/** Every code the `yaml` library reports, in words; a new code fails the build here. */
const YAML_KINDS: Record<ErrorCode, string> = {
  ALIAS_PROPS: 'an alias with an anchor or a tag',
  BAD_ALIAS: 'an alias that cannot be resolved',
  BAD_COLLECTION_TYPE: 'a tag that does not fit its collection',
  BAD_DIRECTIVE: 'an invalid directive',
  BAD_DQ_ESCAPE: 'an invalid escape sequence in a double-quoted string',
  BAD_INDENT: 'bad indentation, or an unclosed bracket or quote',
  BAD_PROP_ORDER: 'an anchor or a tag in the wrong place',
  BAD_SCALAR_START: 'a plain value that starts with a reserved character; quote it',
  BLOCK_AS_IMPLICIT_KEY:
    'a mapping nested where a single value belongs (a value with ": " in it needs quotes)',
  BLOCK_IN_FLOW: 'a block collection inside brackets or braces',
  DUPLICATE_KEY: 'a duplicate key',
  IMPOSSIBLE: 'a document the parser cannot read',
  KEY_OVER_1024_CHARS: 'a key longer than 1024 characters',
  MISSING_CHAR: 'a missing character (a quote, a bracket, a comma or a colon)',
  MULTILINE_IMPLICIT_KEY: 'a key that spans more than one line',
  MULTIPLE_ANCHORS: 'a node with more than one anchor',
  MULTIPLE_DOCS: 'more than one document in the file',
  MULTIPLE_TAGS: 'a node with more than one tag',
  NON_STRING_KEY: 'a key that is not a string',
  RESOURCE_EXHAUSTION: 'too many alias expansions',
  TAB_AS_INDENT: 'a tab used for indentation',
  TAG_RESOLVE_FAILED: 'an unknown tag',
  UNEXPECTED_TOKEN: 'an unexpected character',
};

function yamlError(err: unknown): TextSyntaxError {
  if (err instanceof YAMLError) {
    const at = err.linePos?.[0];
    return new TextSyntaxError(
      'YAML',
      (YAML_KINDS as Partial<Record<string, string>>)[err.code] ?? 'invalid YAML',
      at?.line,
      at?.col,
      err.code,
    );
  }
  // Resolving the document throws a plain error for an alias, whose message names it.
  const message = err instanceof Error ? err.message : '';
  return new TextSyntaxError(
    'YAML',
    message.startsWith('Unresolved alias')
      ? 'an alias to an anchor that is not defined'
      : message.startsWith('Excessive alias count')
        ? 'too many alias expansions'
        : 'invalid YAML',
  );
}

/**
 * Parses YAML, throwing a `TextSyntaxError` on a syntax error. `lenient` returns what
 * parsed instead (the library's `logLevel: 'silent'`), yet still throws one for an error
 * that leaves no document.
 */
export function parseYamlText(
  text: string,
  options: { uniqueKeys?: boolean; lenient?: boolean } = {},
): unknown {
  try {
    return parse(text, {
      logLevel: options.lenient === true ? 'silent' : 'error',
      ...(options.uniqueKeys === undefined ? {} : { uniqueKeys: options.uniqueKeys }),
    }) as unknown;
  } catch (err) {
    throw yamlError(err);
  }
}

/** V8's JSON messages that hold no part of the text, by their start. */
const JSON_KINDS = [
  'Unexpected end of JSON input',
  'Unexpected non-whitespace character after JSON',
  'Unexpected token', // V8 goes on to quote the text
  "Expected property name or '}'",
  "Expected ',' or '}' after property value",
  "Expected ',' or ']' after array element",
  "Expected ':' after property name",
  'Expected double-quoted property name',
  'Bad control character in string literal',
  'Bad escaped character',
  'Unterminated string',
  'No number after minus sign',
  'Exponent part is missing a number',
  'Unterminated fractional number',
];

/** The position V8's message gives, if any. */
function positionIn(message: string): number | undefined {
  const at = /at position (\d+)/.exec(message);
  return at === null ? undefined : Number(at[1]);
}

/** Whether `prefix` is the start of some JSON text: it parses, or fails only at its end. */
function viable(prefix: string): boolean {
  try {
    JSON.parse(prefix);
    return true;
  } catch (err) {
    const message = err instanceof Error ? err.message : '';
    if (message.startsWith('Unexpected end of JSON input')) {
      return true;
    }
    const at = positionIn(message);
    return at !== undefined && at >= prefix.length;
  }
}

/**
 * Where parsing stopped: the position V8 gives, or, for a message without one ("Unexpected
 * token"), the end of the longest prefix that is still the start of a JSON text.
 */
function failedAt(text: string, message: string): number {
  const at = positionIn(message);
  if (at !== undefined) {
    return at;
  }
  let lo = 0;
  let hi = text.length;
  if (viable(text)) {
    return hi;
  }
  // viable(text.slice(0, lo)) holds, viable(text.slice(0, hi)) does not.
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (viable(text.slice(0, mid))) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return lo;
}

function lineAndColumn(text: string, pos: number): { line: number; column: number } {
  const before = text.slice(0, pos);
  const lines = before.split('\n');
  return { line: lines.length, column: (lines.at(-1)?.length ?? 0) + 1 };
}

/** Parses JSON, throwing a `TextSyntaxError` on a syntax error. */
export function parseJsonText(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (err) {
    const message = err instanceof Error ? err.message : '';
    const known = JSON_KINDS.find((k) => message.startsWith(k));
    const kind =
      known === undefined ? 'invalid JSON' : known.charAt(0).toLowerCase() + known.slice(1);
    const { line, column } = lineAndColumn(text, failedAt(text, message));
    throw new TextSyntaxError('JSON', kind, line, column);
  }
}
