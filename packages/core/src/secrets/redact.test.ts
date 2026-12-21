import { describe, expect, it } from 'vitest';

import { redactError } from './redact.js';

describe('redactError (#375)', () => {
  class QuotedError extends Error {
    readonly retryable = false;
  }
  const pairs = [['tok-canary-375', '[secret:tok]']] as const;

  it('replaces the values in the message and the stack, keeping the error as it was', () => {
    const err = new QuotedError('bad token tok-canary-375');
    const out = redactError(err, pairs);
    expect(out).toBe(err);
    expect(out).toBeInstanceOf(QuotedError);
    expect(out.retryable).toBe(false);
    expect(out.message).toBe('bad token [secret:tok]');
    expect(out.stack).not.toContain('tok-canary');
  });

  it("drops a JSON-RPC error's data, which nothing shows, with or without values to replace", () => {
    class RpcError extends Error {
      constructor(
        message: string,
        readonly code: number,
        readonly data?: unknown,
      ) {
        super(message);
      }
    }
    for (const list of [pairs, []]) {
      const err = new RpcError('bad token', -32000, { token: 'tok-canary-375' });
      const out = redactError(err, list);
      expect(out).toBe(err);
      expect(out.code).toBe(-32000);
      expect('data' in out).toBe(false);
      expect(JSON.stringify(out)).not.toContain('tok-canary');
    }
  });

  it('leaves what is not an error, and an error with nothing to replace, alone', () => {
    expect(redactError('tok-canary-375', pairs)).toBe('tok-canary-375');
    const err = new Error('tok-canary-375');
    expect(redactError(err, []).message).toBe('tok-canary-375');
  });
});
