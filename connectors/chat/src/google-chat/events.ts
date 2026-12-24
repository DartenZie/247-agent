/**
 * Pure: what a Chat event from Pub/Sub says. Two formats exist, by how the Chat app is
 * configured: the interaction event (`type: MESSAGE`) and, for an app built as a Google
 * Workspace add-on, an event object with one payload under `chat`.
 */
import type { From } from '../shared/types.js';

export interface GoogleUser {
  name?: string;
  displayName?: string;
  type?: string;
}

export interface GoogleMessage {
  name?: string;
  sender?: GoogleUser;
  createTime?: string;
  lastUpdateTime?: string;
  text?: string;
  /** The text without the mention of the app. */
  argumentText?: string;
  thread?: { name?: string };
  threadReply?: boolean;
  space?: { name?: string };
  quotedMessageMetadata?: {
    name?: string;
    quoteType?: string;
    quotedMessageSnapshot?: { text?: string };
  };
}

interface Payload {
  message?: GoogleMessage;
  space?: { name?: string };
  isDialogEvent?: boolean;
}

/** Both formats at once; an event has the fields of one. */
interface GoogleEvent extends Payload {
  type?: string;
  eventTime?: string;
  user?: GoogleUser;
  action?: { parameters?: { key?: string; value?: string }[] };
  chat?: {
    user?: GoogleUser;
    eventTime?: string;
    messagePayload?: Payload;
    buttonClickedPayload?: Payload;
  };
  commonEventObject?: { parameters?: Record<string, string> };
}

export type Incoming =
  | {
      kind: 'message';
      chat_id: string;
      message_id: string;
      text: string;
      from: From;
      date: string;
      /** The message it quotes. */
      quotes: string | null;
      /** The thread it was written in as a reply. */
      thread_reply: string | null;
      forwarded: boolean;
      /** What quoting it later takes. */
      thread: string | undefined;
      updated: string | undefined;
    }
  | { kind: 'tap'; chat_id: string; message_id: string; data: string; from: From }
  | { kind: 'ignored' };

/** The parameter a button of a question carries `encodeCallback` in. */
export const BUTTON_PARAMETER = 'oa';

const IGNORED: Incoming = { kind: 'ignored' };

/** `published` is the date of a message that names none. */
export function classifyEvent(raw: unknown, published: string): Incoming {
  if (raw === null || typeof raw !== 'object') {
    return IGNORED;
  }
  const event = raw as GoogleEvent;
  if (event.chat !== undefined) {
    const { user, eventTime, messagePayload, buttonClickedPayload } = event.chat;
    if (messagePayload !== undefined) {
      return classifyMessage(messagePayload, user, eventTime ?? published);
    }
    return buttonClickedPayload === undefined
      ? IGNORED
      : classifyTap(
          buttonClickedPayload,
          user,
          event.commonEventObject?.parameters?.[BUTTON_PARAMETER],
        );
  }
  switch (event.type) {
    // An app added by mentioning it gets that message with ADDED_TO_SPACE.
    case 'ADDED_TO_SPACE':
    case 'MESSAGE':
      return classifyMessage(event, event.user, event.eventTime ?? published);
    case 'CARD_CLICKED':
      return classifyTap(
        event,
        event.user,
        event.action?.parameters?.find((p) => p.key === BUTTON_PARAMETER)?.value,
      );
    default:
      return IGNORED;
  }
}

function classifyMessage(p: Payload, user: GoogleUser | undefined, date: string): Incoming {
  const message = p.message;
  const chat_id = spaceOf(p);
  const sender = message?.sender ?? user;
  if (message?.name === undefined || chat_id === undefined || sender?.type === 'BOT') {
    return IGNORED;
  }
  const quote = message.quotedMessageMetadata;
  const forwarded = quote?.quoteType === 'FORWARD';
  const own = (message.argumentText ?? message.text ?? '').trim();
  const text = forwarded
    ? [own, quote.quotedMessageSnapshot?.text ?? ''].filter((t) => t !== '').join('\n\n')
    : own;
  if (text === '') {
    return IGNORED;
  }
  return {
    kind: 'message',
    chat_id,
    message_id: message.name,
    text,
    from: fromOf(sender),
    date: isoDate(message.createTime ?? date),
    quotes: forwarded ? null : (quote?.name ?? null),
    thread_reply: message.threadReply === true ? (message.thread?.name ?? null) : null,
    forwarded,
    thread: message.thread?.name,
    updated: message.lastUpdateTime ?? message.createTime,
  };
}

function classifyTap(p: Payload, user: GoogleUser | undefined, data: string | undefined): Incoming {
  const chat_id = spaceOf(p);
  const message_id = p.message?.name;
  if (
    chat_id === undefined ||
    message_id === undefined ||
    data === undefined ||
    p.isDialogEvent === true
  ) {
    return IGNORED;
  }
  return { kind: 'tap', chat_id, message_id, data, from: fromOf(user) };
}

function spaceOf(p: Payload): string | undefined {
  return p.space?.name ?? p.message?.space?.name;
}

/** `id` is the user's resource name (`users/123…`), which never changes hands. */
function fromOf(user: GoogleUser | undefined): From {
  return { id: user?.name ?? null, name: user?.displayName ?? '', username: null };
}

function isoDate(date: string): string {
  const parsed = new Date(date);
  return (Number.isNaN(parsed.getTime()) ? new Date() : parsed).toISOString();
}
