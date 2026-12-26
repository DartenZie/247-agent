/**
 * What the Teams backend keeps in the core's state besides the engine's own: where each
 * allowed chat is reached, and the cards that `closeQuestion` cannot rebuild from the text
 * the engine keeps.
 */
import type { JsonValue } from '@247-agent/connector-sdk';

import { errorText } from '../shared/state.js';
import type { CoreLike } from '../shared/types.js';
import { trustedServiceUrl } from './config.js';
import type { CardBody } from './format.js';

export const STATE_CHATS = 'teams_chats';
export const STATE_CARDS = 'teams_cards';
/** Cards kept, newest first; the card of an older question closes with its text cut short. */
export const CARD_LIMIT = 50;

export interface ChatRecord {
  service_url: string;
  /** The `19:…` id of a personal chat, which its threads are addressed by. */
  thread_id: string | null;
  [key: string]: JsonValue;
}

/** One object in the core's state: read once, written in order. */
class Stored<T extends JsonValue> {
  private loading: Promise<Map<string, T>> | undefined;
  private writes: Promise<void> = Promise.resolve();

  constructor(
    private readonly core: CoreLike,
    private readonly key: string,
    private readonly valid: (v: unknown) => boolean,
  ) {}

  entries(): Promise<Map<string, T>> {
    this.loading ??= this.core.getState(this.key).then(
      (raw) =>
        new Map(
          (raw !== null && typeof raw === 'object' && !Array.isArray(raw)
            ? Object.entries(raw)
            : []
          ).filter(([, v]) => this.valid(v)) as [string, T][],
        ),
      (err: unknown) => {
        this.loading = undefined;
        throw err;
      },
    );
    return this.loading;
  }

  async save(): Promise<void> {
    const entries = await this.entries();
    const write = this.writes.then(() => this.core.putState(this.key, Object.fromEntries(entries)));
    this.writes = write.catch(() => undefined);
    await write;
  }
}

export class TeamsMemory {
  private readonly chats: Stored<ChatRecord>;
  private readonly cards: Stored<CardBody>;
  /** The last write of `chats` failed: the next activity tries again. */
  private unsaved = false;

  constructor(
    core: CoreLike,
    private readonly log: (line: string) => void,
  ) {
    this.chats = new Stored(
      core,
      STATE_CHATS,
      // State is writable by whoever has the core's socket: the host is checked again.
      (v) =>
        typeof (v as ChatRecord | null)?.service_url === 'string' &&
        trustedServiceUrl((v as ChatRecord).service_url) !== undefined,
    );
    this.cards = new Stored(core, STATE_CARDS, Array.isArray);
  }

  /** Where a chat was last heard from; undefined before it wrote. */
  async chat(chatId: string): Promise<ChatRecord | undefined> {
    try {
      return (await this.chats.entries()).get(chatId);
    } catch (err) {
      this.log(`chat: could not read where ${chatId} is reached: ${errorText(err)}`);
      return undefined;
    }
  }

  /** Remembers where a validated activity of an allowed chat came from. Never throws. */
  async heardFrom(chatId: string, serviceUrl: string, threadId: string | undefined): Promise<void> {
    try {
      const chats = await this.chats.entries();
      const known = chats.get(chatId);
      const thread_id =
        (threadId?.startsWith('19:') === true ? threadId : undefined) ?? known?.thread_id ?? null;
      if (
        !this.unsaved &&
        known?.service_url === serviceUrl &&
        (known.thread_id ?? null) === thread_id
      ) {
        return;
      }
      chats.set(chatId, { service_url: serviceUrl, thread_id });
      this.unsaved = true;
      await this.chats.save();
      this.unsaved = false;
    } catch (err) {
      this.log(`chat: could not store where ${chatId} is reached: ${errorText(err)}`);
    }
  }

  /** Best effort: without it, the question closes with the text the engine kept. */
  async keepCard(key: string, body: CardBody): Promise<void> {
    try {
      const cards = await this.cards.entries();
      cards.set(key, body);
      for (const oldest of cards.keys()) {
        if (cards.size <= CARD_LIMIT) {
          break;
        }
        cards.delete(oldest);
      }
      await this.cards.save();
    } catch (err) {
      this.log(`chat: could not store a question's card: ${errorText(err)}`);
    }
  }

  async card(key: string): Promise<CardBody | undefined> {
    try {
      return (await this.cards.entries()).get(key);
    } catch {
      return undefined;
    }
  }

  async dropCard(key: string): Promise<void> {
    try {
      if ((await this.cards.entries()).delete(key)) {
        await this.cards.save();
      }
    } catch (err) {
      this.log(`chat: could not drop a question's card: ${errorText(err)}`);
    }
  }
}
