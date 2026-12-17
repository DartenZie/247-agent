import { describe, expect, it } from 'vitest';

import { splitText, utf8Bytes } from './split.js';

describe('splitText', () => {
  it('returns text within the limit unchanged, whitespace and all', () => {
    expect(splitText('  hi\n\n', 10)).toEqual(['  hi\n\n']);
    expect(splitText('x'.repeat(10), 10)).toEqual(['x'.repeat(10)]);
  });

  it('splits at the last paragraph boundary that fits', () => {
    const text = 'aaaa\n\nbbbb\n\ncccc';
    expect(splitText(text, 12)).toEqual(['aaaa\n\nbbbb', 'cccc']);
    expect(splitText(text, 9)).toEqual(['aaaa', 'bbbb', 'cccc']);
  });

  it('takes a boundary that starts right at the limit', () => {
    expect(splitText('aa bb\n\ncc', 5)).toEqual(['aa bb', 'cc']);
    expect(splitText('aa bb\ncc', 5)).toEqual(['aa bb', 'cc']);
    expect(splitText('aaa bbb', 3)).toEqual(['aaa', 'bbb']);
  });

  it('drops the blank lines at a cut, keeps the next paragraph indented', () => {
    expect(splitText('aaaa\n \n\n  bbbb', 8)).toEqual(['aaaa', '  bbbb']);
  });

  it('falls back to a line break when no paragraph boundary fits', () => {
    expect(splitText('aaa\nbbb\nccc', 8)).toEqual(['aaa\nbbb', 'ccc']);
  });

  it('prefers a paragraph boundary over a later line break', () => {
    expect(splitText('aa\n\nbb\ncc\ndd', 10)).toEqual(['aa', 'bb\ncc\ndd']);
  });

  it('falls back to a space, then cuts hard', () => {
    expect(splitText('one two three', 8)).toEqual(['one two', 'three']);
    expect(splitText('abcdefghij', 4)).toEqual(['abcd', 'efgh', 'ij']);
  });

  it('never cuts a surrogate pair in half', () => {
    const parts = splitText('aaa😀b', 4);
    expect(parts).toEqual(['aaa', '😀b']);
  });

  it('keeps every part within the limit and loses no non-space text', () => {
    const text = Array.from({ length: 40 }, (_, i) =>
      i % 7 === 0 ? `para ${String(i)}\n` : `line ${String(i)} ${'w'.repeat(i % 13)}`,
    ).join('\n');
    const parts = splitText(text, 50);
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) {
      expect(p.length).toBeLessThanOrEqual(50);
      expect(p.trim()).not.toBe('');
    }
    const squash = (s: string) => s.replace(/\s+/g, '');
    expect(squash(parts.join(''))).toBe(squash(text));
  });

  it('is deterministic, so a resumed send posts the same parts', () => {
    const text = 'p1 '.repeat(500) + '\n\n' + 'p2 '.repeat(500);
    expect(splitText(text, 700)).toEqual(splitText(text, 700));
  });

  it('measures in UTF-8 bytes when asked', () => {
    // "é" is two bytes: 6 of them are 12 bytes, over a 10-byte limit.
    expect(splitText('éééééé', 10, utf8Bytes)).toEqual(['ééééé', 'é']);
    expect(splitText('éé ééé', 10, utf8Bytes)).toEqual(['éé', 'ééé']);
  });
});
