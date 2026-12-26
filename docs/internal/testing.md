# Testing

The ladder from a unit test to a real agent on a real server, and how to climb it.
Open this when writing or changing a test, a fixture or a smoke rig, and before
reporting any change: the `verify` skill (`.claude/skills/verify/`) picks the rungs a
diff needs from this ladder.

## Rungs

| Rung | Command | Proves |
|---|---|---|
| baseline | `npm run build && npm run lint && npm test && node packages/cli/dist/main.js validate docs/examples/*.yaml docs/examples/connectors.d/*.yaml && node scripts/check-docs.mjs` | types, style, unit and integration tests on fakes, the examples, the docs |
| daemon | a scratch daemon, `oa run`, `oa emit`, `oa runs show`, `oa runs logs` | the change on the real binary: wiring, API, CLI output, reload |
| linux | `npm run test:linux` | the suite on Debian 13 with real bubblewrap (`OA_REQUIRE_BWRAP=1` fails the bwrap tests instead of skipping them) |
| linux-systemd | `npm run test:linux -- --systemd=always` | also the release tree, the `.deb`, the unit, `oa run hello --wait`, purge |
| connectors | `npm run smoke:connectors [-- <name>…]` | chat, email, ftp and webhook against real servers in podman |
| acp | `npm run smoke:acp -- <agent>` | the `agent` action on a real agent program |
| ci | push the branch | the workflow itself, or Linux when no container engine works |

The smoke rigs run from a checkout at any path, a worktree under `.claude/worktrees/`
included: the daemon's socket and every other socket a run makes go to a short directory
of the run's own under `$TMPDIR` (`socketDir` in `test/smoke/lib.mjs`), never under the
checkout, whose path can overrun the 103-byte limit for a Unix socket path on macOS.

Every rig ends with one line, `RESULT: PASS|FAIL|ERROR …`, and shares the exit codes
in `test/smoke/lib.mjs`: 0 passed, 1 a check failed, 2 the rig could not start, 3 the
environment (no engine, or every failure was a provider outage), 130 interrupted. A
check that throws is a FAIL, never a 2.

## Lint

`npm run lint` is `scripts/check-secrets.mjs`, ESLint, Prettier, then `scripts/lint-shell.sh`: shellcheck on the shell
scripts in `scripts/`, `packaging/scripts/` and `bin/`, and actionlint on
`.github/workflows/`, which passes every `run:` step to shellcheck. Without shellcheck or
actionlint on `PATH`, the script skips that tool with a note and the lint still passes.
CI installs pinned releases of both and sets `OA_REQUIRE_LINT_TOOLS=1`, so a missing
tool fails there. Before you push a change to a shell script or a workflow, install them
(`brew install shellcheck actionlint`) and run `npm run lint:shell`. `packaging.md`
("CI") lists the versions and the rule for a finding.

`scripts/check-secrets.mjs` (`npm run lint:secrets`) fails on a value in the full format of
a provider's credential, in every file git tracks or would add, Markdown and `docs/`
included. It prints the file, the line and the kind, never the value. It has no allowlist:
GitHub's scanner raises an alert for a provider's sample token too. A test that needs the
format builds the value at run time (`` `ghp_${'x'.repeat(36)}` ``), and a doc writes a
placeholder (`<bot token>`). CI runs it after the push, which is too late in a public
repository, so run it before every commit. It knows only the formats in its `FORMATS`
list: a password or a key without a fixed format passes, so read the diff as well. Add the
format when a connector or a provider adapter brings a new kind of credential. If a real
credential was pushed, revoke it first; removing it from the tree or the history does not
make it safe.

## Unit and integration tests

Vitest, `*.test.ts` next to the code, in `packages/**` and `connectors/**`. They never
touch the network or a real model: connector tests inject a fake `fetch` or a fake
server library, adapter tests drive the real SDK through `recordingFetch()` from
`packages/core/src/llm/testing.ts`, and runner tests use `fakeLlmPort` and
`fakeProviderFactory()` from the same place. Tests in other packages reach the core's
sources, not its `dist/` (`vitest.config.js`). Each connector with ops has a `tools.test.ts`
that lists its registered tools over an in-memory MCP transport (`listTools` from
`@247-agent/connector-sdk/testing`) and compares the names with the `ops` of its example
manifest in `docs/examples/connectors.d/`, so a renamed or removed op fails until the
manifest follows.

