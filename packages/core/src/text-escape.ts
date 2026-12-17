/**
 * Untrusted text shown to a person as it is: every character that displays as nothing,
 * as something else, or moves what follows (controls, line and paragraph separators, bidi
 * and other format marks, spaces other than U+0020, fillers, variation selectors, tag
 * characters, lone surrogates) is written as an escape. A leaf module: messages and
 * questions that quote what a model, a config or a person wrote use it.
 */

/** Whether a code point must be escaped to show what the text really holds. */
export function unsafeCodePoint(cp: number): boolean {
  return (
    cp < 0x20 ||
    (cp >= 0x7f && cp <= 0xa0) ||
    cp === 0xad ||
    cp === 0x034f ||
    cp === 0x061c ||
    cp === 0x115f ||
    cp === 0x1160 ||
    cp === 0x1680 ||
    cp === 0x17b4 ||
    cp === 0x17b5 ||
    (cp >= 0x180b && cp <= 0x180f) ||
    (cp >= 0x2000 && cp <= 0x200f) ||
    (cp >= 0x2028 && cp <= 0x202f) ||
    (cp >= 0x205f && cp <= 0x206f) ||
    cp === 0x3000 ||
    cp === 0x3164 ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    cp === 0xfeff ||
    cp === 0xffa0 ||
    (cp >= 0xfff9 && cp <= 0xfffb) ||
    (cp >= 0xd800 && cp <= 0xdfff) ||
    (cp >= 0xe0000 && cp <= 0xe0fff)
  );
}

/**
 * `text` on one line: every unsafe character as `\u{…}`, a newline as `\n`, a tab as `\t`;
 * with `quotes`, also `"` and `\` escaped, so the result can stand inside double quotes.
 */
export function escapeText(text: string, quotes = true): string {
  let out = '';
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (quotes && (ch === '"' || ch === '\\')) {
      out += `\\${ch}`;
    } else if (ch === '\n') {
      out += '\\n';
    } else if (ch === '\t') {
      out += '\\t';
    } else if (unsafeCodePoint(cp)) {
      out += `\\u{${cp.toString(16)}}`;
    } else {
      out += ch;
    }
  }
  return out;
}

/** `\uXXXX` for each UTF-16 unit of `ch`: JSON's own escape. */
function jsonEscape(ch: string): string {
  let out = '';
  for (let i = 0; i < ch.length; i += 1) {
    out += `\\u${ch.charCodeAt(i).toString(16).padStart(4, '0')}`;
  }
  return out;
}

/**
 * `JSON.stringify(value, null, indent)` with every unsafe character inside its strings
 * written as a JSON `\u` escape: still JSON, parsing back to `value`, and what a person
 * reads is what it holds. The layout's own newlines and spaces stay.
 */
export function escapeJson(value: unknown, indent?: number): string {
  // Undefined for a value JSON has no text for, such as undefined itself.
  const text = (JSON.stringify(value, null, indent) as string | undefined) ?? 'null';
  let out = '';
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    // JSON.stringify escaped the controls in strings already: a raw one is the layout's.
    out += cp >= 0x20 && unsafeCodePoint(cp) ? jsonEscape(ch) : ch;
  }
  return out;
}
