/**
 * A stand-in for bubblewrap in tests (`test/fixtures/bin/bwrap` execs it): it reads the
 * argv `buildSandboxArgv` produces, honours what can be honoured without namespaces
 * (`--clearenv`, `--setenv`, `--chdir`) and skips the mounts, records the whole argv as
 * JSON in `$FAKE_BWRAP_LOG` when set, then runs the command after `--` with inherited
 * stdio, forwarding SIGTERM/SIGINT and its exit status. A bind to another path (the
 * network proxy socket, `/dev/null` over a protected file) cannot be mounted, so the
 * command is given the source wherever it names the destination. No isolation happens: it proves the daemon
 * builds and applies the right argv, not that bwrap works.
 *
 * `--json-status-fd` is honoured as bubblewrap 0.12.0 does it: `{ "child-pid": … }` once the
 * command is spawned and `{ "exit-code": … }` when it ends, none of it when the command
 * never starts. With `FAKE_BWRAP_FAIL` in its own environment it plays a sandbox whose
 * setup fails after the clone: the `child-pid` line, then `bwrap: <FAKE_BWRAP_FAIL>` on
 * stderr and exit status 1, without running the command. `FAKE_BWRAP_FAIL=1` says what
 * bwrap says under `ProtectKernelTunables=yes`, without the message being an environment
 * value (a connector's start error replaces those).
 */
import { spawn } from 'node:child_process';
import { appendFileSync, closeSync, writeSync } from 'node:fs';
import { constants } from 'node:os';

/** bwrap options with their arity (arguments after the flag). */
const ARITY: Record<string, number> = {
  '--unshare-pid': 0,
  '--unshare-ipc': 0,
  '--unshare-net': 0,
  '--die-with-parent': 0,
  '--new-session': 0,
  '--clearenv': 0,
  '--ro-bind': 2,
  '--bind': 2,
  '--symlink': 2,
  '--setenv': 2,
  '--proc': 1,
  '--dev': 1,
  '--tmpfs': 1,
  '--chdir': 1,
  '--json-status-fd': 1,
};

const argv = process.argv.slice(2);
let env: Record<string, string> = Object.fromEntries(
  Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined),
);
let cwd: string | undefined;
let statusFd: number | undefined;
/** Destination → source of the binds that move a path. */
const moved = new Map<string, string>();
let i = 0;
while (i < argv.length && argv[i] !== '--') {
  const flag = argv[i] ?? '';
  const arity = ARITY[flag];
  if (arity === undefined) {
    process.stderr.write(`fake-bwrap: unknown option ${flag}\n`);
    process.exit(64);
  }
  const args = argv.slice(i + 1, i + 1 + arity);
  switch (flag) {
    case '--clearenv':
      env = {};
      break;
    case '--setenv':
      env[args[0] ?? ''] = args[1] ?? '';
      break;
    case '--chdir':
      cwd = args[0];
      break;
    case '--json-status-fd':
      statusFd = Number(args[0]);
      break;
    case '--ro-bind':
    case '--bind':
      if (args[0] !== args[1]) {
        moved.set(args[1] ?? '', args[0] ?? '');
      }
      break;
    default:
      break;
  }
  i += 1 + arity;
}
const command = argv.slice(i + 1).map((a) => moved.get(a) ?? a);
if (argv[i] !== '--' || command.length === 0) {
  process.stderr.write('fake-bwrap: no command after --\n');
  process.exit(64);
}
const logFile = process.env.FAKE_BWRAP_LOG;
if (logFile !== undefined && logFile !== '') {
  appendFileSync(logFile, JSON.stringify(argv) + '\n');
}
/** One line of the status channel, as bwrap writes it. */
const status = (record: Record<string, number>): void => {
  if (statusFd !== undefined) {
    writeSync(statusFd, JSON.stringify(record) + '\n');
  }
};
const fail = process.env.FAKE_BWRAP_FAIL;
if (fail !== undefined && fail !== '') {
  status({ 'child-pid': process.pid + 1 });
  const said = fail === '1' ? "Can't mount proc on /proc: Operation not permitted" : fail;
  process.stderr.write(`bwrap: ${said}\n`);
  process.exit(1);
}
const [file, ...rest] = command as [string, ...string[]];
const child = spawn(file, rest, { env, ...(cwd === undefined ? {} : { cwd }), stdio: 'inherit' });
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => {
    child.kill(sig);
  });
}
child.on('spawn', () => {
  status({ 'child-pid': child.pid ?? 0 });
});
child.on('error', (err) => {
  // As bwrap's execvp failure: exit status 1 and no exit-code record.
  process.stderr.write(`bwrap: execvp ${file}: ${err.message}\n`);
  process.exit(1);
});
child.on('exit', (code, signal) => {
  status({ 'exit-code': code ?? 128 + (signal === null ? 0 : constants.signals[signal]) });
  if (statusFd !== undefined) {
    closeSync(statusFd);
  }
  if (signal !== null) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 1);
});
