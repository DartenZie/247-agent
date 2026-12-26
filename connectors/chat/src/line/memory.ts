/**
 * What LINE needs remembered beyond the engine's state.
 *
 * Quoting a message takes its `quoteToken`, not its id, while a person's reply names only
 * the id (`quotedMessageId`). The message id therefore stays the plain LINE id, and the
 * token is looked up: every recent message's in memory, a question's in the core's state
 * too, since its answer may be confirmed long after a restart. A message whose token is
 * forgotten is answered without quoting it.
 */
import type { JsonValue } from '@247-agent/connector-sdk';

import type { CoreLike } from '../shared/types.js';

export const STATE_ASKED = 'asked';
const RECENT_LIMIT = 1000;

export interface AskedQuestion {
  /** What its buttons carry. */
  nonce: string;
  chat_id: string;
  message_id: string;
  quote_token: string | null;
  [key: string]: JsonValue;
}

export class LineMemory {
  private readonly recent = new Map<string, string>();
  private asked: AskedQuestion[] | undefined;
  private writes: Promise<void> = Promise.resolve();

  constructor(
    private readonly core: CoreLike,
    /** Questions kept: the connector's `pending_limit`. */
    private readonly limit: number,
  ) {}

  /** Remembers the token that quotes a message, in memory. */
  remember(chatId: string, messageId: string, quoteToken: string | undefined): void {
    if (quoteToken === undefined) {
      return;
    }
    this.recent.set(`${chatId}:${messageId}`, quoteToken);
    for (const oldest of this.recent.keys()) {
      if (this.recent.size <= RECENT_LIMIT) {
        break;
      }
      this.recent.delete(oldest);
    }
  }

  async quoteToken(chatId: string, messageId: string): Promise<string | undefined> {
    return (
      this.recent.get(`${chatId}:${messageId}`) ??
      (await this.load()).find((q) => q.chat_id === chatId && q.message_id === messageId)
        ?.quote_token ??
      undefined
    );
  }

  /** Stores a question; throws when the core cannot. */
  async addQuestion(question: AskedQuestion): Promise<void> {
    await this.load();
    const kept = (this.asked ?? []).filter((q) => q.nonce !== question.nonce);
    this.asked = [...kept, question].slice(-this.limit);
    const snapshot = this.asked;
    // In order, so an older list never lands after a newer one.
    const write = this.writes.then(() => this.core.putState(STATE_ASKED, snapshot));
    this.writes = write.catch(() => undefined);
    await write;
  }

  async question(nonce: string): Promise<AskedQuestion | undefined> {
    return (await this.load()).find((q) => q.nonce === nonce);
  }

  private async load(): Promise<AskedQuestion[]> {
    if (this.asked === undefined) {
      const stored = await this.core.getState(STATE_ASKED);
      this.asked ??= Array.isArray(stored) ? (stored as AskedQuestion[]) : [];
    }
    return this.asked;
  }
}
