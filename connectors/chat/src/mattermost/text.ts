/**
 * Pure: text for a Mattermost post. Every post is rendered as Markdown, so plain text is
 * escaped, and `@all`, `@channel` and `@here` are broken up so they notify nobody.
 */
import { htmlToPlain } from '../shared/markup.js';
import type { Measure } from '../shared/split.js';
import type { ParseMode } from '../shared/types.js';

/** Emoji names of the reactions for options 1..10, in order. */
export const KEYCAPS: readonly string[] = [
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
  'keycap_ten',
];

/** Zero-width space: ends a word for Mattermost's mention parser, invisible to a reader. */
const ZWSP = '\u200b';
const NBSP = '\u00a0';

const URL_TEXT = /https?:\/\/[^\s<>"'`()[\]{}*|]+/gi;
const MASS_MENTION = /@(?=(?:all|channel|here)(?![\p{L}\p{N}]))/giu;

/** The text as Markdown that renders as the text itself. URLs stay links. */
export function escapeText(text: string): string {
  let out = '';
  let last = 0;
  for (const url of text.matchAll(URL_TEXT)) {
    out += escapeChunk(text.slice(last, url.index)) + url[0].replace(MASS_MENTION, '%40');
    last = url.index + url[0].length;
  }
  return out + escapeChunk(text.slice(last));
}

function escapeChunk(text: string): string {
  return (
    text
      // Not before a letter: Mattermost shows both backslashes of `\\n`, and one alone as it is.
      .replace(/\\(?!\w)/g, '\\\\')
      .replace(/[`*~[\]|>#]/g, '\\$&')
      // Inside a word it is no markup, and an escape would break an @user_name.
      .replace(/(?<![A-Za-z0-9])_|_(?![A-Za-z0-9])/g, '\\_')
      // `---` or `===` below a line makes it a heading.
      .replace(/^( *)(?=(?:-{2,}|={2,}) *$)/gm, `$1${ZWSP}`)
      // Four columns of indentation make a code block, which would show the escapes.
      .replace(/^[ \t]+/gm, (s) =>
        s.includes('\t') || s.length >= 4
          ? s.replace(/\t/g, NBSP.repeat(4)).replace(/ /g, NBSP)
          : s,
      )
      .replace(MASS_MENTION, `@${ZWSP}`)
  );
}

interface Frame {
  tag: string;
  href: string | undefined;
  text: string;
}

const MARKS: Readonly<Record<string, string>> = {
  b: '**',
  strong: '**',
  i: '*',
  em: '*',
  s: '~~',
  strike: '~~',
  del: '~~',
  code: '`',
};

/**
 * The `parse_mode: HTML` subset as Markdown: bold, italic, strikethrough, code, `pre` and
 * links. Any other tag is dropped and its text kept.
 */
export function htmlToMarkdown(html: string): string {
  let top: Frame = { tag: '', href: undefined, text: '' };
  /** The open elements around `top`, outermost first. */
  const parents: Frame[] = [];
  const inCode = (): boolean => [...parents, top].some((f) => f.tag === 'code' || f.tag === 'pre');
  const add = (chunk: string): void => {
    // Only entities are left to decode; a backtick would end the code.
    const plain = htmlToPlain(chunk);
    top.text += inCode() ? plain.replace(/`/g, "'") : escapeText(plain);
  };
  /** Ends `top`; false when nothing is open. */
  const close = (): boolean => {
    const parent = parents.pop();
    if (parent === undefined) {
      return false;
    }
    parent.text += wrap(top);
    top = parent;
    return true;
  };
  let last = 0;
  for (const m of html.matchAll(/<(\/?)([a-z][a-z0-9-]*)([^>]*)>/gi)) {
    add(html.slice(last, m.index));
    last = m.index + m[0].length;
    const tag = (m[2] ?? '').toLowerCase();
    const closing = m[1] === '/';
    if (tag === 'br' || (tag === 'p' && closing)) {
      top.text += '\n';
    } else if (closing) {
      if ([...parents, top].some((f) => f.tag === tag)) {
        let ended: string;
        do {
          ended = top.tag;
        } while (close() && ended !== tag);
      }
    } else if (tag === 'pre' || (!inCode() && (tag === 'a' || MARKS[tag] !== undefined))) {
      parents.push(top);
      top = { tag, href: tag === 'a' ? hrefOf(m[3] ?? '') : undefined, text: '' };
    }
  }
  add(html.slice(last));
  let open = true;
  while (open) {
    open = close();
  }
  return top.text;
}

/** One element's Markdown; the marks hug the text, else Mattermost shows them. */
function wrap({ tag, href, text }: Frame): string {
  const inner = text.trim();
  if (inner === '') {
    return text;
  }
  if (tag === 'pre') {
    return `\n\`\`\`\n${text.replace(/^\n+|\n+$/g, '')}\n\`\`\`\n`;
  }
  const mark = MARKS[tag] ?? '';
  const body =
    tag === 'a' ? (href === undefined ? inner : `[${inner}](${href})`) : mark + inner + mark;
  const start = text.indexOf(inner);
  return text.slice(0, start) + body + text.slice(start + inner.length);
}

function hrefOf(attributes: string): string | undefined {
  const m = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attributes);
  const href = htmlToPlain(m?.[1] ?? m?.[2] ?? '').trim();
  return /^(?:https?:\/\/|mailto:)/i.test(href)
    ? href.replace(/[\s()<>\\]/g, (c) => `%${c.charCodeAt(0).toString(16).padStart(2, '0')}`)
    : undefined;
}

/** What to post for a text: Markdown as typed, HTML converted, anything else escaped. */
export function toMarkdown(text: string, mode: ParseMode | undefined): string {
  return mode === undefined ? escapeText(text) : mode === 'HTML' ? htmlToMarkdown(text) : text;
}

/** Characters (code points, as the server counts them) a plain text takes in a post. */
export const postLength: Measure = (text) => Array.from(escapeText(text)).length;

/** A question with its options, each under the keycap that answers it. */
export function questionText(text: string, options: readonly string[]): string {
  const list = options.map((o, i) => `:${KEYCAPS[i] ?? ''}: ${escapeText(o)}`);
  return `${text}\n\n${list.join('\n')}\n\nReact with an option, or reply in the thread with its text or number.`;
}
