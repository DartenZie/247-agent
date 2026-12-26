/** Pure: what a person did, read from an envelope of signal-cli's event stream. */
import type { From } from '../shared/types.js';
import { formatMessageId, groupChat } from './ids.js';

/** What a person reacts with to choose option 1..10, in order. */
export const OPTION_KEYS = ['1️⃣', '2️⃣', '3️⃣', '4️⃣', '5️⃣', '6️⃣', '7️⃣', '8️⃣', '9️⃣', '🔟'];
const OPTION_KEYS_NORMALIZED = OPTION_KEYS.map(normalizeKey);

/** Some clients leave the emoji variation selector out. */
function normalizeKey(key: string): string {
  return key.replace(/\uFE0F/g, '');
}

/** The bot's own account. */
export interface Self {
  aci: string;
  number: string | null;
}

export interface Envelope {
  sourceNumber?: string | null;
  sourceUuid?: string | null;
  sourceName?: string | null;
  timestamp?: number;
  /** When Signal's server took the message; `timestamp` is the sender's own clock. */
  serverReceivedTimestamp?: number;
  dataMessage?: DataMessage;
}

interface DataMessage {
  timestamp: number;
  message?: string | null;
  groupInfo?: { groupId: string };
  quote?: { id: number; authorNumber?: string | null; authorUuid?: string | null };
  reaction?: {
    emoji: string;
    targetAuthorNumber?: string | null;
    targetAuthorUuid?: string | null;
    targetSentTimestamp: number;
    isRemove: boolean;
  };
  mentions?: { number?: string | null; uuid?: string | null; start: number; length: number }[];
  storyContext?: unknown;
}

interface Common {
  /** The ids config may name the chat by, the preferred one first. */
  chats: [string, ...string[]];
  from: From;
}

export type Incoming =
  | (Common & {
      kind: 'message';
      message_id: string;
      text: string;
      date: string;
      reply_to: string | null;
    })
  /** A keycap on one of the bot's messages. */
  | (Common & { kind: 'reaction'; message_id: string; index: number });

/** When Signal's server took the envelope, in ms since the epoch. */
export function receivedAt(envelope: Envelope): number {
  return envelope.serverReceivedTimestamp ?? envelope.timestamp ?? 0;
}

/**
 * A new text or a chosen option; undefined for everything else. Receipts, typing, edits,
 * stories and what the bot's account sent from another device (`syncMessage`) come without
 * a `dataMessage`; deletions, stickers and timer changes come without a text.
 */
export function readEnvelope(envelope: Envelope, self: Self): Incoming | undefined {
  const data = envelope.dataMessage;
  const author = envelope.sourceUuid ?? envelope.sourceNumber;
  if (
    data === undefined ||
    data.storyContext !== undefined ||
    author == null ||
    isSelf(self, envelope.sourceUuid, envelope.sourceNumber)
  ) {
    return undefined;
  }
  const number = envelope.sourceNumber;
  const chats: [string, ...string[]] =
    data.groupInfo !== undefined
      ? [groupChat(data.groupInfo.groupId)]
      : number == null || number === author
        ? [author]
        : [author, number];
  const name = [envelope.sourceName, number].find((n) => n != null && n !== '') ?? author;
  const from: From = { id: author, name, username: null };

  const reaction = data.reaction;
  if (reaction !== undefined) {
    const index = OPTION_KEYS_NORMALIZED.indexOf(normalizeKey(reaction.emoji));
    return reaction.isRemove ||
      index < 0 ||
      !isSelf(self, reaction.targetAuthorUuid, reaction.targetAuthorNumber)
      ? undefined
      : {
          kind: 'reaction',
          chats,
          from,
          message_id: formatMessageId({
            timestamp: reaction.targetSentTimestamp,
            author: self.aci,
          }),
          index,
        };
  }

  const text = withMentions(data, self).trim();
  if (text === '') {
    return undefined;
  }
  return {
    kind: 'message',
    chats,
    from,
    message_id: formatMessageId({ timestamp: data.timestamp, author }),
    text,
    date: new Date(receivedAt(envelope)).toISOString(),
    reply_to: quoted(data.quote, self),
  };
}

function quoted(quote: DataMessage['quote'], self: Self): string | null {
  const author = isSelf(self, quote?.authorUuid, quote?.authorNumber)
    ? self.aci
    : (quote?.authorUuid ?? quote?.authorNumber);
  return quote === undefined || author == null
    ? null
    : formatMessageId({ timestamp: quote.id, author });
}

function isSelf(
  self: Self,
  uuid: string | null | undefined,
  number: string | null | undefined,
): boolean {
  return uuid === self.aci || (number != null && number === self.number);
}

/** The text with each mention's placeholder character replaced; a mention of the bot goes. */
function withMentions(data: DataMessage, self: Self): string {
  let text = data.message ?? '';
  for (const m of [...(data.mentions ?? [])].sort((a, b) => b.start - a.start)) {
    const name = isSelf(self, m.uuid, m.number) ? '' : `@${m.number ?? m.uuid ?? ''}`;
    text = text.slice(0, m.start) + name + text.slice(m.start + m.length);
  }
  return text;
}
