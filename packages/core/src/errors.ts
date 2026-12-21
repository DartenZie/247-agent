/** Inner errors an `AggregateError` without a message is told by, and its longest text. */
const MAX_INNER = 4;
const MAX_INNER_TEXT = 300;

/**
 * The message of a thrown value: `err.message` for an `Error`, `String(err)` for anything
 * else. An `AggregateError` with an empty message, as `net.connect` throws when every
 * address of a name fails, is told by its distinct inner messages
 * (`connect ECONNREFUSED 127.0.0.1:443; connect ECONNREFUSED ::1:443`), bounded.
 */
export function errorMessage(err: unknown): string {
  if (err instanceof AggregateError && err.message === '') {
    const inner = [...new Set((err.errors as unknown[]).map(errorMessage))];
    if (inner.length > 0) {
      const more = inner.length > MAX_INNER ? `; and ${String(inner.length - MAX_INNER)} more` : '';
      const text = inner.slice(0, MAX_INNER).join('; ') + more;
      return text.length > MAX_INNER_TEXT ? `${text.slice(0, MAX_INNER_TEXT - 1)}…` : text;
    }
  }
  return err instanceof Error ? err.message : String(err);
}
