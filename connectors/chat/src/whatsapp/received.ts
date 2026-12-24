/**
 * The last message each person wrote, in the core's state: the typing indicator answers
 * it, and its time says whether the 24-hour customer service window is open.
 */
import type { CoreLike } from '../shared/types.js';

export const STATE_RECEIVED = 'received';
const WINDOW_MS = 24 * 60 * 60 * 1000;

interface Last {
  id: string;
  /** Unix milliseconds. */
  at: number;
  [key: string]: string | number;
}

export class Received {
  private loaded: Record<string, Last> | undefined;
  private writes: Promise<void> = Promise.resolve();

  constructor(
    private readonly core: CoreLike,
    private readonly now: () => number = Date.now,
  ) {}

  /** Remembers a message; an older one, which a repeated webhook brings, changes nothing. */
  note(chat: string, id: string, at: number): Promise<void> {
    const run = this.writes.then(async () => {
      const all = await this.load();
      if ((all[chat]?.at ?? 0) < at) {
        const next = { ...all, [chat]: { id, at } };
        await this.core.putState(STATE_RECEIVED, next);
        this.loaded = next;
      }
    });
    this.writes = run.catch(() => undefined);
    return run;
  }

  /** The window to `chat`: `unknown` when the person has not written since the set-up. */
  async window(chat: string): Promise<{ state: 'open' | 'closed' | 'unknown'; id?: string }> {
    const last = (await this.load())[chat];
    if (last === undefined) {
      return { state: 'unknown' };
    }
    return { state: this.now() - last.at < WINDOW_MS ? 'open' : 'closed', id: last.id };
  }

  private async load(): Promise<Record<string, Last>> {
    if (this.loaded === undefined) {
      const stored = await this.core.getState(STATE_RECEIVED);
      this.loaded =
        typeof stored === 'object' && stored !== null && !Array.isArray(stored)
          ? (stored as Record<string, Last>)
          : {};
    }
    return this.loaded;
  }
}
