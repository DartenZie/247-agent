/**
 * Pure: splits a plain text over a backend's length limit into parts that each fit, at
 * the last paragraph boundary (a blank line) that fits, else the last line break, else
 * the last space, else hard, never inside a surrogate pair. Deterministic, so a resumed
 * `send` posts the same parts. Only plain text is split; markup could be cut open.
 */

/** How a backend measures a message against its limit. */
export type Measure = (text: string) => number;

/** UTF-16 code units, JavaScript's `length`: Telegram's 4096 "characters". */
export const utf16Length: Measure = (text) => text.length;

/** UTF-8 bytes. */
export const utf8Bytes: Measure = (text) => Buffer.byteLength(text, 'utf8');

/**
 * UTF-8 bytes of the text as a JSON string, quotes and escapes (`\n`, `\"`, `\u0001`)
 * included: what it adds to a Matrix event, whose size limit counts its JSON.
 */
export const jsonBytes: Measure = (text) => Buffer.byteLength(JSON.stringify(text), 'utf8');

/** A blank line, possibly holding spaces or tabs. */
const PARAGRAPH = /\n[ \t]*\n/g;

/**
 * `text` as one part when it fits; otherwise the parts, each within `limit`, with the
 * whitespace at every cut dropped (trailing whitespace of a part, the blank lines that
 * start the next) and no part empty.
 */
export function splitText(text: string, limit: number, measure: Measure = utf16Length): string[] {
  if (measure(text) <= limit) {
    return [text];
  }
  const parts: string[] = [];
  let rest = text;
  while (measure(rest) > limit) {
    const fit = fitLength(rest, limit, measure);
    const [cut, next] = cutAt(rest, fit);
    const part = rest.slice(0, cut).trimEnd();
    if (part !== '') {
      parts.push(part);
    }
    rest = rest.slice(next).replace(/^\s*\n/, '');
  }
  if (rest.trim() !== '') {
    parts.push(rest);
  }
  return parts;
}

/**
 * Where to end the part, at most `fit` code units into `rest`, and where the next one
 * starts. A boundary counts when it starts by `fit`: the part before it fits.
 */
function cutAt(rest: string, fit: number): [number, number] {
  let paragraph: [number, number] | undefined;
  for (const m of rest.matchAll(PARAGRAPH)) {
    if (m.index > fit) {
      break;
    }
    if (m.index > 0) {
      paragraph = [m.index, m.index + m[0].length];
    }
  }
  if (paragraph !== undefined) {
    return paragraph;
  }
  for (const sep of ['\n', ' ']) {
    const i = rest.lastIndexOf(sep, fit);
    if (i > 0) {
      return [i, i + 1];
    }
  }
  return [fit, fit];
}

/** The longest prefix of `text` (in code units, at least one character) within `limit`. */
function fitLength(text: string, limit: number, measure: Measure): number {
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (measure(text.slice(0, mid)) <= limit) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  let n = lo;
  if (n > 0 && n < text.length && isHighSurrogate(text.charCodeAt(n - 1))) {
    n -= 1;
  }
  if (n === 0) {
    // Not even one character fits: take it anyway, whole.
    n = isHighSurrogate(text.charCodeAt(0)) && text.length > 1 ? 2 : 1;
  }
  return n;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}
