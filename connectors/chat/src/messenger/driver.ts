/** Posting on Messenger: a `ChatDriver` over the Send API. */
import type { ChatDriver, PostMessage } from '../shared/engine.js';
import { htmlToPlain } from '../shared/markup.js';
import { encodeCallback, numberedList } from '../shared/options.js';
import { utf16Length } from '../shared/split.js';
import type { MessageId } from '../shared/types.js';
import { MAX_OPTIONS } from './config.js';
import { MessengerError, type MessengerApi } from './messenger.js';

/**
 * Meta says "max 2000 characters" in one place and "less than 2000" in another, and never what
 * a character is. UTF-16 units are never fewer than code points, so this is under both.
 */
export const MESSENGER_TEXT_LIMIT = 1999;
/** A button's or quick reply's title; a longer one is refused or cut. */
export const TITLE_LIMIT = 20;
/** The button template: up to three buttons under a shorter text. */
const TEMPLATE_BUTTONS = 3;
const TEMPLATE_TEXT_LIMIT = 640;

/** Whether the options do not fit their buttons, so the question's text lists them numbered. */
export function listsOptions(options: readonly string[]): boolean {
  return options.some((o) => utf16Length(o) > TITLE_LIMIT);
}

/** `2. Deploy to the sta…`: the number keeps two options with the same beginning apart. */
function title(option: string, index: number, listed: boolean): string {
  if (!listed) {
    return option;
  }
  const full = `${String(index + 1)}. ${option}`;
  if (utf16Length(full) <= TITLE_LIMIT) {
    return full;
  }
  let cut = '';
  for (const char of full) {
    if (utf16Length(cut + char) >= TITLE_LIMIT) {
      break;
    }
    cut += char;
  }
  return `${cut}…`;
}

/**
 * The question as a message object. Three options at most go into a button template: its
 * buttons stay in the chat, while quick replies vanish with the next message. More options,
 * or a text too long for the template, become quick replies.
 */
export function questionMessage(
  text: string,
  options: string[],
  nonce: string,
): Record<string, unknown> {
  const listed = listsOptions(options);
  const full = listed ? `${text}\n\n${numberedList(options)}` : text;
  const buttons = options.map((o, i) => ({
    title: title(o, i, listed),
    payload: encodeCallback(nonce, i),
  }));
  if (options.length <= TEMPLATE_BUTTONS && utf16Length(full) <= TEMPLATE_TEXT_LIMIT) {
    return {
      attachment: {
        type: 'template',
        payload: {
          template_type: 'button',
          text: full,
          buttons: buttons.map((b) => ({ type: 'postback', ...b })),
        },
      },
    };
  }
  return { text: full, quick_replies: buttons.map((b) => ({ content_type: 'text', ...b })) };
}

/**
 * There is no `closeQuestion`: quick replies go by themselves, and Meta has no call that
 * edits a sent message, so a template's buttons stay; a late tap is told so (`webhook.ts`).
 * The Send API has no idempotency key either.
 */
export function messengerDriver(api: MessengerApi): ChatDriver {
  const send = (m: PostMessage, message: Record<string, unknown>): Promise<MessageId> =>
    api.sendMessage({
      recipient: { id: m.chat_id },
      // Both types obey the same window; UPDATE is Meta's word for one that answers nothing.
      messaging_type: m.reply_to === undefined ? 'UPDATE' : 'RESPONSE',
      message,
      ...(m.reply_to === undefined ? {} : { reply_to: { mid: m.reply_to } }),
    });
  const plain = (m: PostMessage): string =>
    m.parse_mode === 'HTML' ? htmlToPlain(m.text) : m.text;
  return {
    textLimit: MESSENGER_TEXT_LIMIT,
    measure: utf16Length,
    maxOptions: MAX_OPTIONS,
    taps: true,
    numbered: false,
    idName: 'a Messenger message id (m_…) on the messenger backend',
    messageId: (id) =>
      typeof id === 'string' && /^[A-Za-z][\w.$:+/=-]{9,}$/.test(id) ? id : undefined,
    post: (m) => send(m, { text: plain(m) }),
    postQuestion: (q) => send(q, questionMessage(plain(q), q.options, q.nonce)),
    typing: (chatId) => api.typing(chatId),
    rateLimitMs: (err) => (err instanceof MessengerError ? err.rateLimitMs : undefined),
  };
}
