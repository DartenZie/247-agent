/** Pure: a webhook's signature and the events in it. */
import { createHmac, timingSafeEqual } from 'node:crypto';

/** The parts of a webhook event the connector reads. */
export interface LineEvent {
  type?: string;
  /** `standby`: another module has the conversation, and the bot must stay silent. */
  mode?: string;
  timestamp?: number;
  webhookEventId?: string;
  deliveryContext?: { isRedelivery?: boolean };
  replyToken?: string;
  source?: { type?: string; userId?: string; groupId?: string; roomId?: string };
  message?: {
    type?: string;
    id?: string;
    text?: string;
    quoteToken?: string;
    quotedMessageId?: string;
  };
  postback?: { data?: string };
}

/** Whether `signature` is the base64 HMAC-SHA256 of the raw body under the channel secret. */
export function validSignature(
  raw: Buffer,
  signature: string | undefined,
  secret: string,
): boolean {
  const expected = Buffer.from(createHmac('sha256', secret).update(raw).digest('base64'));
  const given = Buffer.from(signature ?? '');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** The chat an event is from: the group, the room, or the user of a one-to-one chat. */
export function eventChat(event: LineEvent): string | undefined {
  const s = event.source;
  return s?.type === 'group' ? s.groupId : s?.type === 'room' ? s.roomId : s?.userId;
}
