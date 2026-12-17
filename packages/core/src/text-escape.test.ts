import { describe, expect, it } from 'vitest';

import { escapeJson, escapeText, unsafeCodePoint } from './text-escape.js';

describe('escapeText', () => {
  it('keeps every untrusted value on one line, quotes escaped when asked', () => {
    expect(escapeText('a"b\\c\nd\u202ee\u0085f')).toBe('a\\"b\\\\c\\nd\\u{202e}e\\u{85}f');
    expect(escapeText('say "hi"\r\n', false)).toBe('say "hi"\\u{d}\\n');
    expect(escapeText('tab\there')).toBe('tab\\there');
  });

  it('escapes what displays as something else or as nothing', () => {
    const hidden = [
      '\u0000',
      '\u007f',
      '\u00a0', // no-break space looks like a space
      '\u00ad',
      '\u034f',
      '\u061c',
      '\u115f',
      '\u180e',
      '\u200b',
      '\u200d',
      '\u200e',
      '\u2028',
      '\u2029',
      '\u202a',
      '\u202f',
      '\u2060',
      '\u2066',
      '\u2069',
      '\u3000',
      '\u3164',
      '\ufe0f',
      '\ufeff',
      '\uffa0',
      '\u{e0041}', // a tag character: invisible ASCII
      '\u{e0100}',
    ];
    for (const ch of hidden) {
      const cp = ch.codePointAt(0) ?? 0;
      expect(unsafeCodePoint(cp), cp.toString(16)).toBe(true);
      expect(escapeText(`x${ch}y`, false)).toBe(`x\\u{${cp.toString(16)}}y`);
    }
    for (const ch of ['a', ' ', 'é', 'ř', '日', '😀', '-']) {
      expect(escapeText(ch, false)).toBe(ch);
    }
  });

  it('escapes a lone surrogate', () => {
    expect(escapeText('a\ud800b', false)).toBe('a\\u{d800}b');
  });
});

describe('escapeJson', () => {
  it('is JSON that parses back to the same value, with nothing hidden in it', () => {
    const value = {
      'k\u202ey': 'evil\u202etxt.exe',
      line: 'a\u2028b',
      tag: 'x\u{e0041}y',
      nbsp: 'a\u00a0b',
      plain: 'ř 😀',
      n: [1, null, true],
    };
    const text = escapeJson(value, 2);
    expect(JSON.parse(text)).toEqual(value);
    expect(
      Array.from(text).every((c) => c === '\n' || !unsafeCodePoint(c.codePointAt(0) ?? 0)),
    ).toBe(true);
    expect(text).toContain('evil\\u202etxt.exe');
    expect(text).toContain('x\\udb40\\udc41y');
    expect(text).toContain('ř 😀');
  });
});
