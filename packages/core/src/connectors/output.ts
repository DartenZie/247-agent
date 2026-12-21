/**
 * Connector output in the daemon log: each line of a child's stdout/stderr becomes a
 * `connector.output` entry, bounded in length and in rate so that a chatty or broken
 * connector cannot flood the log or grow the core's memory (#91).
 */
import { StringDecoder } from 'node:string_decoder';
import { setTimeout as sleep } from 'node:timers/promises';

import type { Logger } from '../log.js';
import { redact } from '../secrets/redact.js';

/** Characters of one line kept and logged; the rest is counted and dropped. */
export const MAX_LINE_CHARS = 2000;
/** Lines logged per connector process and window; the rest are counted and dropped. */
export const OUTPUT_LINES_PER_WINDOW = 100;
export const OUTPUT_WINDOW_MS = 10_000;

/**
 * Splits text into lines (`\n`, an `\r` before it removed) and keeps at most `max`
 * characters of the line in progress, however long it grows without a newline.
 */
export class LineReader {
  private buf = '';
  private chars = 0;
  /** Whether the last character taken was `\r`, which a following `\n` drops. */
  private cr = false;

  constructor(
    private readonly max: number,
    private readonly onLine: (line: string, chars: number) => void,
  ) {}

  /** Characters of the unterminated line held in memory (at most `max`). */
  get pending(): number {
    return this.buf.length;
  }

  push(chunk: string): void {
    let start = 0;
    for (;;) {
      const nl = chunk.indexOf('\n', start);
      if (nl === -1) {
        this.take(chunk.slice(start));
        return;
      }
      this.take(chunk.slice(start, nl));
      this.flush();
      start = nl + 1;
    }
  }

  /** Emits the unterminated last line, if any. */
  end(): void {
    if (this.chars > 0) {
      this.flush();
    }
  }

  private take(part: string): void {
    if (part.length > 0) {
      this.cr = part.endsWith('\r');
    }
    this.chars += part.length;
    if (this.buf.length < this.max) {
      this.buf += part.slice(0, this.max - this.buf.length);
    }
  }

  private flush(): void {
    let line = this.buf;
    let chars = this.chars;
    if (this.cr) {
      chars--;
      line = line.slice(0, chars); // the `\r` is kept only when the line fit
    }
    this.buf = '';
    this.chars = 0;
    this.cr = false;
    this.onLine(line, chars);
  }
}

export interface OutputLimiterOptions {
  lines?: number;
  windowMs?: number;
  clock?: () => number;
  /** Called for every line dropped by the rate limit (a metric). */
  onDrop?: (lines: number) => void;
}

/**
 * A fixed-window line budget, shared by every stream of one process. Lines past the
 * budget are counted; the count is logged once at `warn` as `connector.output_dropped`
 * before the next line that fits, at the end of the window, or when a stream ends.
 */
export class OutputLimiter {
  private readonly lines: number;
  private readonly windowMs: number;
  private readonly clock: () => number;
  private readonly onDrop: ((lines: number) => void) | undefined;
  private windowStart = -Infinity;
  private used = 0;
  private dropped = 0;
  private timer: NodeJS.Timeout | undefined;

  constructor(opts: OutputLimiterOptions = {}) {
    this.lines = opts.lines ?? OUTPUT_LINES_PER_WINDOW;
    this.windowMs = opts.windowMs ?? OUTPUT_WINDOW_MS;
    this.clock = opts.clock ?? Date.now;
    this.onDrop = opts.onDrop;
  }

  /** True when the line may be logged; reports earlier drops to `log` first. */
  allow(log: Logger): boolean {
    const now = this.clock();
    if (now - this.windowStart >= this.windowMs) {
      this.windowStart = now;
      this.used = 0;
    }
    if (this.used >= this.lines) {
      this.dropped++;
      this.onDrop?.(1);
      // Reported with the next line that fits, or at the end of the window if none comes.
      this.timer ??= setTimeout(
        () => {
          this.report(log);
        },
        Math.max(0, this.windowStart + this.windowMs - now),
      ).unref();
      return false;
    }
    this.report(log);
    this.used++;
    return true;
  }

