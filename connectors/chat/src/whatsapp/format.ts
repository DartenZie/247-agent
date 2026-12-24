/** Pure: how a text and a question's options look in a WhatsApp message. */
import { htmlToPlain } from '../shared/markup.js';
import { encodeCallback, numberedList } from '../shared/options.js';
import type { ParseMode } from '../shared/types.js';

/** Characters of a text message, and of a list message's body. */
export const TEXT_LIMIT = 4096;
/** Characters of the body above reply buttons. */
const BUTTON_BODY = 1024;
const MAX_BUTTONS = 3;
const BUTTON_TITLE = 20;
/** Rows of an interactive list, over all its sections. */
export const MAX_ROWS = 10;
const ROW_TITLE = 24;
/**
 * Characters a template's variable takes: the whole body may have 1024, and the words the
 * template puts around the variable count too.
 */
const TEMPLATE_TEXT = 900;

const MARKS: Readonly<Record<string, string>> = {
  b: '*',
  strong: '*',
  i: '_',
  em: '_',
  s: '~',
  strike: '~',
  del: '~',
  code: '`',
  pre: '```',
};

/**
 * `HTML` as WhatsApp's own marks, a link as `text (url)`, every other tag dropped. The
 * Markdown modes and plain text go out as typed: WhatsApp has no way to escape a mark.
 */
export function render(text: string, parseMode: ParseMode | undefined): string {
  if (parseMode !== 'HTML') {
    return text;
  }
  const marked = text
    .replace(/<a\s[^>]*?href="([^"<>]*)"[^>]*>([^<]*)<\/a>/gi, (_whole, url: string, label) =>
      label === url ? url : `${String(label)} (${url})`,
    )
    .replace(/<\/?([a-z]+)>/gi, (whole, tag: string) => MARKS[tag.toLowerCase()] ?? whole);
  return htmlToPlain(marked);
}

/** `text` in at most `max` UTF-16 units, ending in `…` when cut, no surrogate pair halved. */
export function cut(text: string, max: number): string {
  if (text.length <= max) {
    return text;
  }
  return `${text.slice(0, max - 1).replace(/[\ud800-\udbff]$/, '')}…`;
}

/** Whether the options can be titles as they are: short, on one line and all different. */
function fit(options: string[], max: number): boolean {
  return (
    options.every((o) => o.length <= max && !/[\r\n\t]/.test(o)) &&
    new Set(options).size === options.length
  );
}

/**
 * The `interactive` object of a question: up to three reply buttons, else a list. When an
 * option does not fit a title, the titles are numbered and cut, and the body lists the
 * options in full. Throws when the body is over the limit: a question is never split.
 */
export function interactive(
  text: string,
  options: string[],
  nonce: string,
): Record<string, unknown> {
  const shape = (body: string, titleOf: (o: string, i: number, max: number) => string) => {
    const reply = (max: number) =>
      options.map((o, i) => ({ id: encodeCallback(nonce, i), title: titleOf(o, i, max) }));
    return {
      buttons: () => ({
        type: 'button',
        body: { text: body },
        action: { buttons: reply(BUTTON_TITLE).map((r) => ({ type: 'reply', reply: r })) },
      }),
      list: () => ({
        type: 'list',
        body: { text: body },
        action: { button: 'Choose', sections: [{ title: 'Options', rows: reply(ROW_TITLE) }] },
      }),
    };
  };
  const few = options.length <= MAX_BUTTONS;
  const plain = shape(text, (o) => o);
  if (few && fit(options, BUTTON_TITLE) && text.length <= BUTTON_BODY) {
    return plain.buttons();
  }
  const short = fit(options, ROW_TITLE);
  const body = short ? text : `${text}\n\n${numberedList(options)}`;
  if (body.length > TEXT_LIMIT) {
    throw new Error(
      `ask: a WhatsApp question takes at most ${String(TEXT_LIMIT)} characters, options that need a list in the text included; this one has ${String(body.length)}`,
    );
  }
  if (short) {
    return plain.list();
  }
  const numbered = shape(body, (o, i, max) =>
    cut(`${String(i + 1)}. ${o.replace(/\s+/g, ' ')}`, max),
  );
  return few && body.length <= BUTTON_BODY ? numbered.buttons() : numbered.list();
}

/** `text` as a template's variable: one line, since a variable takes no line break. */
export function templateText(text: string, options: string[] = []): string {
  const line = (s: string) => s.replace(/\s+/g, ' ').trim();
  const how =
    options.length === 0
      ? ''
      : ` (reply to this message with: ${options.map((o) => line(o)).join(' / ')})`;
  return `${cut(line(text), Math.max(TEMPLATE_TEXT - how.length, 100))}${how}`;
}
