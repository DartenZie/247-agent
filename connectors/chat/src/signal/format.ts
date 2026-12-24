/** Pure: the `parse_mode: HTML` subset as a plain text with Signal's style ranges. */
import { htmlToPlain } from '../shared/markup.js';

const STYLES: Readonly<Record<string, string>> = {
  b: 'BOLD',
  strong: 'BOLD',
  i: 'ITALIC',
  em: 'ITALIC',
  s: 'STRIKETHROUGH',
  strike: 'STRIKETHROUGH',
  del: 'STRIKETHROUGH',
  code: 'MONOSPACE',
  pre: 'MONOSPACE',
  'tg-spoiler': 'SPOILER',
};

export interface StyledText {
  text: string;
  /** `start:length:STYLE` in UTF-16 code units, as signal-cli's `textStyle` takes them. */
  styles: string[];
}

/** The text `htmlToPlain` gives, with a range for every closed tag Signal has a style for. */
export function htmlToStyled(html: string): StyledText {
  let text = '';
  const styles: string[] = [];
  const open: { style: string; start: number }[] = [];
  // Every second piece is a tag.
  for (const [i, piece] of html.split(/(<\/?[a-z][^>]*>)/i).entries()) {
    text += htmlToPlain(piece);
    const tag = i % 2 === 1 ? /^<(\/?)([a-z][a-z0-9-]*)/i.exec(piece) : null;
    const style = STYLES[tag?.[2]?.toLowerCase() ?? ''];
    if (tag === null || style === undefined) {
      continue;
    }
    if (tag[1] === '') {
      open.push({ style, start: text.length });
      continue;
    }
    const at = open.findLastIndex((o) => o.style === style);
    const [from] = at < 0 ? [] : open.splice(at, 1);
    if (from !== undefined && text.length > from.start) {
      styles.push(`${String(from.start)}:${String(text.length - from.start)}:${style}`);
    }
  }
  return { text, styles };
}
