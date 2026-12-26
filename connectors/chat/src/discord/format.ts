/** Pure: text as Discord's Markdown, so that what a user or a template wrote stays what it says. */
import { htmlToPlain } from '../shared/markup.js';

/** Left alone by the escape: a backslash would become part of the link. */
const URL = /(https?:\/\/[^\s<>[\]*~|`\\]+)/;

/**
 * Plain text that Discord shows as written: no emphasis, code, masked link, mention,
 * heading, quote or list comes out of it. (`@everyone` stays text through
 * `allowed_mentions`.)
 */
export function escapeMarkdown(text: string): string {
  return text
    .split(URL)
    .map((part, i) =>
      i % 2 === 1
        ? part
        : part.replace(/[\\*_~`|<[\]]/g, '\\$&').replace(/^([ \t]*)([#>-])/gm, '$1\\$2'),
    )
    .join('');
}

const MARKS: Readonly<Record<string, string>> = {
  b: '**',
  strong: '**',
  i: '*',
  em: '*',
  u: '__',
  ins: '__',
  s: '~~',
  strike: '~~',
  del: '~~',
  'tg-spoiler': '||',
};

interface Frame {
  tag: string;
  attrs: string;
  out: string;
}

const TOKEN = /<(\/?)([a-z][a-z0-9-]*)((?:\s[^>]*?)?)\s*\/?>|[^<]+|</gi;

/**
 * The `parse_mode: HTML` subset as Discord's Markdown: emphasis, code, links, spoilers and
 * quotes; any other tag is dropped and its text kept. Text between tags is escaped.
 */
export function htmlToDiscord(html: string): string {
  const root: Frame = { tag: '', attrs: '', out: '' };
  const stack: Frame[] = [];
  const top = (): Frame => stack[stack.length - 1] ?? root;
  const close = (): void => {
    const frame = stack.pop();
    if (frame !== undefined) {
      top().out += wrap(frame);
    }
  };
  for (const m of html.matchAll(TOKEN)) {
    const tag = m[2]?.toLowerCase();
    if (tag === undefined) {
      const text = htmlToPlain(m[0]);
      top().out += stack.some((f) => isCode(f.tag)) ? text : escapeMarkdown(text);
    } else if (tag === 'br') {
      top().out += '\n';
    } else if (m[1] === '') {
      stack.push({ tag, attrs: m[3] ?? '', out: '' });
    } else if (stack.some((f) => f.tag === tag)) {
      while (top().tag !== tag) {
        close();
      }
      close();
    }
  }
  while (stack.length > 0) {
    close();
  }
  return root.out;

  function wrap(frame: Frame): string {
    const { tag, out } = frame;
    if (stack.some((f) => isCode(f.tag)) || out.trim() === '') {
      return out;
    }
    if (tag === 'pre') {
      return `\`\`\`\n${out.replaceAll('```', '`\u200b`\u200b`').replace(/^\n|\n$/g, '')}\n\`\`\``;
    }
    if (tag === 'code') {
      return out.includes('`') ? `\`\` ${out.replaceAll('``', '`\u200b`')} \`\`` : `\`${out}\``;
    }
    if (tag === 'a') {
      const href = hrefOf(frame.attrs);
      return href === undefined || out === href ? out : `[${out}](${href})`;
    }
    if (tag === 'blockquote') {
      return `${out.trim().replace(/^/gm, '> ')}\n`;
    }
    if (tag === 'p') {
      return `${out}\n`;
    }
    const mark = MARKS[tag];
    if (mark === undefined) {
      return out;
    }
    // Discord takes no emphasis that starts or ends with a space.
    const [, before = '', body = '', after = ''] = /^(\s*)([\s\S]*?)(\s*)$/.exec(out) ?? [];
    return `${before}${mark}${body}${mark}${after}`;
  }
}

function isCode(tag: string): boolean {
  return tag === 'pre' || tag === 'code';
}

/** An http(s) `href` in a form that cannot end the masked link early. */
function hrefOf(attrs: string): string | undefined {
  const m = /\shref\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
  const url = htmlToPlain(m?.[1] ?? m?.[2] ?? '').trim();
  return /^https?:\/\/[^\s<>]+$/i.test(url)
    ? url.replaceAll('(', '%28').replaceAll(')', '%29')
    : undefined;
}
