import { describe, expect, it } from 'vitest';

import { NonRetryableError, OutcomeUnknownError, processLost, type ProcessLost } from './types.js';

/** An error that says its process went away, retryable or not. */
class Lost extends Error implements ProcessLost {
  constructor(readonly processLost: string | undefined) {
    super('lost');
  }
}

class LostFinal extends OutcomeUnknownError implements ProcessLost {
  constructor(readonly processLost: string | undefined) {
    super('no answer');
  }
}

/** Says "never retry" the way `ConnectorOpError` does: a `retryable` field, not the class. */
class Final extends Error {
  readonly retryable = false;
}

describe('processLost', () => {
  it('returns the mark of a marked error', () => {
    expect(processLost(new Lost('shell child killed by SIGTERM'))).toBe(
      'shell child killed by SIGTERM',
    );
  });

  it('is undefined for an error without a mark, an unset mark or no error', () => {
    expect(processLost(new Error('boom'))).toBeUndefined();
    expect(processLost(new Lost(undefined))).toBeUndefined();
    expect(processLost('a string')).toBeUndefined();
    expect(processLost(undefined)).toBeUndefined();
  });

  it('finds the mark under plain wrappers (an agent post gate wraps its ShellError)', () => {
    const inner = new Lost('agent "a" exited');
    const wrapped = new Error('outer', { cause: new Error('middle', { cause: inner }) });
    expect(processLost(wrapped)).toBe('agent "a" exited');
  });

  it('stops at a wrapper that says never retry: that decision wins over the lost process', () => {
    const inner = new Lost('agent "a" exited');
    expect(processLost(new NonRetryableError('no budget for a retry', { cause: inner }))).toBe(
      undefined,
    );
    expect(processLost(new OutcomeUnknownError('unknown', { cause: inner }))).toBeUndefined();
    expect(processLost(new Final('final', { cause: inner }))).toBeUndefined();
    // Also when the non-retryable error is itself wrapped.
    const deep = new Error('outer', { cause: new NonRetryableError('final', { cause: inner }) });
    expect(processLost(deep)).toBeUndefined();
  });

  it('counts a non-retryable error that carries the mark itself', () => {
    expect(processLost(new LostFinal('connector "c" exited'))).toBe('connector "c" exited');
    expect(
      processLost(new Error('repeated', { cause: new LostFinal('connector "c" exited') })),
    ).toBe('connector "c" exited');
  });

  it('stops at a non-retryable error whose own mark is unset', () => {
    const inner = new Lost('connector "c" exited');
    expect(processLost(new LostFinal(undefined))).toBeUndefined();
    const timedOut = new LostFinal(undefined);
    Object.defineProperty(timedOut, 'cause', { value: inner });
    expect(processLost(timedOut)).toBeUndefined();
  });
});
