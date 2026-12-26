/** Hands one incoming event in until the core has it, for a service that never repeats one. */
import { setTimeout as sleep } from 'node:timers/promises';

import { coreUnreachable, errorText } from './state.js';

const ATTEMPTS = 3;
const WAIT_MIN_MS = 500;
const WAIT_MAX_MS = 30_000;

/**
 * Runs `fn` until it succeeds. While the core's socket is unreachable it waits however long
 * that takes; any other failure is given up after three attempts, with a log line.
 */
export async function untilTaken(
  what: string,
  fn: () => Promise<unknown>,
  log: (line: string) => void,
  wait: (ms: number) => Promise<void> = (ms) => sleep(ms),
): Promise<void> {
  let delay = WAIT_MIN_MS;
  for (let failed = 0; ;) {
    try {
      await fn();
      return;
    } catch (err) {
      if (!coreUnreachable(err) && ++failed >= ATTEMPTS) {
        log(`chat: giving up on ${what} after ${String(failed)} attempts: ${errorText(err)}`);
        return;
      }
      log(`chat: ${what} waits: ${errorText(err)}`);
      await wait(delay);
      delay = Math.min(delay * 2, WAIT_MAX_MS);
    }
  }
}
