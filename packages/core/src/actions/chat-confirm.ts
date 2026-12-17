import { createHash } from 'node:crypto';

import { z } from 'zod';

import { DURATION, parseDuration } from '../config/duration.js';
import { renderFilter } from '../expr/filter-template.js';
import type { EventRecord, JsonValue } from '../store/types.js';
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

/** Characters of the payload's JSON the question shows; the rest is cut with a note. */
export const CONFIRM_PAYLOAD_CHARS = 1500;
/** At most this many people, each at most `ASKER_CHARS`, are named as asking. */
const ASKERS = 5;
const ASKER_CHARS = 64;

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

/** `text` cut to `max` UTF-16 units without splitting a surrogate pair. */
function cutAt(text: string, max: number): string {
  let end = max;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, end);
}

export interface ConfirmTextInput {
  readonly task: string;
  /** What the task receives (params with their defaults); null for none. */
  readonly payload: JsonValue;
  /** The people the turn answers, as display names. */
  readonly askedBy: readonly string[];
  /** `confirm_timeout` as written. */
  readonly timeout: string;
}

/**
 * The question's text: the task, the payload it will get (cut visibly past
 * `CONFIRM_PAYLOAD_CHARS`), who asked, and how long a tap counts. Plain text, well under
 * Telegram's 4096 characters.
 */
export function confirmText(q: ConfirmTextInput): string {
  const lines = [`Start the task ${JSON.stringify(q.task)}?`];
  const empty =
    q.payload === null ||
    (typeof q.payload === 'object' &&
      !Array.isArray(q.payload) &&
      Object.keys(q.payload).length === 0);
  if (empty) {
    lines.push('Payload: none');
  } else {
    const json = JSON.stringify(q.payload, null, 2);
    if (json.length <= CONFIRM_PAYLOAD_CHARS) {
      lines.push('Payload:', json);
    } else {
      const shown = cutAt(json, CONFIRM_PAYLOAD_CHARS);
      lines.push(
        'Payload:',
        shown,
        `[… ${String(json.length - shown.length)} more characters not shown; the task gets all of it]`,
      );
    }
  }
  const people = q.askedBy
    .slice(0, ASKERS)
    .map((p) => (p.length <= ASKER_CHARS ? p : `${cutAt(p, ASKER_CHARS)}…`));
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
  const filter = renderFilter(
    "source == '${event.connector}' && origin == `null` && correlation_id == '${event.correlation_id}' && payload.correlation_id == '${event.correlation_id}' && to_string(payload.chat_id) == '${event.chat_id}' && type(payload.approved) == 'boolean'",
    { event: b },
  );
  return { type: 'chat.reply', filter, timeoutMs, on_timeout: 'succeed' };
}
