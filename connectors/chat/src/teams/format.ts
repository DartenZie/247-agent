/** Pure: message texts and Adaptive Cards as Teams takes them. */
import type { ClosedQuestion } from '../shared/engine.js';
import { htmlToPlain } from '../shared/markup.js';
import { encodeCallback } from '../shared/options.js';
import type { ParseMode } from '../shared/types.js';

/** What a card's body holds. */
export type CardBody = Record<string, string | boolean | Record<string, string>[]>[];

/** Every character Teams' Markdown or HTML could read, as a character reference. */
export function escapeText(text: string): string {
  return text
    .replace(/[&<>*_`~[\]\\!]/g, (c) => `&#${String(c.charCodeAt(0))};`)
    .replace(/\r?\n/g, '<br>');
}

/**
 * What a text may take up of a message, in bytes: UTF-16, as Teams counts, and escaped, as it
 * goes out when it quotes.
 */
export function messageBytes(text: string): number {
  return 2 * escapeText(text).length;
}

/** Tags Teams shows, under the name it has for them; `parse_mode: HTML` has two names for some. */
const TAGS: Readonly<Record<string, string>> = {
  b: 'b',
  strong: 'b',
  i: 'i',
  em: 'i',
  u: 'u',
  ins: 'u',
  s: 's',
  strike: 's',
  del: 's',
};

/**
 * `parse_mode: HTML` as Teams takes it: bold, italic, underline, strikethrough, links and line
 * breaks stay, other tags go, and nothing in the text around them turns into Markdown.
 */
export function htmlToTeams(html: string): string {
  let out = '';
  let at = 0;
  const text = (raw: string): string =>
    raw
      .replace(/[<>*_`~[\]\\!]/g, (c) => `&#${String(c.charCodeAt(0))};`)
      .replace(/\r?\n/g, '<br>');
  for (const m of html.matchAll(/<(\/?)([a-z][a-z0-9-]*)([^<>]*)>/gi)) {
    out += text(html.slice(at, m.index)) + tag(m[1] === '/', m[2] ?? '', m[3] ?? '');
    at = m.index + m[0].length;
  }
  return out + text(html.slice(at));
}

function tag(closing: boolean, rawName: string, attributes: string): string {
  const name = rawName.toLowerCase();
  if (name === 'br') {
    return '<br>';
  }
  if (name === 'a') {
    if (closing) {
      return '</a>';
    }
    const href = /\shref\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attributes);
    const url = href?.[1] ?? href?.[2] ?? '';
    return /^(https?:\/\/|mailto:)/i.test(url)
      ? `<a href="${url.replaceAll('"', '&quot;')}">`
      : '<a>';
  }
  const known = Object.hasOwn(TAGS, name) ? TAGS[name] : undefined;
  return known === undefined ? '' : `<${closing ? '/' : ''}${known}>`;
}

/**
 * A `message` activity. Plain text goes out as `plain`, except beside a quote, whose
 * placeholder only a formatted text can hold: there it is escaped.
 */
export function textActivity(
  text: string,
  parseMode: ParseMode | undefined,
  quote: string | undefined,
): Record<string, unknown> {
  let format: string | undefined;
  let body: string;
  if (parseMode === undefined) {
    format = quote === undefined ? 'plain' : undefined;
    body = quote === undefined ? text : escapeText(text);
  } else if (parseMode === 'HTML') {
    body = htmlToTeams(text);
  } else {
    format = 'extendedmarkdown';
    body = text;
  }
  return {
    type: 'message',
    text: quote === undefined ? body : `<quoted messageId="${quote}"/> ${body}`,
    ...(format === undefined ? {} : { textFormat: format }),
    ...(quote === undefined
      ? {}
      : { entities: [{ type: 'quotedReply', quotedReply: { messageId: quote } }] }),
  };
}

/** A question's text in a card. Text runs hold no markup, so plain text stays as written. */
export function cardBody(text: string, parseMode: ParseMode | undefined): CardBody {
  if (parseMode === 'Markdown' || parseMode === 'MarkdownV2') {
    return [{ type: 'TextBlock', text, wrap: true }];
  }
  const plain = parseMode === 'HTML' ? htmlToPlain(text) : text;
  const body: CardBody = [];
  let gap = false;
  for (const line of plain.split(/\r?\n/)) {
    if (line.trim() === '') {
      gap = true;
      continue;
    }
    body.push(run(line, gap ? 'medium' : 'none'));
    gap = false;
  }
  return body;
}

function run(text: string, spacing: string, weight?: string): CardBody[number] {
  return {
    type: 'RichTextBlock',
    spacing,
    inlines: [{ type: 'TextRun', text, ...(weight === undefined ? {} : { weight }) }],
  };
}

function cardActivity(
  body: CardBody,
  actions: Record<string, unknown>[],
  summary: string,
): Record<string, unknown> {
  return {
    type: 'message',
    // What the notification says instead of "sent a card".
    summary: summary.slice(0, 200),
    attachments: [
      {
        contentType: 'application/vnd.microsoft.card.adaptive',
        content: {
          $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
          type: 'AdaptiveCard',
          version: '1.4',
          body,
          ...(actions.length === 0 ? {} : { actions }),
        },
      },
    ],
  };
}

/** The question with a button per option; an old client gets `Action.Submit` ones. */
export function questionActivity(
  body: CardBody,
  options: readonly string[],
  nonce: string,
  summary: string,
): Record<string, unknown> {
  const actions = options.map((title, i) => {
    const data = { oa: encodeCallback(nonce, i) };
    return {
      type: 'Action.Execute',
      verb: 'answer',
      title,
      data,
      fallback: { type: 'Action.Submit', title, data },
    };
  });
  return cardActivity(body, actions, summary);
}

/** The same card without buttons, and what became of the question. */
export function closedActivity(body: CardBody, q: ClosedQuestion): Record<string, unknown> {
  const outcome = q.choice === null ? 'Closed' : `Answered: ${q.choice}`;
  return cardActivity([...body, run(outcome, 'medium', 'bolder')], [], outcome);
}
