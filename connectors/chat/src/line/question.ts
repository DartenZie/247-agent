/**
 * Pure: a question as a Flex Message. Its buttons stay in the chat and work on phones and
 * on LINE for PC; quick replies show on phones only and vanish with the next message.
 */
import { encodeCallback } from '../shared/options.js';

/** Limits in UTF-16 units; LINE counts labels in graphemes, of which there are never more. */
const ALT_TEXT = 1500;
const DISPLAY_TEXT = 300;
const LABEL = 40;
/** A longer option gets a box with wrapping text: a button shows one line and cuts the rest. */
const BUTTON_TEXT = 20;

/** `button` identifies the question in the data of each option's postback. */
export function questionMessage(
  text: string,
  options: readonly string[],
  button: string,
): Record<string, unknown> {
  return {
    type: 'flex',
    altText: cut(text, ALT_TEXT),
    contents: {
      type: 'bubble',
      body: {
        type: 'box',
        layout: 'vertical',
        contents: [{ type: 'text', text, wrap: true }],
      },
      footer: {
        type: 'box',
        layout: 'vertical',
        spacing: 'sm',
        contents: options.map((o, i) => option(o, i, encodeCallback(button, i))),
      },
    },
  };
}

function option(text: string, index: number, data: string): Record<string, unknown> {
  const action = {
    type: 'postback',
    label: cut(text, LABEL),
    data,
    // Shown in the chat as the person's own message, without a second webhook.
    displayText: cut(text, DISPLAY_TEXT),
  };
  if (text.length <= BUTTON_TEXT) {
    return { type: 'button', style: index === 0 ? 'primary' : 'secondary', height: 'sm', action };
  }
  return {
    type: 'box',
    layout: 'vertical',
    paddingAll: 'md',
    cornerRadius: 'md',
    borderWidth: 'normal',
    borderColor: '#B7B7B7',
    contents: [{ type: 'text', text, wrap: true, align: 'center' }],
    action,
  };
}

/** The first `max` UTF-16 units, never half a surrogate pair. */
function cut(text: string, max: number): string {
  return text.slice(0, max).replace(/[\uD800-\uDBFF]$/, '');
}
