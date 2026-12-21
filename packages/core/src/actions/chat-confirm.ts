import { createHash } from 'node:crypto';

import { z } from 'zod';

import { DURATION, parseDuration } from '../config/duration.js';
import { renderFilter } from '../expr/filter-template.js';
import type { EventRecord, JsonValue } from '../store/types.js';
import { escapeJson, escapeText } from '../text-escape.js';
import { listsTask } from './chat-allow.js';
import type { WaitSpec } from './types.js';

/**
 * The confirmation tap of a `chat` action (docs/internal/chat-action.md, "Confirmation"):
 * a task matching `confirm` starts from chat only after a person taps the first option of a
 * tap-only question the daemon posts. Pure: the acting port (`bus/chat-control.ts`) writes
 * the question and checks the answer before it starts anything; `run_task` posts the
 * question and parks on it. Nothing the model writes reaches these functions except the
 * task's name and its payload, and both are bound into the question's correlation id.
 */

/** How long a confirmation question waits for its tap unless the action says otherwise. */
export const CONFIRM_TIMEOUT = '5m';
export const MIN_CONFIRM_TIMEOUT = '10s';
/** The conversation is held while the question is open: this bounds that wait. */
export const MAX_CONFIRM_TIMEOUT = '30m';

/** `confirm_timeout`: from `MIN_CONFIRM_TIMEOUT` to `MAX_CONFIRM_TIMEOUT`. */
export const ChatConfirmTimeout = z
  .string()
  .regex(DURATION, 'durations look like 30s, 5m')
  .refine(
    (d) =>
      !DURATION.test(d) ||
      (parseDuration(d) >= parseDuration(MIN_CONFIRM_TIMEOUT) &&
        parseDuration(d) <= parseDuration(MAX_CONFIRM_TIMEOUT)),
    `must be between ${MIN_CONFIRM_TIMEOUT} and ${MAX_CONFIRM_TIMEOUT}: the conversation is held while the question is open`,
  );

/** The question's options: the first one approves (`chat.reply` `approved: true`). */
export const CONFIRM_OPTIONS = ['Start', 'Cancel'] as const;

/**
 * Characters of the payload's JSON, as the question shows it (escaped), that a question
 * shows whole; a longer payload is refused, not cut: a person would approve what they
 * cannot see.
 */
export const CONFIRM_PAYLOAD_CHARS = 3000;
/** The whole question at most: one Telegram message (4096) with the keyboard's room to spare. */
export const CONFIRM_TEXT_CHARS = 4000;
/** At most this many people are named as asking, each name and handle capped. */
const ASKERS = 5;
const NAME_CHARS = 64;
const HANDLE_CHARS = 32;

const CORRELATION_PREFIX = 'chat_confirm_';

/** Whether any of `lists` (the pinned and the current `confirm`) names `task`. */
export function confirmsTask(lists: readonly (readonly string[])[], task: string): boolean {
  return lists.some((l) => listsTask(l, task));
}

/** JSON with object keys sorted, so equal values give equal text. */
function canonical(value: JsonValue): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonical).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(value[k] ?? null)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * The correlation id of the question for one call (`dedupKey`) to start `task` with
 * `payload` (as the task would receive it). The `ask` carries it, so the connector's
 * `chat.reply` does: an answer to another question, another call, another task or another
 * payload never has it. Hex after a fixed prefix, so it is safe inside a filter literal.
 */
export function confirmCorrelation(dedupKey: string, task: string, payload: JsonValue): string {
  const hash = createHash('sha256')
    .update(canonical([dedupKey, task, payload]))
    .digest('hex');
  return `${CORRELATION_PREFIX}${hash.slice(0, 32)}`;
}

/** Someone the turn answers, as the chat reported them: untrusted text. */
export interface ConfirmAsker {
  readonly name: string | null;
  readonly username: string | null;
  readonly id: string | null;
}

export interface ConfirmTextInput {
  /** What people call the task: its `display_name`, else its name. Validation keeps it unique. */
  readonly task: string;
  /** What the task receives (params with their defaults); null for none. */
  readonly payload: JsonValue;
  /** The people the turn answers. */
  readonly askedBy: readonly ConfirmAsker[];
  /** `confirm_timeout` as written. */
  readonly timeout: string;
}

/**
 * The payload as the question shows it: indented JSON with every invisible or misleading
 * character escaped (`escapeJson`), so it parses back to exactly what starts. Undefined
 * for none (null or `{}`).
 */
export function confirmPayloadText(payload: JsonValue): string | undefined {
  const empty =
    payload === null ||
    (typeof payload === 'object' && !Array.isArray(payload) && Object.keys(payload).length === 0);
  return empty ? undefined : escapeJson(payload, 2);
}

/** `text` escaped on one line and cut to `max` characters, `…` included. */
function capped(text: string, max: number): string {
  let out = '';
  for (const ch of text) {
    const piece = escapeText(ch);
    if (out.length + piece.length > max - 1) {
      return `${out}…`;
    }
    out += piece;
  }
  return out;
}

