/** Secret values shorter than this are not redacted (they would match everywhere). */
export const REDACT_MIN = 4;

/** `[value, replacement]` pairs, longest value first, so a secret inside another goes second. */
export function redactions(secrets: Readonly<Record<string, string>>): [string, string][] {
  return Object.entries(secrets)
    .filter(([, value]) => value.length >= REDACT_MIN)
    .sort((a, b) => b[1].length - a[1].length)
    .map(([name, value]) => [value, `[secret:${name}]`]);
}

/** Replaces every secret value in `text` with `[secret:<name>]`. */
export function redact(text: string, pairs: readonly (readonly [string, string])[]): string {
  let out = text;
  for (const [value, replacement] of pairs) {
    out = out.split(value).join(replacement);
  }
  return out;
}

/**
 * `err` with every value of `pairs` replaced in its message, and in its stack, which repeats
 * the message: for an error whose text a connector or agent program wrote (#375). Changed in
 * place, so its class and what the retry policy reads from it stay as they were. Its own
 * `data` (a JSON-RPC error's, `McpError.data` or `RequestError.data`, whatever the program
 * sent) is deleted, list or not: nothing reads or shows it, and a value in it may be
 * neither a secret the list names nor whole.
 */
export function redactError<T>(err: T, pairs: readonly (readonly [string, string])[]): T {
  if (!(err instanceof Error)) {
    return err;
  }
  if (Object.hasOwn(err, 'data')) {
    delete (err as { data?: unknown }).data;
  }
  if (pairs.length > 0) {
    err.message = redact(err.message, pairs);
    if (typeof err.stack === 'string') {
      err.stack = redact(err.stack, pairs);
    }
  }
  return err;
}
