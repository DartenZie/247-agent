import { VERSION } from '@247-agent/core';

import { backup, BACKUP_USAGE } from './commands/backup.js';
import { chat, CHAT_USAGE } from './commands/chat.js';
import { connector, CONNECTOR_USAGE } from './commands/connector.js';
import { cost, COST_USAGE } from './commands/cost.js';
import { diff, DIFF_USAGE } from './commands/diff.js';
import { dryRun, DRY_RUN_USAGE } from './commands/dry-run.js';
import { emit, EMIT_USAGE } from './commands/emit.js';
import { events, EVENTS_USAGE } from './commands/events.js';
import { health, HEALTH_USAGE } from './commands/health.js';
import { metrics, METRICS_USAGE } from './commands/metrics.js';
import { reload, RELOAD_USAGE } from './commands/reload.js';
import { run, RUN_USAGE } from './commands/run.js';
import { runs, RUNS_USAGE } from './commands/runs.js';
import { state, STATE_USAGE } from './commands/state.js';
import { tasks, TASKS_USAGE } from './commands/tasks.js';
import { validate, VALIDATE_USAGE } from './commands/validate.js';
import { EXIT, processIo, UsageError, type Io } from './io.js';

export const USAGE = `usage: oa <command> [args]

commands:
  validate <file>...                 validate tasks files / agent.yaml against the schema
  diff <old> <new>                   compare two configurations: widened permissions first
  run <task> [-p k=v] [--payload f]  queue a run of a task by hand (--wait to block)
  emit <type> [payload.json|-]       inject an event
  dry-run <task> --tasks <f>         run a task offline with stubbed model and connector steps
  runs ls|show <id>|logs <id>        list runs / one run with its cost / its agent transcript
  runs cancel <id>                   end a queued, running or waiting run as cancelled
  tasks ls|pause|resume <name>       list tasks / stop or restart new runs of one
  events tail|show <id>              the newest events (--type, --follow) / one event
  chat ls|show|log|input|compact|reset   chat conversations: list, summary, entries, the
                                     model input of a run, force a compaction, reset the window
  state ls|get|set|rm <ns> [<key>]   read and write the key-value state (chat notes too)
  connector list|restart <name>      show connectors / respawn one (re-resolves its secrets)
  cost [--by task|model|provider|day] [--since 7d]   sum the model-call ledger
  reload                             re-read agent.yaml, manifests and tasks files (like SIGHUP)
  health                             ok, degraded or failing, per check; exit 0 only when ok
  metrics                            print the daemon's Prometheus metrics
  backup <file>                      write a consistent copy of the running database (--force)
  help [command]
  version                            print the version

The daemon socket is --socket, else $OA_CORE_SOCKET, else /run/247-agent/core.sock.
`;

const COMMAND_USAGE: Record<string, string> = {
  validate: VALIDATE_USAGE,
  diff: DIFF_USAGE,
  run: RUN_USAGE,
  emit: EMIT_USAGE,
  'dry-run': DRY_RUN_USAGE,
  runs: RUNS_USAGE,
  tasks: TASKS_USAGE,
  events: EVENTS_USAGE,
  chat: CHAT_USAGE,
  state: STATE_USAGE,
  connector: CONNECTOR_USAGE,
  cost: COST_USAGE,
  reload: RELOAD_USAGE,
  health: HEALTH_USAGE,
  metrics: METRICS_USAGE,
  backup: BACKUP_USAGE,
};

/** True when `--help` or `-h` comes before any `--` separator. */
function asksForHelp(args: string[]): boolean {
  for (const arg of args) {
    if (arg === '--') {
      return false;
    }
    if (arg === '--help' || arg === '-h') {
      return true;
    }
  }
  return false;
}

export async function main(argv: string[], io: Io = processIo): Promise<number> {
  const [command, ...rest] = argv;
  const usage = command === undefined ? undefined : COMMAND_USAGE[command];
  if (usage !== undefined && asksForHelp(rest)) {
    io.out(usage);
    return EXIT.ok;
  }
  try {
    switch (command) {
      case 'validate':
        return validate(rest, io);
      case 'diff':
        return diff(rest, io);
      case 'run':
        return await run(rest, io);
      case 'dry-run':
        return await dryRun(rest, io);
      case 'emit':
        return await emit(rest, io);
      case 'runs':
        return await runs(rest, io);
      case 'tasks':
        return await tasks(rest, io);
      case 'events':
        return await events(rest, io);
      case 'chat':
        return await chat(rest, io);
      case 'state':
        return await state(rest, io);
      case 'connector':
        return await connector(rest, io);
      case 'cost':
        return await cost(rest, io);
      case 'reload':
        return await reload(rest, io);
      case 'health':
        return await health(rest, io);
      case 'metrics':
        return await metrics(rest, io);
      case 'backup':
        return await backup(rest, io);
      case 'version':
      case '--version':
      case '-V':
        io.out(VERSION);
        return EXIT.ok;
      case undefined:
      case 'help':
      case '--help':
      case '-h': {
        const topic = rest[0];
        io.out((topic === undefined ? USAGE : COMMAND_USAGE[topic]) ?? USAGE);
        return command === undefined ? EXIT.usage : EXIT.ok;
      }
      default:
        io.err(`unknown command "${command}"`);
        io.err(USAGE);
        return EXIT.usage;
    }
  } catch (err) {
    if (err instanceof UsageError) {
      io.err(err.message);
      io.err(command === undefined ? USAGE : (COMMAND_USAGE[command] ?? USAGE));
      return EXIT.usage;
    }
    // parseArgs rejects unknown flags with a coded TypeError.
    if (
      err instanceof TypeError &&
      (err as NodeJS.ErrnoException).code?.startsWith('ERR_PARSE_ARGS')
    ) {
      io.err(err.message);
      io.err(command === undefined ? USAGE : (COMMAND_USAGE[command] ?? USAGE));
      return EXIT.usage;
    }
    throw err;
  }
}
