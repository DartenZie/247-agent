#!/usr/bin/env node
/**
 * `247-agent-core --config /etc/247-agent/agent.yaml` (docs/internal/packaging.md).
 * SIGTERM/SIGINT stop the daemon, a second one ends it at once (exit 128 + the signal's
 * number); SIGHUP reloads agent.yaml, the connector manifests and
 * the tasks files. Logs are JSON lines on stdout for journald. Under a `Type=notify` unit
 * it reports readiness, liveness and shutdown to systemd (`systemd.ts`).
 */
import { constants } from 'node:os';
import { parseArgs } from 'node:util';

import { LOG_LEVELS } from './config/agent.js';
import { parseDuration } from './config/duration.js';
import { startDaemon, type Daemon } from './daemon.js';
import { captureDependencyConsole } from './dependency-console.js';
import { errorMessage } from './errors.js';
import { findHome, homeEnv } from './home.js';
import { createLogger, type Logger, type LogLevel } from './log.js';
import { listenForReload } from './reload-signal.js';
import { systemdNotifier } from './systemd.js';
import { VERSION } from './version.js';

const USAGE = `usage: 247-agent-core [--config <agent.yaml>] [--log-level <level>]

options:
  -c, --config <file>   agent config (default: /etc/247-agent/agent.yaml)
      --log-level <l>   debug | info | warn | error (default: log.level from the config)
  -h, --help
  -V, --version
`;

/** How long a stop after an uncaught error may take before the process exits anyway. */
const CRASH_STOP_DEADLINE_MS = 10_000;
/** How long a stop may take after `shutdown.grace` (aborted runs settling, connectors stopping). */
const STOP_DEADLINE_MARGIN_MS = 10_000;

function isLogLevel(v: string): v is LogLevel {
  return (LOG_LEVELS as readonly string[]).includes(v);
}

/** A logger that writes through whichever logger `target` returns at the time. */
function forwardTo(target: () => Logger): Logger {
  return {
    debug: (msg, fields) => {
      target().debug(msg, fields);
    },
    info: (msg, fields) => {
      target().info(msg, fields);
    },
    warn: (msg, fields) => {
      target().warn(msg, fields);
    },
    error: (msg, fields) => {
      target().error(msg, fields);
    },
    child: (fields) => target().child(fields),
  };
}

