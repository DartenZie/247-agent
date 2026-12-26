/** Pure: how Signal's people, groups and messages are written in config, ops and events. */

/** A phone number with its country code. */
export const E164 = /^\+[1-9]\d{6,14}$/;
/** An account id (ACI), as signal-cli writes it. */
export const ACI = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A group id: 32 bytes in base64, or 16 for a group of the old kind. */
export const GROUP = /^group:(?:[A-Za-z0-9+/]{43}=|[A-Za-z0-9+/]{22}==)$/;

const GROUP_PREFIX = 'group:';

export function groupChat(groupId: string): string {
  return `${GROUP_PREFIX}${groupId}`;
}

/** The parameter that addresses `chatId` in signal-cli's `send`, `sendReaction` and `sendTyping`. */
export function target(chatId: string): Record<string, unknown> {
  return chatId.startsWith(GROUP_PREFIX)
    ? { groupId: chatId.slice(GROUP_PREFIX.length) }
    : { recipient: [chatId] };
}

export interface MessageRef {
  timestamp: number;
  /** The author's account id, or the phone number when signal-cli knows no account id. */
  author: string;
}

/**
 * `<timestamp>:<author>`. Signal has no message id of its own: a quote or a reaction names
 * a message by the time its author's device gave it and by its author.
 */
export function formatMessageId(ref: MessageRef): string {
  return `${String(ref.timestamp)}:${ref.author}`;
}

export function parseMessageId(id: number | string): MessageRef | undefined {
  const match = /^([1-9]\d{0,15}):(.+)$/.exec(String(id).trim());
  const timestamp = Number(match?.[1]);
  const author = match?.[2]?.toLowerCase();
  return author !== undefined &&
    Number.isSafeInteger(timestamp) &&
    (ACI.test(author) || E164.test(author))
    ? { timestamp, author }
    : undefined;
}
