/**
 * Pure: a Slack message's id. It is the message's `ts`; for a message inside a thread it is
 * `<thread_ts>/<ts>`, since a reply to it must name the thread's first message.
 */
import type { MessageId } from '../shared/types.js';

const ID = /^(?:(\d+\.\d{6})\/)?(\d+\.\d{6})$/;

export interface SlackId {
  ts: string;
  /** The first message of the thread it is in; undefined outside a thread. */
  thread: string | undefined;
}

export function parseId(id: MessageId): SlackId | undefined {
  // A number has lost the trailing zeros of its `ts`.
  const m = typeof id === 'string' ? ID.exec(id.trim()) : null;
  const ts = m?.[2];
  return ts === undefined ? undefined : { ts, thread: m?.[1] };
}

/** A thread's first message carries its own `ts` as `thread_ts`: it is not in a thread. */
export function formatId(ts: string, thread: string | undefined): string {
  return thread === undefined || thread === ts ? ts : `${thread}/${ts}`;
}

/** The `thread_ts` that puts a message under `id`. */
export function threadOf(id: MessageId): string | undefined {
  const parsed = parseId(id);
  return parsed?.thread ?? parsed?.ts;
}

/** When a message was posted: the seconds in its `ts`. */
export function dateOf(ts: string): string {
  return new Date(Math.floor(Number(ts) * 1000)).toISOString();
}
