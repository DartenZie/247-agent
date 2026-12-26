/** Pure: which option of a question a tap or a typed answer names. */

const CALLBACK_PREFIX = 'oa';

/** `oa:<nonce>:<index>`: what a button carries, well under every service's limit. */
export function encodeCallback(nonce: string, index: number): string {
  return `${CALLBACK_PREFIX}:${nonce}:${String(index)}`;
}

export function decodeCallback(data: string): { nonce: string; index: number } | undefined {
  const parts = data.split(':');
  const [prefix, nonce, rest] = parts;
  if (parts.length !== 3 || prefix !== CALLBACK_PREFIX || nonce === undefined || nonce === '') {
    return undefined;
  }
  const index = Number(rest);
  if (rest === '' || !Number.isInteger(index) || index < 0) {
    return undefined;
  }
  return { nonce, index };
}

/** The option a typed answer names (case- and whitespace-insensitive), if any. */
export function matchOption(text: string, options: string[]): string | undefined {
  const wanted = text.trim().toLowerCase();
  if (wanted === '') {
    return undefined;
  }
  return options.find((o) => o.trim().toLowerCase() === wanted);
}

/** As `matchOption`, or the option's number, for a service that lists the options numbered. */
export function matchNumbered(text: string, options: string[]): string | undefined {
  const byText = matchOption(text, options);
  if (byText !== undefined) {
    return byText;
  }
  const wanted = text.trim();
  return /^\d{1,2}$/.test(wanted) ? options[Number(wanted) - 1] : undefined;
}

/** `1. Approve` lines, for a service without buttons. */
export function numberedList(options: string[]): string {
  return options.map((o, i) => `${String(i + 1)}. ${o}`).join('\n');
}
