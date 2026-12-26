/** A small reader of Server-Sent Events over `fetch`: one connection, its events in order. */
import type { FetchLike } from '@247-agent/connector-sdk';

export interface SseEvent {
  /** The last id the server gave, on this event or an earlier one of the connection. */
  id: string | undefined;
  event: string;
  data: string;
}

/** Turns chunks of the stream into events (the WHATWG event stream format). */
export class SseParser {
  private buffer = '';
  private id: string | undefined;
  private event = '';
  private data: string[] = [];

  push(chunk: string): SseEvent[] {
    this.buffer += chunk;
    const events: SseEvent[] = [];
    for (;;) {
      const end = /\r\n|\n|\r/.exec(this.buffer);
      // A CR at the very end may be the first half of a CRLF.
      if (end === null || (end[0] === '\r' && end.index === this.buffer.length - 1)) {
        return events;
      }
      const line = this.buffer.slice(0, end.index);
      this.buffer = this.buffer.slice(end.index + end[0].length);
      const event = this.line(line);
      if (event !== undefined) {
        events.push(event);
      }
    }
  }

  private line(line: string): SseEvent | undefined {
    if (line === '') {
      const done =
        this.data.length === 0
          ? undefined
          : { id: this.id, event: this.event || 'message', data: this.data.join('\n') };
      this.event = '';
      this.data = [];
      return done;
    }
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
    if (field === 'data') {
      this.data.push(value);
    } else if (field === 'event') {
      this.event = value;
    } else if (field === 'id') {
      this.id = value;
    }
    // An empty field name is a comment: signal-cli's keep-alive.
    return undefined;
  }
}

export interface StreamOptions {
  url: string;
  lastEventId: string;
  /** Gives the connection up when nothing at all, keep-alives included, comes for this long. */
  idleMs: number;
  /** Ends the connection. */
  signal: AbortSignal;
  /** The next event waits for it, and so does reading: a slow handler slows the server down. */
  onEvent: (event: SseEvent) => Promise<void>;
  fetch?: FetchLike | undefined;
}

/** Reads one connection until the server ends it; rejects when it breaks or falls silent. */
export async function readStream(opts: StreamOptions): Promise<void> {
  const doFetch: FetchLike = opts.fetch ?? ((input, init) => fetch(input, init));
  const dead = new AbortController();
  // Only the waits for the server are timed, never the handling of an event.
  const timed = async <T>(wait: Promise<T>): Promise<T> => {
    const timer = setTimeout(() => {
      dead.abort(new Error(`nothing received for ${String(opts.idleMs / 1000)}s`));
    }, opts.idleMs);
    try {
      return await wait;
    } finally {
      clearTimeout(timer);
    }
  };
  try {
    const res = await timed(
      doFetch(opts.url, {
        headers: { accept: 'text/event-stream', 'last-event-id': opts.lastEventId },
        signal: AbortSignal.any([opts.signal, dead.signal]),
      }),
    );
    if (!res.ok || res.body === null) {
      throw new Error(`HTTP ${String(res.status)}`);
    }
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    const parser = new SseParser();
    for (;;) {
      const { done, value } = await timed(reader.read());
      if (done) {
        return;
      }
      for (const event of parser.push(decoder.decode(value, { stream: true }))) {
        if (opts.signal.aborted) {
          return;
        }
        await opts.onEvent(event);
      }
    }
  } finally {
    // Also after a throw of `onEvent`, or the connection would stay open.
    dead.abort();
  }
}