async function main(argv: string[]): Promise<number> {
  let values: { config: string; 'log-level'?: string; help: boolean; version: boolean };
  try {
    values = parseArgs({
      args: argv,
      options: {
        config: { type: 'string', short: 'c', default: '/etc/247-agent/agent.yaml' },
        'log-level': { type: 'string' },
        help: { type: 'boolean', short: 'h', default: false },
        version: { type: 'boolean', short: 'V', default: false },
      },
    }).values;
  } catch (err) {
    process.stderr.write(`${errorMessage(err)}\n${USAGE}`);
    return 2;
  }
  if (values.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (values.version) {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  const level = values['log-level'];
  if (level !== undefined && !isLogLevel(level)) {
    process.stderr.write(`unknown log level "${level}"\n${USAGE}`);
    return 2;
  }

  // Make the install self-referential before anything is spawned: connectors named in
  // manifests (`247-agent-connector-email`) and `node` resolve to this install's copies.
  const home = findHome(process.env, process.argv[1]);
  if (home !== undefined) {
    Object.assign(process.env, homeEnv(home, process.env));
  }

  // Before the daemon reads the environment, so no child inherits NOTIFY_SOCKET.
  const early = createLogger({ level: level ?? 'info' });
  // Until the daemon is up there is only `early`; then the daemon's logger, whose level
  // follows a reload of `log.level`.
  let current: Logger = early;
  // The daemon never writes through `console`: what a dependency prints there (the ACP SDK
  // quoting an agent's malformed message) becomes a `dependency.console` line, without the
  // further arguments that carry the words (#375).
  captureDependencyConsole({ log: forwardTo(() => current) });
  const systemd = systemdNotifier(process.env, { log: forwardTo(() => current) });
  // Before startup, which can take a while (store, socket, the bwrap probe): a SIGHUP
  // meanwhile would otherwise end the process. It reloads once the daemon is up.
  const hup = listenForReload(process, {
    onDeferred: () => {
      early.info('daemon.signal', { signal: 'SIGHUP', deferred: true });
    },
  });

  let daemon: Daemon;
  try {
    daemon = await startDaemon({
      configFile: values.config,
      ...(level === undefined ? {} : { logLevel: level }),
    });
  } catch (err) {
    hup.cancel();
    process.stderr.write(`247-agent-core: ${errorMessage(err)}\n`);
    return 1;
  }
  // The daemon's own logger, so a reload that changes `log.level` reaches these lines.
  const log = daemon.log;
  current = log;
  log.info('daemon.home', { version: VERSION, home: home ?? null });
  // startDaemon resolves once the config is loaded, the store open and the socket bound.
  systemd.ready();
  systemd.startWatchdog();
  if (systemd.enabled) {
    log.info('systemd.ready', { watchdog_ms: systemd.watchdogMs ?? null });
  }

  return new Promise<number>((resolve) => {
    const shutdown = (signal: string): void => {
      log.info('daemon.signal', { signal });
      systemd.stopping();
      // An upper bound on the stop, so a run or connector that ignores its abort cannot hold
      // the process; systemd's TimeoutStopSec is the outer one.
      const deadline = parseDuration(daemon.config.shutdown.grace) + STOP_DEADLINE_MARGIN_MS;
      setTimeout(() => {
        log.error('daemon.stop_timeout', { after_ms: deadline });
        process.exit(1);
      }, deadline).unref();
      daemon.stop().then(
        () => {
          resolve(0);
        },
        (err: unknown) => {
          log.error('daemon.stop_failed', {
            error: errorMessage(err),
          });
          resolve(1);
        },
      );
    };
    // `on`, not `once`, for the life of the process. signal-exit (`process-group.ts`, and
    // execa while it runs a child) re-raises a signal when it finds itself the only listener
    // left, after SIGKILLing every connector group: with `once`, whether one SIGTERM drained
    // or killed the daemon depended on which listener was added first (#348).
    let stopSignal: NodeJS.Signals | undefined;
    const onStopSignal = (signal: NodeJS.Signals): void => {
      if (stopSignal !== undefined) {
        // A second one: give up the drain and exit as the signal would have, with the exit
        // hooks still SIGKILLing every connector's process group on the way out.
        log.warn('daemon.stop_forced', { signal, first: stopSignal });
        process.exit(128 + constants.signals[signal]);
      }
      stopSignal = signal;
      shutdown(signal);
    };
    process.on('SIGTERM', onStopSignal);
    process.on('SIGINT', onStopSignal);
    hup.start(() => {
      log.info('daemon.signal', { signal: 'SIGHUP' });
      void daemon.reload();
    });
    // After a crash the state is unknown: stop what can be stopped, then exit regardless of
    // what still holds the event loop, so systemd's `Restart=always` brings the daemon back.
    const crash = (kind: string, err: unknown): void => {
      // Also when the stop hangs on a promise that holds no handle and the loop drains.
      process.exitCode = 1;
      log.error('daemon.crashed', {
        kind,
        error: err instanceof Error ? (err.stack ?? err.message) : String(err),
      });
      setTimeout(() => {
        log.error('daemon.stop_timeout', { after_ms: CRASH_STOP_DEADLINE_MS });
        process.exit(1);
      }, CRASH_STOP_DEADLINE_MS).unref();
      // No grace window: the state is unknown, and the deadline above is shorter.
      void daemon.stop({ grace: false }).finally(() => {
        process.exit(1);
      });
    };
    process.once('uncaughtException', (err) => {
      crash('uncaughtException', err);
    });
    process.once('unhandledRejection', (err) => {
      crash('unhandledRejection', err);
    });
  });
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    process.stderr.write(`247-agent-core: ${errorMessage(err)}\n`);
    process.exitCode = 1;
  },
);
