/** The slice of the Telegram Bot API types the connector reads (core.telegram.org/bots/api). */
import type { JsonValue } from '@247-agent/connector-sdk';

export interface TgUser {
  id: number;
  is_bot?: boolean;
  first_name: string;
  last_name?: string;
  username?: string;
}

export interface TgChat {
  id: number;
  type: 'private' | 'group' | 'supergroup' | 'channel';
  title?: string;
  username?: string;
}

export interface TgMessage {
  message_id: number;
  date: number;
  chat: TgChat;
  from?: TgUser;
  text?: string;
  caption?: string;
  reply_to_message?: TgMessage;
  /** Set on a forwarded message (Bot API 7.0); only its presence is read. */
  forward_origin?: unknown;
  /** The same before Bot API 7.0. */
  forward_date?: number;
}

export interface TgCallbackQuery {
  id: string;
  from: TgUser;
  data?: string;
  /** Absent when the message is too old; otherwise at least `message_id` and `chat`. */
  message?: { message_id: number; chat: TgChat };
}

export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  edited_message?: TgMessage;
  channel_post?: TgMessage;
  callback_query?: TgCallbackQuery;
}

export interface TgInlineKeyboardButton {
  text: string;
  callback_data: string;
}

/** `from` as the events carry it: a Telegram user id, or a Matrix user id (`@miro:example.org`). */
export interface From {
  id: number | string | null;
  name: string;
  username: string | null;
  [key: string]: JsonValue;
}

/** Payload of a `chat.message` event. */
export interface ChatMessagePayload {
  text: string;
  from: From;
  /** A Telegram message id (number) or a Matrix event id (`$…`). */
  message_id: number | string;
  chat_id: string;
  date: string;
  /** The message this one replies to, when it does. */
  reply_to: number | string | null;
  /**
   * The `correlation_id` of the open question this message replies to without naming
   * one of its options; `null` otherwise, when the question has no `correlation_id`, and
   * when the sender is not in `approvers`.
   * The question stays open.
   */
  reply_to_question: string | null;
  /**
   * Whether the message is a forward of someone else's (Telegram's `forward_origin`);
   * always false on Matrix, which marks no forward.
   */
  forwarded: boolean;
  [key: string]: unknown;
}

/** Payload of a `chat.reply` event: the answer to an `ask`. */
export interface ChatReplyPayload {
  correlation_id: string | null;
  /** True when the chosen option is the first one (`Approve` by default). */
  approved: boolean;
  /** The chosen option's label. */
  choice: string;
  /** The button label, or the typed text when the answer was a text reply. */
  text: string;
  from: From;
  /** The question's message id, as `ask` returned it. */
  message_id: number | string;
  chat_id: string;
  /** The answering message's id for a text reply; null for a button tap or a reaction. */
  answer_message_id: number | string | null;
  /** The `ref` of the `answer` op that gave the answer; null for a tap, a reaction or a reply. */
  ref: string | null;
  [key: string]: unknown;
}

/**
 * Payload of a `chat.sent` event: one message the connector posted through `send` or
 * `ask`, one event per part of a split message. Emitted only with `emit_sent: true`.
 */
export interface ChatSentPayload {
  /** `question` for an `ask`, `message` for a `send`. */
  kind: 'message' | 'question';
  /** This part's text; for a question, the text `ask` received, without the option list. */
  text: string;
  message_id: number | string;
  chat_id: string;
  /** The question's options; null for a message. */
  options: string[] | null;
  /** Whether the question may be answered only by a tap; false for a message. */
  tap_only: boolean;
  correlation_id: string | null;
  /** The `ref` the op received, unchanged; null without one. */
  ref: string | null;
  /** What the message quotes; only the first part of a split message quotes. */
  reply_to: number | string | null;
  /** This part's number, from 1, and how many parts the message has. */
  part: number;
  parts: number;
  /** When the first part went out. */
  date: string;
  [key: string]: unknown;
}