/** One person as the question names them: the display name quoted, the handle after it. */
function asker(p: ConfirmAsker): string {
  const handle =
    p.username === null ? null : `(@${capped(p.username.replace(/^@/, ''), HANDLE_CHARS)})`;
  if (p.name !== null) {
    return handle === null
      ? `"${capped(p.name, NAME_CHARS)}"`
      : `"${capped(p.name, NAME_CHARS)}" ${handle}`;
  }
  return handle ?? (p.id === null ? 'someone' : `user ${capped(p.id, NAME_CHARS)}`);
}

/**
 * The question's text: the task, the payload it will get (`confirmPayloadText`), who asked,
 * and how long a tap counts. Plain text; every part a person or the model wrote is escaped
 * and stays on its own line. Throws for a payload it cannot show whole: the port refuses
 * such a call before.
 */
export function confirmText(q: ConfirmTextInput): string {
  const lines = [`Start the task ${JSON.stringify(q.task)}?`];
  const shown = confirmPayloadText(q.payload);
  if (shown === undefined) {
    lines.push('Payload: none');
  } else if (shown.length > CONFIRM_PAYLOAD_CHARS) {
    throw new RangeError(
      `a question cannot show a payload of ${String(shown.length)} characters whole (at most ${String(CONFIRM_PAYLOAD_CHARS)})`,
    );
  } else {
    lines.push(`Payload:\n${shown}`);
  }
  const people = q.askedBy.slice(0, ASKERS).map(asker);
  const more = q.askedBy.length - people.length;
  if (people.length > 0) {
    lines.push(
      `Asked by ${people.join(', ')}${more > 0 ? ` and ${String(more)} more` : ''} through the assistant.`,
    );
  }
  lines.push(
    `Only a tap on ${CONFIRM_OPTIONS[0]} starts it, within ${q.timeout}. After that, a tap on this question starts nothing.`,
  );
  return lines.join('\n');
}

/** What identifies one confirmation question and its answer. */
export interface ConfirmBinding {
  /** The chat connector that asked: the only source of a genuine answer. */
  readonly connector: string;
  /** The chat the question was posted in. */
  readonly chat_id: string;
  /** `confirmCorrelation` of the call, the task and the payload. */
  readonly correlation_id: string;
  /**
   * The question's message, as `ask` reported it (a number on Telegram, an event id on
   * Matrix); absent when it reported none. The connector's `chat.reply` names it.
   */
  readonly message_id?: string | number | undefined;
}

/** Whether a reported message id is the question's: either side may be a number or text. */
function sameMessage(reported: JsonValue | undefined, asked: string | number): boolean {
  return (
    (typeof reported === 'string' || typeof reported === 'number') &&
    String(reported) === String(asked)
  );
}

function obj(value: JsonValue | undefined): Record<string, JsonValue> | undefined {
  return value !== null && value !== undefined && typeof value === 'object' && !Array.isArray(value)
    ? value
    : undefined;
}

/**
 * Whether `event` is the answer to the question `b` names, and which: a `chat.reply` the
 * connector emitted (its source; no chat origin, so nothing a chat chain published), in the
 * question's chat, carrying the question's correlation id in the event and in the payload,
 * with a boolean `approved`. Anything else, a forged reply included, is undefined.
 */
export function confirmAnswer(
  event: EventRecord | undefined,
  b: ConfirmBinding,
): 'approved' | 'rejected' | undefined {
  const p = obj(event?.payload);
  if (
    event === undefined ||
    p === undefined ||
    event.type !== 'chat.reply' ||
    event.source !== b.connector ||
    event.origin !== null ||
    event.correlation_id !== b.correlation_id ||
    p.correlation_id !== b.correlation_id ||
    (typeof p.chat_id !== 'string' && typeof p.chat_id !== 'number') ||
    String(p.chat_id) !== b.chat_id ||
    (b.message_id !== undefined && !sameMessage(p.message_id, b.message_id)) ||
    typeof p.approved !== 'boolean'
  ) {
    return undefined;
  }
  return p.approved ? 'approved' : 'rejected';
}

/**
 * The wait `run_task` parks on: the `chat.reply` that answers the question, approving or
 * not, as `confirmAnswer` reads it; a timeout succeeds, and the tool reports it. Every
 * value lands in the filter as data (`renderFilter`).
 */
export function confirmWait(b: ConfirmBinding, timeoutMs: number): WaitSpec {
  const message =
    b.message_id === undefined
      ? ''
      : " && contains(['string', 'number'], type(payload.message_id)) && to_string(payload.message_id) == '${event.message_id}'";
  const filter = renderFilter(
    `source == '\${event.connector}' && origin == \`null\` && correlation_id == '\${event.correlation_id}' && payload.correlation_id == '\${event.correlation_id}' && to_string(payload.chat_id) == '\${event.chat_id}'${message} && type(payload.approved) == 'boolean'`,
    {
      event: {
        connector: b.connector,
        chat_id: b.chat_id,
        correlation_id: b.correlation_id,
        ...(b.message_id === undefined ? {} : { message_id: String(b.message_id) }),
      },
    },
  );
  return { type: 'chat.reply', filter, timeoutMs, on_timeout: 'succeed' };
}
