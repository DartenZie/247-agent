/** The open questions in the core's state, and what counts as the core being away. */
import type { JsonValue } from '@247-agent/connector-sdk';

import { evictionOrder } from './answers.js';
import type { CoreLike } from './types.js';

export const STATE_PENDING = 'pending';

/** Socket errors that mean the core is not listening, as while it starts, stops or restarts. */
const CORE_UNREACHABLE = new Set(['ENOENT', 'ECONNREFUSED', 'ECONNRESET', 'EPIPE']);

/**
 * Whether handling failed because the core's socket was unreachable. Such a failure is not
 * the update's fault, so it never counts toward giving the update up: it waits for the
 * core however long that takes.
 */
export function coreUnreachable(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && CORE_UNREACHABLE.has(code);
}

/** The open questions in state (`pending`). */
export async function loadPendingState<T>(core: CoreLike): Promise<Record<string, T>> {
  const stored = await core.getState(STATE_PENDING);
  return stored !== null && typeof stored === 'object' && !Array.isArray(stored)
    ? (stored as Record<string, T>)
    : {};
}

/**
 * Stores the questions, the open ones and those the `answer` op closed (`answers.ts`).
 * Over `limit`, the closed ones are dropped first, then the oldest (`evictionOrder`).
 */
export async function savePendingState<T extends { asked_at: string; answered?: unknown }>(
  core: CoreLike,
  pending: Record<string, T>,
  limit: number,
): Promise<void> {
  const keys = Object.keys(pending);
  if (keys.length > limit) {
    evictionOrder(pending)
      .slice(0, keys.length - limit)
      .forEach((k) => {
        // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
        delete pending[k];
      });
  }
  await core.putState(STATE_PENDING, pending as unknown as JsonValue);
}

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
