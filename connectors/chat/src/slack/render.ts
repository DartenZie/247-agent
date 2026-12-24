/**
 * Pure: text to Slack and back. Outgoing text is built so that nothing in it can become a
 * mention or a link by accident: `text` fields are escaped, and formatted text is a
 * rich_text block, whose elements are literal.
 */
import { htmlToPlain } from '../shared/markup.js';
import { encodeCallback } from '../shared/options.js';
import type { Measure } from '../shared/split.js';
import type { ParseMode } from '../shared/types.js';

/** A `text` over this is split by Slack itself, so its parts would have no ids here. */
export const SLACK_TEXT_LIMIT = 4000;
/** The longest text of a section block, which carries a question in a Markdown mode. */
export const SECTION_LIMIT = 3000;
/** The longest label a button takes, and how much of it Slack is sure to show. */
const BUTTON_CHARS = 75;
const BUTTON_SHOWN = 30;
const CHOICE_CHARS = 300;

export type Block = { type: string } & Record<string, unknown>;

/** Slack's three control characters; escaped, no `<!channel>` or `<@U…>` survives. */
export function escapeText(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

/** Characters as they go out: an `&` counts as five. */
export const slackLength: Measure = (text) => escapeText(text).length;

/** The body of a message without options. */
export function messageBody(
  text: string,
  mode: ParseMode | undefined,
): { text: string; mrkdwn?: false; blocks?: Block[] } {
  if (mode === 'HTML') {
    return { text: checked(htmlToPlain(text)), blocks: [htmlBlock(text)] };
  }
  return mode === undefined ? { text: checked(text), mrkdwn: false } : { text: checked(text) };
}

/** The body of a question: its text, and its options as buttons. */
export function questionBody(q: {
  text: string;
  parse_mode: ParseMode | undefined;
  options: string[];
  nonce: string;
}): { text: string; blocks: Block[] } {
  const text = checked(q.parse_mode === 'HTML' ? htmlToPlain(q.text) : q.text);
  let body: Block;
  if (q.parse_mode === 'HTML') {
    body = htmlBlock(q.text);
  } else if (q.parse_mode === undefined) {
    body = richText([{ type: 'rich_text_section', elements: linked(q.text, {}) }]);
  } else {
    // Without `verbatim` Slack turns a bare `@here` or `#name` into the real thing; with it,
    // web addresses need marking as links.
    const marked = linked(q.text, {})
      .map((e) =>
        typeof e.url === 'string' ? `<${escapeText(e.url)}>` : escapeText(String(e.text)),
      )
      .join('');
    if (marked.length > SECTION_LIMIT) {
      throw new Error(
        `a question with parse_mode ${q.parse_mode} takes at most ${String(SECTION_LIMIT)} characters on Slack`,
      );
    }
    body = {
      type: 'section',
      expand: true,
      text: { type: 'mrkdwn', verbatim: true, text: marked },
    };
  }
  const long = q.options.some((o) => o.length > BUTTON_SHOWN);
  return {
    text,
    blocks: [
      body,
      // Slack cuts a long label on the button, so the message says what each one means.
      ...(long
        ? [
            richText([
              {
                type: 'rich_text_list',
                style: 'ordered',
                elements: q.options.map((o) => ({
                  type: 'rich_text_section',
                  elements: [{ type: 'text', text: o }],
                })),
              },
            ]),
          ]
        : []),
      {
        type: 'actions',
        elements: q.options.map((o, i) => ({
          type: 'button',
          action_id: `oa:${String(i)}`,
          value: encodeCallback(q.nonce, i),
          text: { type: 'plain_text', emoji: false, text: long ? label(o, i) : o },
        })),
      },
    ],
  };
}

/** A posted question's blocks without its buttons, saying what was chosen. */
export function closedBlocks(blocks: readonly Block[], choice: string | null): Block[] {
  const kept = blocks
    .filter((b) => b.type !== 'actions')
    .map((b) => Object.fromEntries(Object.entries(b).filter(([k]) => k !== 'block_id')) as Block);
  if (choice === null) {
    return kept;
  }
  const text = `Recorded: ${cut(choice, CHOICE_CHARS)}`;
  return [...kept, { type: 'context', elements: [{ type: 'plain_text', emoji: false, text }] }];
}

/**
 * What a person wrote, from an event's `text`: links and mentions as they read on screen,
 * entities decoded. `names` gives the name of a mentioned member, where known.
 */
export function readText(text: string, names: (id: string) => string | undefined): string {
  return text
    .replace(/<([^<>]*)>/g, (_, inner: string) => {
      const bar = inner.indexOf('|');
      const target = bar < 0 ? inner : inner.slice(0, bar);
      const shown = bar < 0 ? '' : inner.slice(bar + 1);
      if (target.startsWith('@')) {
        const id = target.slice(1);
        return `@${names(id) ?? (shown === '' ? id : shown)}`;
      }
      if (target.startsWith('#')) {
        return `#${shown === '' ? target.slice(1) : shown}`;
      }
      if (target.startsWith('!')) {
        return shown === '' ? `@${target.slice(1)}` : shown;
      }
      const url = target.replace(/^mailto:/, '');
      // Slack links a bare `example.com` itself and keeps what was typed as the label.
      return shown === '' || url.endsWith(shown) ? shown || url : `${shown} (${url})`;
    })
    .replace(/&(lt|gt|amp);/g, (_, e: string) => (e === 'lt' ? '<' : e === 'gt' ? '>' : '&'));
}

function checked(text: string): string {
  const escaped = escapeText(text);
  if (escaped.length > SLACK_TEXT_LIMIT) {
    throw new Error(
      `the text is ${String(escaped.length)} characters, over Slack's limit of ${String(SLACK_TEXT_LIMIT)}`,
    );
  }
  return escaped;
}

function cut(text: string, max: number): string {
  if (text.length <= max) {
    return text;
  }
  return `${text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '')}…`;
}

function label(option: string, index: number): string {
  return cut(`${String(index + 1)}. ${option}`, BUTTON_CHARS);
}

type Style = Partial<Record<'bold' | 'italic' | 'strike' | 'underline' | 'code', true>>;
type Element = { type: string } & Record<string, unknown>;

const STYLES: Readonly<Record<string, keyof Style>> = {
  b: 'bold',
  strong: 'bold',
  i: 'italic',
  em: 'italic',
  s: 'strike',
  strike: 'strike',
  del: 'strike',
  u: 'underline',
  ins: 'underline',
  code: 'code',
};

const CONTAINERS: Readonly<Record<string, string>> = {
  pre: 'rich_text_preformatted',
  blockquote: 'rich_text_quote',
};

function richText(elements: Element[]): Block {
  return { type: 'rich_text', elements };
}

function styled(element: Element, style: Style): Element {
  return Object.keys(style).length === 0 ? element : { ...element, style };
}

/** Text elements, with bare web addresses as links: rich text links nothing by itself. */
function linked(text: string, style: Style): Element[] {
  const out: Element[] = [];
  let at = 0;
  for (const m of text.matchAll(/https?:\/\/[^\s<>"]*[^\s<>"'.,;:!?)\]}*]/g)) {
    if (m.index > at) {
      out.push(styled({ type: 'text', text: text.slice(at, m.index) }, style));
    }
    out.push(styled({ type: 'link', url: m[0] }, style));
    at = m.index + m[0].length;
  }
  if (at < text.length) {
    out.push(styled({ type: 'text', text: text.slice(at) }, style));
  }
  return out;
}

/** The `parse_mode: HTML` subset as a rich_text block; an unknown tag is dropped. */
function htmlBlock(html: string): Block {
  const blocks: Element[] = [];
  let kind = 'rich_text_section';
  let elements: Element[] = [];
  const open: { tag: string; href?: string | undefined }[] = [];

  const flush = (next: string): void => {
    if (elements.length > 0) {
      blocks.push({ type: kind, elements });
    }
    kind = next;
    elements = [];
  };
  const add = (raw: string): void => {
    // A line break beside a code block or a quote would show as an empty line.
    const text = elements.length === 0 && blocks.length > 0 ? raw.replace(/^\n/, '') : raw;
    if (text === '') {
      return;
    }
    if (kind === CONTAINERS.pre) {
      elements.push({ type: 'text', text });
      return;
    }
    const style: Style = {};
    for (const { tag } of open) {
      const name = STYLES[tag];
      if (name !== undefined) {
        style[name] = true;
      }
    }
    const url = open.findLast((o) => o.href !== undefined)?.href;
    if (url !== undefined) {
      elements.push(styled({ type: 'link', url, text }, style));
    } else if (style.code === true) {
      elements.push(styled({ type: 'text', text }, style));
    } else {
      elements.push(...linked(text, style));
    }
  };

  for (const m of html.matchAll(/<(\/?)([a-z][a-z0-9-]*)([^>]*)>|[^<]+|</gi)) {
    const tag = m[2]?.toLowerCase();
    if (tag === undefined) {
      add(htmlToPlain(m[0]));
    } else if (tag === 'br' || (tag === 'p' && m[1] === '/')) {
      add('\n');
    } else if (m[1] === '/') {
      const i = open.findLastIndex((o) => o.tag === tag);
      if (i >= 0) {
        open.splice(i, 1);
        if (CONTAINERS[tag] !== undefined) {
          flush('rich_text_section');
        }
      }
    } else {
      open.push({ tag, ...(tag === 'a' ? { href: hrefOf(m[3] ?? '') } : {}) });
      const container = CONTAINERS[tag];
      if (container !== undefined) {
        flush(container);
      }
    }
  }
  flush('');
  if (blocks.length === 0) {
    throw new Error('the text is empty');
  }
  return richText(blocks);
}

/** An `<a>`'s target when it is a web or mail address. */
function hrefOf(attributes: string): string | undefined {
  const m = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attributes);
  const url = htmlToPlain(m?.[1] ?? m?.[2] ?? '');
  return /^(https?:\/\/|mailto:)\S+$/i.test(url) ? url : undefined;
}