`npm run test:coverage` runs the same suite with the v8 coverage provider, a dev
dependency, and writes the report to `coverage/`. The `coverage` block of
`vitest.config.js` says what it measures. CI does not run coverage or enforce a
threshold. The report is for finding gaps, and a threshold would fail a refactor that
moves code without losing a test. The config records this decision. A threshold goes
in its `coverage.thresholds`.

A test that needs a directory makes its own with `mkdtempSync` and deletes it in
`afterEach`, also when the test or its setup fails. It never writes into a fixed path
that another test file or a parallel run can share, such as the supervisor's default
agent `work_dir` under `tmpdir()`: pass `agents.workDir` instead. The ftp connector's
tests use `tempDir()` and `removeTempDirs()` from `connectors/ftp/src/test-helpers.ts`.

A test that asserts that nothing happens after a delay does not sleep for real time. It
uses the time seam of the code under test and moves it past the delay: `vi.useFakeTimers()`
for the dispatcher, cron and poller schedules, and a manual `setTimer` (`SetTimer` in
`packages/core/src/clock.ts`) for the supervisor's restart and health timers. Calling
`poll()` directly gives the same result without waiting for a cron tick. A test that waits
for something to happen polls for it (`vi.waitFor`, or an `until` helper) and does not
sleep for a fixed time. The exception is a wait for the operating system, such as a
child process that dies after a burst of output. No timer controls such a wait, so the
test sleeps and says why.

Integration tests (`packages/core/src/integration.test.ts`,
`integration.agent.test.ts`, `core.*.test.ts`, `daemon.test.ts`) start a real daemon on
a temp SQLite file with the fixtures below and drive it through the API: the non-model
path of the website workflow, reload, retention, recovery, the agent runner against the
fake ACP agent. A new integration test follows `integration.test.ts`.

## Fixtures

`packages/core/test/fixtures/` holds programs Node runs straight from TypeScript
source, so a manifest can say `exec: [node, packages/core/test/fixtures/fake-email.ts]`:

| Fixture | What it fakes |
|---|---|
| `fake-email.ts` | the email connector: `fetch_new` from `config.mails`, `mark_read` |
| `fake-ftp.ts` | the ftp connector: the seven ops over an in-memory tree from `config.files` |
| `fake-chat.ts` | the chat connector: `send` records to state, `ask` answers itself after `delay_ms` with a `chat.reply`, `typing` does nothing; `emit_sent: true` adds `chat.sent`, `split_at: <n>` splits with the real splitter, `auto_reply: false` leaves questions open, `fail_send_after_parts: <n>` posts the first n parts of a `send` and then throws, `allowed_chat_ids` and `ref` behave as on the real connector; every call is logged in the `calls` state key (read the file) |
| `fake-stag.ts` | the stag connector: the seven read ops over IS/STAG beans in `config` (`user`, `terms`, `subjects`, `schedule`, `grades`, `works`, `subject_info` by `KIV/SU`, `period`, `now`), flattened by the real `connectors/stag/src/normalize.ts`; a `terms`, `grades` or `works` state key replaces the configured list while the daemon runs; every call is logged in the `calls` state key |
| `fake-mcp.ts` | a generic MCP server with scripted tools (`slow` writes its pid to `mark` once the call is in its handler) |
| `fake-plain.ts` | a connector that only emits |
| `fake-acp.ts` | an ACP agent scripted by markers in the prompt (`[[run: …]]`, `[[edit: …]]`, `[[write: path "text"]]`, `[[result: {…}]]`, `[[cost: …]]`, `[[tools: N]]`, `[[slow: ms]]`, `[[refuse]]`, `[[crash]]`, `[[mcp: …]]`, `[[meta]]` (the `_meta` of `session/new`), `[[look: cmd]]` (an unasked `execute` call, skipped when that `_meta` disallows `Bash`) and more; read the file) |
| `fake-bwrap.ts` | a stand-in `bwrap` that records its argv, for sandbox tests on macOS |

With `FAKE_START_GATE=<file>` in a manifest's `env`, `fake-mcp.ts` and `fake-acp.ts` answer
`initialize` only once that file exists, so a test holds the connector in `starting`
without sleeping, as the daemon-level tests of a run resumed before its connector is up
do.

A fake keeps the real connector's op and event shapes, so a task file tried against
fakes runs unchanged against the real thing. Add a fake next to a new connector
(`howto/add-connector.md`).

## Linux in a container

