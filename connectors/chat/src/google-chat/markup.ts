/**
 * Pure: the message texts the backend writes. Everything goes out as
 * `MARKUP_SYNTAX_MARKDOWN` (CommonMark with extensions), named on every message because
 * the default differs between Chat apps, and because it is the only syntax of Chat with an
 * escape character.
 */
import { htmlToPlain } from '../shared/markup.js';

const LINK = /https?:\/\/[^\s<>"|\\]+/g;
const ZERO_WIDTH_SPACE = '\u200b';
const NBSP = '\u00a0';

/** What Chat may read as a mention or another tag of its own, once the `<` is escaped. */
const CHAT_TAG = /<(?=\/?(?:users\/|customEmojis\/|chat-))/gi;

function escapeInline(text: string): string {
  return text
    .replace(CHAT_TAG, `<${ZERO_WIDTH_SPACE}`)
    .replace(/[\\`*_~[\]<>|&]/g, (c) => `\\${c}`);
}

/**
 * Plain text that Chat shows as typed: no formatting, no mention, no link hidden behind
 * other words. A URL goes in `<…>`, where nothing needs an escape and the link stays whole.
 * `midLine`: the text goes on in a line that has begun, so its first line starts nothing.
 */
export function escapeMarkdown(text: string, midLine = false): string {
  let out = '';
  let at = 0;
  for (const match of text.matchAll(LINK)) {
    const url = match[0].replace(/[.,;:!?'*_~)\]]+$/, '');
    out += `${escapeInline(text.slice(at, match.index))}<${url}>`;
    at = match.index + url.length;
  }
  out += escapeInline(text.slice(at));
  const lines = midLine ? out.search(/\n|$/) : 0;
  return out.slice(0, lines) + escapeLines(out.slice(lines));
}

function escapeLines(text: string): string {
  return (
    text
      // An indented line would become a code block or lose its indentation.
      .replace(/^[ \t]+/gm, (ws) => ws.replaceAll('\t', '    ').replaceAll(' ', NBSP))
      // What starts a heading, a list, a rule or a table.
      .replace(/^(?=[-+](?:\s|$)|[-=:][-=:|]|=\s*$|#)/gm, '\\')
      .replace(/^(\d{1,9})(?=[.)](?:\s|$))/gm, '$1\\')
      // Two spaces make a line break of what CommonMark would join into one line.
      .replace(/(^|[^\n])\n/g, '$1  \n')
  );
}

const WRAP: Readonly<Record<string, readonly [string, string]>> = {
  b: ['**', '**'],
  strong: ['**', '**'],
  i: ['*', '*'],
  em: ['*', '*'],
  s: ['~~', '~~'],
  strike: ['~~', '~~'],
  del: ['~~', '~~'],
  u: ['<u>', '</u>'],
  ins: ['<u>', '</u>'],
};

interface Element {
  tag: string;
  href: string | undefined;
  /** The text without markup, for code and link texts. */
  raw: string;
  markdown: string;
}

/**
 * The `parse_mode: HTML` subset as Markdown: bold, italic, underline, strikethrough, code,
 * preformatted text and links. Other tags are dropped, their text stays; text is escaped.
 */
export function htmlToMarkdown(html: string): string {
  const root: Element = { tag: '', href: undefined, raw: '', markdown: '' };
  const open: Element[] = [root];
  const top = (): Element => open[open.length - 1] ?? root;
  let midLine = false;
  const add = (raw: string, markdown: string): void => {
    top().raw += raw;
    top().markdown += markdown;
  };
  for (const [token, slash, name, attrs] of html.matchAll(
    /<(\/?)([a-z][\w-]*)([^>]*)>|[^<]+|</gi,
  )) {
    if (name === undefined) {
      const text = htmlToPlain(token);
      add(text, escapeMarkdown(text, midLine));
      midLine = !text.endsWith('\n');
      continue;
    }
    const tag = name.toLowerCase();
    if (tag === 'br') {
      add('\n', '  \n');
      midLine = false;
    } else if (slash === '') {
      const href = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs ?? '');
      const target = href?.[1] ?? href?.[2];
      open.push({
        tag,
        href: target === undefined ? undefined : htmlToPlain(target),
        raw: '',
        markdown: '',
      });
    } else if (open.some((e) => e.tag === tag)) {
      // An element left open inside this one ends with it, unformatted.
      for (let e = open.pop(); e !== undefined; e = open.pop()) {
        add(e.raw, e.tag === tag ? render(e) : e.markdown);
        if (e.tag === tag) {
          break;
        }
      }
      if (tag === 'p') {
        add('\n', '\n\n');
        midLine = false;
      }
    }
  }
  for (let e = open.pop(); e !== undefined && e !== root; e = open.pop()) {
    add(e.raw, e.markdown);
  }
  return root.markdown.trim();
}

function render(e: Element): string {
  if (e.tag === 'pre') {
    return e.raw.includes('```')
      ? e.markdown
      : `\n\`\`\`\n${e.raw.replace(/^\n|\n$/g, '')}\n\`\`\`\n`;
  }
  if (e.tag === 'code') {
    return /[`\n]/.test(e.raw) || e.raw.trim() === '' ? e.markdown : `\`${e.raw}\``;
  }
  if (e.tag === 'a') {
    if (e.href === undefined || !/^(?:https?:\/\/|mailto:)[^\s<>]+$/i.test(e.href)) {
      return e.markdown;
    }
    const url = e.href.replaceAll('(', '%28').replaceAll(')', '%29').replaceAll('\\', '%5C');
    return e.raw.trim() === '' ? '' : `[${escapeInline(e.raw)}](${url})`;
  }
  const wrap = WRAP[e.tag];
  const text = /^(\s*)([\s\S]*?)(\s*)$/.exec(e.markdown);
  const inner = text?.[2] ?? '';
  // Emphasis needs a word at both ends and cannot cross a blank line.
  if (wrap === undefined || inner === '' || /\n\s*\n/.test(inner)) {
    return e.markdown;
  }
  return `${text?.[1] ?? ''}${wrap[0]}${inner}${wrap[1]}${text?.[3] ?? ''}`;
}

/** For a card's text, which is HTML. */
export function escapeHtml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}