  /** Logs the lines dropped since the last report, if any. */
  report(log: Logger): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.dropped > 0) {
      log.warn('connector.output_dropped', {
        lines: this.dropped,
        limit: this.lines,
        window_ms: this.windowMs,
      });
      this.dropped = 0;
    }
  }
}

/** Characters of a program's last stderr lines that its start error carries (#358). */
export const START_ERROR_TAIL_CHARS = 300;

const CUT = '…';

/**
 * The last lines `pipeLines` logged from one stream, for the error of a connector that
 * died before it completed `initialize`: `oa connector list` and the API show it, so it
 * holds only what the log showed (each line cut at `MAX_LINE_CHARS`, the rate limit
 * applied), never blank lines, and `text` replaces secret and environment values before
 * it cuts the result to `START_ERROR_TAIL_CHARS`.
 */
export class LastLines {
  private lines: string[] = [];
  private chars = 0;
  private ended = false;
  private readonly waiters: (() => void)[] = [];

  push(line: string): void {
    if (line.trim() === '') {
      return;
    }
    this.lines.push(line);
    this.chars += line.length;
    // Whole lines are dropped, so a value is never cut in two before `text` redacts it.
    for (;;) {
      const first = this.lines[0];
      if (
        first === undefined ||
        this.lines.length === 1 ||
        this.chars - first.length < START_ERROR_TAIL_CHARS
      ) {
        break;
      }
      this.lines.shift();
      this.chars -= first.length;
    }
  }

  /** The stream has ended: nothing more will come. */
  end(): void {
    this.ended = true;
    for (const w of this.waiters.splice(0)) {
      w();
    }
  }

  /** Resolves once the stream has ended, or after `ms`, whichever comes first. */
  async settled(ms: number): Promise<void> {
    if (this.ended) {
      return;
    }
    const ac = new AbortController();
    await Promise.race([
      new Promise<void>((resolve) => this.waiters.push(resolve)),
      sleep(ms, undefined, { signal: ac.signal, ref: false }).catch(() => undefined),
    ]);
    ac.abort();
  }

  /** Characters held (a test seam for the memory bound). */
  heldChars(): number {
    return this.chars;
  }

  /**
   * The lines joined with ` | `, each `[value, replacement]` of `redactions` replaced, then
   * the last `START_ERROR_TAIL_CHARS` characters; `undefined` when there is none.
   */
  text(redactions: readonly (readonly [string, string])[]): string | undefined {
    if (this.lines.length === 0) {
      return undefined;
    }
    const text = this.lines.map((l) => redact(l, redactions).trim()).join(' | ');
    return text.length <= START_ERROR_TAIL_CHARS
      ? text
      : CUT + text.slice(-(START_ERROR_TAIL_CHARS - CUT.length));
  }
}

/**
 * Logs each line of a child's stream as `connector.output`, through `limiter` (one per
 * process, so its streams share the budget), and hands each logged line to `tail` when
 * given. Resolves when the stream has ended.
 */
export function pipeLines(
  stream: NodeJS.ReadableStream | null | undefined,
  name: string,
  log: Logger,
  limiter: OutputLimiter = new OutputLimiter(),
  tail?: LastLines,
): Promise<void> {
  if (stream === null || stream === undefined) {
    tail?.end();
    return Promise.resolve();
  }
  const decoder = new StringDecoder('utf8');
  const reader = new LineReader(MAX_LINE_CHARS, (line, chars) => {
    if (!limiter.allow(log)) {
      return;
    }
    log.info('connector.output', {
      stream: name,
      line,
      ...(chars > line.length ? { truncated: true, chars } : {}),
    });
    tail?.push(line);
  });
  return new Promise((resolve) => {
    let finished = false;
    const finish = (): void => {
      if (finished) {
        return;
      }
      finished = true;
      reader.push(decoder.end());
      reader.end();
      limiter.report(log);
      tail?.end();
      resolve();
    };
    stream.on('data', (chunk: Buffer | string) => {
      reader.push(typeof chunk === 'string' ? chunk : decoder.write(chunk));
    });
    stream.once('end', finish);
    stream.once('close', finish);
    stream.once('error', () => undefined);
  });
}