`scripts/linux-test.sh [--systemd=never|always] [--keep]` lints on the host, then copies
the working tree (tracked and untracked, minus `.gitignore`) into a privileged Debian 13
container with the `.node-version` Node and bubblewrap, and runs `npm ci`, build, test
with `OA_REQUIRE_BWRAP=1` and validate. `--systemd=always` boots systemd in the
container and repeats CI's last steps: the release tree, the `.deb`, install, unit
active, `oa run hello --wait`, a restart that drains a run in flight, a restart under
`KillMode=control-group` that gives a `shell` run and a `connector` op back for the next
start to finish, the daemon under `ProtectKernelTunables=yes` and `RestrictSUIDSGID=yes`
logging `core.sandbox_unavailable` with bubblewrap's message at start and on reload,
purge, then the tarball through `install.sh`, signed with a throwaway key and installed
with `--pubkey` after the installer refused it against the release key. Downloads
are cached in a volume; `--keep` leaves the container to look inside. Without `--keep`
the run removes its container however it ends: passed, a failed step, a `podman exec`
that timed out, or `SIGINT`, `SIGTERM` or `SIGHUP` (exit 130). An `EXIT` trap removes the
container by the name this run gave it (`247-agent-linux-test-<pid>-<random>`), never
another, retries, and prints the `rm -f` to run when the engine does not answer. A run
killed outright (`SIGKILL`) runs no trap, so the container is started with `--rm` and a
main process that ends after 3 hours (`sleep`, or podman's `--timeout` under systemd).
Without systemd, `--init` puts the engine's init in front of `sleep` as PID 1, so the
processes a test orphans are reaped: a killed process left a zombie under `sleep`, and a
test that waits for it to be gone (`kill -0`) timed out. Under systemd, systemd reaps them.
On Apple Silicon it tests linux-arm64. Exit 3 is the
environment (no engine, image or container could not be set up); the usual suspects are
`podman machine start` and disk space.

## The connector smoke rig

`test/smoke/connectors/run.mjs` (`npm run smoke:connectors [-- <name>…] [--keep]`)
starts, per connector, the servers in `connectors/<name>/test/smoke/compose.yaml`
with `podman compose`, waits for their ports, lets the connector's `smoke.mjs` provision
users and rooms, writes a daemon config on the real connector programs, starts the
daemon, calls every op through `oa run` and reads every event back, restarts a
connector, then scans every run record and every file the daemon wrote (the database
with its WAL, the log, the sync trees) for the servers' passwords and tokens. Chat is
Matrix on Synapse (Telegram has no server to run); email is GreenMail with Dovecot as
a STARTTLS proxy; ftp is atmoz/sftp built at a pinned commit, vsftpd FTP and vsftpd
FTPS; webhook needs no server. GitHub, Jira and IS/STAG have no rig: their services
cannot run in a container, so their ops are covered by unit tests against a fake API. One run per
host (a lock in `$TMPDIR`); a killed run's daemon and servers are cleaned up by the
next run. `test/smoke/connectors/README.md` describes each module's checks and the
`rig` API a module uses.

## The ACP smoke rig

`test/smoke/acp/run.mjs` (`npm run smoke:acp -- claude-acp|codex-acp|opencode-acp`)
runs the `agent` action against one pinned real agent program on the user's login (no
API key reaches the agent): its tasks check `done` with gates and a commit, `blocked`
with `missing`, an `mcp_servers` call through the bridge, `model`/`effort`
overrides in the `agent.config` log line, and, for a profile whose manifest has
`session.without`, a task without `execute` asked to run `ls` that ends `done` with no
`execute` call; then a canary secret is sent through a prompt
and the whole database and log are scanned for it and for anything shaped like a key.
Budgets are capped at $0.50 per run and $3 per day of notional ledger cost across the
day's runs. `opencode-acp` is free and needs no login but is flaky; `claude-acp` is what
production uses and the reliable signal; `codex-acp` needs `~/.codex/auth.json`.
`test/smoke/acp/README.md` lists the profiles, the checks and the quirks the rig has
found.

## Docs

`node scripts/check-docs.mjs` checks every relative link and every `yaml` block in the
repository's Markdown, and runs `oa validate` on blocks that are whole tasks files or
manifests and on every example file under `docs/examples/` and `connectors/*/examples/`
(`writing.md`). `npm test` runs it through `packages/core/src/check-docs.test.ts`, so
the baseline rung covers it once `npm run build` has run. Prettier skips Markdown and `docs/`, so lint proves nothing
about them; for a docs change, also run the commands the page states when they are
cheap.

## Reporting

End every report with one line per rung the plan listed: the command, the `RESULT`
line, and for a rung not run, why. "Not verified" is allowed only for the gaps
`plan.mjs` prints, such as the `llm` adapters against a live key, for which no rig
exists.
