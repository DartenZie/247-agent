/** Pure: Discord's message and button shapes, and what the bot sees in an incoming message. */
import type { IncomingMessage } from '../shared/engine.js';
import { encodeCallback } from '../shared/options.js';
import { splitText } from '../shared/split.js';
import type { From } from '../shared/types.js';
import type { DcActionRow, DcMember, DcMessage, DcUser } from './types.js';

const BUTTONS_PER_ROW = 5;
const LABEL_LIMIT = 80;
const ACTION_ROW = 1;
const BUTTON = 2;
const PRIMARY = 1;
const SECONDARY = 2;

const TYPE_DEFAULT = 0;
const TYPE_REPLY = 19;
const REFERENCE_FORWARD = 1;

/** Milliseconds of 2015-01-01, where snowflakes start counting. */
const EPOCH = 1_420_070_400_000;

/** The smallest id a message of that moment can have. */
export function snowflakeAt(ms: number): string {
  return String(BigInt(Math.max(0, ms - EPOCH)) << 22n);
}

/** Whether id `a` is newer than `b`; ids exceed what a number holds. */
export function newer(a: string, b: string): boolean {
  return BigInt(a) > BigInt(b);
}

/** A message a person wrote; undefined for a bot's, a webhook's, a system notice or no text. */
export function readMessage(m: DcMessage): IncomingMessage | undefined {
  if (
    m.author.bot === true ||
    m.author.system === true ||
    m.webhook_id !== undefined ||
    (m.type !== TYPE_DEFAULT && m.type !== TYPE_REPLY)
  ) {
    return undefined;
  }
  const forwarded = m.message_reference?.type === REFERENCE_FORWARD;
  const text = forwarded ? (m.message_snapshots?.[0]?.message.content ?? '') : m.content;
  if (text.trim() === '') {
    return undefined;
  }
  return {
    chat_id: m.channel_id,
    message_id: m.id,
    text,
    from: fromOf(m.author, m.member),
    date: new Date(m.timestamp).toISOString(),
    reply_to: m.type === TYPE_REPLY ? (m.message_reference?.message_id ?? null) : null,
    forwarded,
  };
}

/** The user as the channel shows them: server nickname, else display name, else username. */
export function fromOf(user: DcUser, member?: DcMember): From {
  return {
    id: user.id,
    name: member?.nick ?? user.global_name ?? user.username,
    username: user.username,
  };
}

/** One button per option, five in a row; the first one, which means "approved", stands out. */
export function buttonRows(options: string[], nonce: string): DcActionRow[] {
  const buttons = options.map((option, index) => ({
    type: BUTTON,
    style: index === 0 ? PRIMARY : SECONDARY,
    label: label(option),
    custom_id: encodeCallback(nonce, index),
  }));
  const rows: DcActionRow[] = [];
  for (let i = 0; i < buttons.length; i += BUTTONS_PER_ROW) {
    rows.push({ type: ACTION_ROW, components: buttons.slice(i, i + BUTTONS_PER_ROW) });
  }
  return rows;
}

function label(option: string): string {
  return option.length <= LABEL_LIMIT ? option : `${splitText(option, LABEL_LIMIT - 1)[0] ?? ''}…`;
}
