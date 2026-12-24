/** The slice of the Telegram Bot API types the connector reads (core.telegram.org/bots/api). */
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
