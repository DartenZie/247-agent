/** Pure: plain text from the `parse_mode: HTML` subset, for a service that renders none of it. */

const ENTITIES: Readonly<Record<string, string>> = {
  lt: '<',
  gt: '>',
  quot: '"',
  '#39': "'",
  apos: "'",
  nbsp: ' ',
  amp: '&',
};

/** The text without tags, entities decoded once; `<br>` and `</p>` become line breaks. */
export function htmlToPlain(html: string): string {
  return html
    .replace(/<br\s*\/?>|<\/p>/gi, '\n')
    .replace(/<\/?[a-z][^>]*>/gi, '')
    .replace(/&(lt|gt|quot|#39|apos|nbsp|amp);/g, (whole, name: string) => ENTITIES[name] ?? whole);
}
