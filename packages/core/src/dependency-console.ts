/**
 * A dependency's `console` in the daemon process (#375). The daemon writes through its JSON
 * logger only, so any `console` call in it is a dependency speaking: the ACP SDK prints
 * messages an agent sent that it cannot use, with the agent's words in the further
 * arguments; Node prints its process warnings through `console.error`. `captureDependencyConsole`
 * replaces the methods they reach with one that logs `dependency.console`: the method, the
 * first line of the first argument when it is a string, quoted text taken out and cut to
 * `CONSOLE_TEXT_CHARS`, and how many arguments follow, never their content. `main.ts`
 * installs it at start; nothing installs it at import, so `oa` and the tests keep their
 * console. docs/internal/security.md.
 */
import { OUTPUT_LINES_PER_WINDOW, OUTPUT_WINDOW_MS, OutputLimiter } from './connectors/output.js';
import type { Logger, LogFields, LogLevel } from './log.js';

/** Characters of the first argument's first line that are logged. */
export const CONSOLE_TEXT_CHARS = 200;

/**
 * The methods replaced, with the level each is logged at. The others (`trace`, `assert`,
 * `table`, `group`, `count`, `time*`) write through `this.error`, `this.warn` or `this.log`.
 */
const METHODS = {
  error: 'warn',
  warn: 'warn',
  log: 'info',
  info: 'info',
  debug: 'debug',
  dir: 'debug',
} as const satisfies Record<string, LogLevel>;

export type ConsoleMethod = keyof typeof METHODS;
type ConsoleLike = Record<ConsoleMethod, (...args: unknown[]) => void>;

export interface DependencyConsoleOptions {
  log: Logger;
  /** The object whose methods are replaced; the global `console` by default. */
  target?: ConsoleLike;
  /** Entries logged per window; the rest are counted in `dependency.console_dropped`. */
  lines?: number;
  windowMs?: number;
  clock?: () => number;
}

const CUT = '…';
/** A quoted span on one line: what a template string puts between quotes is its content. */
const QUOTED = /"[^"]*"|'[^']*'|`[^`]*`/g;

/**
 * The words of a first argument worth logging: its first line, every quoted span replaced
 * by `…` and the line cut at a quote left open, then at `CONSOLE_TEXT_CHARS`. The calls the
 * daemon's dependencies make put content they interpolate between quotes (a schema path, a
 * format, a tool or model name); the ACP SDK passes an agent's words as further arguments.
 */
export function consoleText(first: string): string {
  const line = (first.split('\n', 1)[0] ?? '').replace(QUOTED, CUT);
  const open = line.search(/["'`]/);
  const words = open === -1 ? line : line.slice(0, open) + CUT;
  return words.length > CONSOLE_TEXT_CHARS ? words.slice(0, CONSOLE_TEXT_CHARS) + CUT : words;
}

/** `log`, but a write that throws is dropped: a logger failure must not reach the caller. */
function quiet(log: Logger): Logger {
  const guard =
    (level: LogLevel) =>
    (msg: string, fields?: LogFields): void => {
      try {
        log[level](msg, fields);
      } catch {
        // nowhere left to say it
      }
    };
  return {
    debug: guard('debug'),
    info: guard('info'),
    warn: guard('warn'),
    error: guard('error'),
    child: (fields) => quiet(log.child(fields)),
  };
}

/**
 * Replaces the `console` methods a dependency reaches with one `dependency.console` log
 * entry per call, rate-limited like connector output (100 per 10 s by default, the rest
 * counted in one `dependency.console_dropped`). Never throws into the caller. Returns the
 * function that puts the original methods back.
 */
export function captureDependencyConsole(opts: DependencyConsoleOptions): () => void {
  const target = opts.target ?? (console as unknown as ConsoleLike);
  const log = quiet(opts.log);
  const limiter = new OutputLimiter({
    lines: opts.lines ?? OUTPUT_LINES_PER_WINDOW,
    windowMs: opts.windowMs ?? OUTPUT_WINDOW_MS,
    ...(opts.clock === undefined ? {} : { clock: opts.clock }),
    dropMessage: 'dependency.console_dropped',
  });
  const saved = Object.keys(METHODS).map((m) => [m, target[m as ConsoleMethod]] as const);
  // A console call made while logging one (a logger that prints) is dropped, not looped.
  let busy = false;
  for (const [method, level] of Object.entries(METHODS) as [ConsoleMethod, LogLevel][]) {
    target[method] = (...args: unknown[]): void => {
      if (busy) {
        return;
      }
      busy = true;
      try {
        if (limiter.allow(log)) {
          const [first] = args;
          log[level]('dependency.console', {
            method,
            text: typeof first === 'string' ? consoleText(first) : null,
            more: Math.max(0, args.length - 1),
          });
        }
      } catch {
        // never into the dependency
      } finally {
        busy = false;
      }
    };
  }
  return () => {
    limiter.report(log);
    for (const [method, fn] of saved) {
      target[method as ConsoleMethod] = fn;
    }
  };
}
