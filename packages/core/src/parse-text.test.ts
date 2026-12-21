import { afterEach, describe, expect, it, vi } from 'vitest';

import { parseJsonText, parseYamlText, TextSyntaxError } from './parse-text.js';

const CANARY = 'canary-value-123';

/** Everything an error carries that a caller could print or log. */
function surface(err: unknown): string {
  if (!(err instanceof Error)) {
    return String(err);
  }
  const cause = err.cause === undefined ? '' : surface(err.cause);
  return [err.message, err.stack ?? '', JSON.stringify(err), cause].join('\n');
}

function thrown(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error('did not throw');
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('parseYamlText (#341)', () => {
  it('parses YAML as the yaml library does', () => {
    expect(parseYamlText('a: 1\nb: [x, y]\n')).toEqual({ a: 1, b: ['x', 'y'] });
    expect(parseYamlText('')).toBeNull();
  });

  it("names the line, the column and the kind of the issue's error, never the text", () => {
    const err = thrown(() => parseYamlText(`api_key: ${CANARY}: [oops\n`));
    expect(err).toBeInstanceOf(TextSyntaxError);
    expect((err as Error).message).toMatch(/^YAML syntax error at line 1, column 10: \S/);
    expect(err).toMatchObject({ line: 1, column: 10, code: 'BLOCK_AS_IMPLICIT_KEY' });
    expect((err as Error).cause).toBeUndefined();
    expect(surface(err)).not.toContain(CANARY);
  });

  it.each([
    ['a duplicate key on line 2', `a: ${CANARY}\na: 2\n`, 2, 1],
    ['a bad escape that the library message quotes', `a: "x\\q ${CANARY}"\n`, 1, 6],
    ['a block scalar header that the library message quotes', `a: |${CANARY}\n  x\n`, 1, 5],
    ['a tab as indentation', `a:\n\t- ${CANARY}\n`, 2, 1],
    ['an unclosed flow sequence', `a: [${CANARY}, c\n`, 2, 1],
  ])('keeps %s out of the message', (_what, text, line, column) => {
    const err = thrown(() => parseYamlText(text));
    expect(err).toMatchObject({ line, column });
    expect((err as Error).message).toMatch(
      new RegExp(`^YAML syntax error at line ${String(line)}, column ${String(column)}: `),
    );
    expect(surface(err)).not.toContain(CANARY);
  });

  it('keeps an unresolved alias name out of the message', () => {
    const err = thrown(() => parseYamlText(`a: *${CANARY}\n`));
    expect(err).toBeInstanceOf(TextSyntaxError);
    expect((err as Error).message).toMatch(/^YAML syntax error: \S/);
    expect(surface(err)).not.toContain(CANARY);
  });

  it('prints no warning, whose text would quote the file', () => {
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
    const log = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(parseYamlText(`a: !${CANARY} b\n`)).toEqual({ a: 'b' });
    expect(warn).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it('passes uniqueKeys and, when lenient, returns what parsed instead of throwing', () => {
    expect(parseYamlText('a: 1\na: 2\n', { uniqueKeys: false })).toEqual({ a: 2 });
    expect(() => parseYamlText(`a: "x\\q ${CANARY}"\n`, { lenient: true })).not.toThrow();
    const alias = thrown(() => parseYamlText(`a: *${CANARY}\n`, { lenient: true }));
    expect(surface(alias)).not.toContain(CANARY);
  });
});

describe('parseJsonText (#341)', () => {
  it('parses JSON', () => {
    expect(parseJsonText('{"a": [1, true, null]}')).toEqual({ a: [1, true, null] });
  });

  it.each([
    ['an unexpected token, which V8 quotes', `{"api_key": ${CANARY}}`, 1, 13],
    ['an unexpected token on a later line', `{\n  "a": 1,\n  "b": ${CANARY}\n}`, 3, 8],
    ['a YAML file read as JSON', `api_key: ${CANARY}\n`, 1, 1],
    ['a trailing comma', `["${CANARY}",]`, 1, 21],
    ['a missing comma', `{"a": "${CANARY}"\n "b": 1}`, 2, 2],
    ['text after the value', `{"a": 1} ${CANARY}`, 1, 10],
  ])('names the line and column of %s, never the text', (_what, text, line, column) => {
    const err = thrown(() => parseJsonText(text));
    expect(err).toBeInstanceOf(TextSyntaxError);
    expect(err).toMatchObject({ line, column });
    expect((err as Error).message).toMatch(
      new RegExp(`^JSON syntax error at line ${String(line)}, column ${String(column)}: [a-z]`),
    );
    expect((err as Error).cause).toBeUndefined();
    expect(surface(err)).not.toContain(CANARY);
  });

  it('reports a text that ends too early', () => {
    const err = thrown(() => parseJsonText(`{"a": "${CANARY}"`));
    expect((err as Error).message).toMatch(/^JSON syntax error at line 1, column \d+: /);
    expect(surface(err)).not.toContain(CANARY);
    expect((thrown(() => parseJsonText('')) as Error).message).toMatch(/^JSON syntax error/);
  });
});
