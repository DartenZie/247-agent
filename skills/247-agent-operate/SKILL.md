---
name: 247-agent-operate
description: "Run, inspect and debug a 247-agent daemon and its workflows, locally or on a server. Use it whenever the user wants to start the daemon, validate config, trigger a task by hand (`oa run`), inject an event (`oa emit`), see why a run failed or a task never ran, list runs or events, read or change state (`/v1/state`), tail the JSON logs, test a workflow end to end with fake connectors, reload config (SIGHUP), or asks anything like \"is it running\", \"what happened to X\", \"replay this email\", \"the cron never fires\", \"cannot connect to the socket\". Also use it before and after editing tasks or connectors to prove the change works on a real daemon, and to test a change on Linux from a Mac (`scripts/linux-test.sh`, or CI via `gh run watch` when no container engine is available). In a checkout of the 247-agent repo, a code change is proven before it is reported with the `verify` skill (.claude/skills/verify)."
---

# Operate a 247-agent daemon

Everything the daemon knows is in SQLite and reachable over one Unix socket: events,
runs (status, `event_id` of the input event, result, error, attempt), state, health.
Debugging is therefore always the same loop: reproduce with `oa run`/`oa emit`, read
the run, read the log lines that share its `run_id`, fix, validate, repeat.

## Binaries and paths

| what | in this repo (after `npm run build`) | production |
|---|---|---|
| daemon | `node packages/core/dist/main.js --config <agent.yaml>` (or `npm start -- --config …`) | systemd unit `247-agent`, config `/etc/247-agent/agent.yaml` |
| `oa` | `node packages/cli/dist/main.js` (or `npm run oa -- …`) | `oa` |
| socket | the `socket:` in `agent.yaml`, relative to that file | `/run/247-agent/core.sock` |

`oa` finds the socket from `--socket`, else `$OA_CORE_SOCKET`, else the production
path. Export `OA_CORE_SOCKET` once per shell. Exit codes: 0 ok, 1 daemon or run
failure, 2 usage.

## Commands

```
oa validate <file>...                          # tasks files, manifests, agent.yaml (follows references)
oa diff <old> <new> [--json] [--max-chars n]   # compare two agent.yaml (or their dirs): widened permissions first, no secret values; exit 1 if a tree is invalid
oa run <task> [--event f.json] [--type t] [--correlation id] [--wait] [--json]
oa emit <type> [payload.json|-] [--source s] [--dedup-key k] [--parent evt] [--correlation id] [--json]   # warns when no task would run
oa runs ls [--status s] [--task t] [-n N] [--json]   # newest runs: id, task, status, created, duration, error
oa runs show <id> [--json]                     # trigger event, timings, what a waiting run waits for, ledger rows, result or error; exit 1 if failed
oa runs logs <id> [--follow] [--json]          # the agent transcript (prompt, messages, tool calls, permissions, result)
oa runs cancel <id> [--json]                   # end a queued, running or waiting run as cancelled; publishes task.<name>.cancelled
oa tasks ls [--json]                           # configured tasks: trigger, active or paused, schedule and next fire or types and filter, last run, run counts
oa tasks pause|resume <name> [--json]          # stop or restart new runs of a task; in-flight runs carry on; survives restarts
oa events tail [--type t] [-n N] [--follow] [--json]   # newest events in order; --type takes a trigger pattern
oa events show <id> [--json]                   # the event, the run it started per task, and why each other task did not run
oa chat ls|show <id>|log <id> [--after n] [-n N|--last N] [--json]   # chat conversations: summary, notes, entries (with the answering run)
oa chat input <run> [--call name] [--json]     # what each model call of a chat run was sent (secrets redacted)
oa chat compact|reset <id> [--json]            # summarise at the next turn (keeps keep_recent); start afresh when the assistant is confused (refused while a turn, a waiting one too, holds it)
oa cost [--by task|model|provider|day] [--since 7d] [--json]
oa state ls <ns> | get <ns> <key> | set <ns> <key> <json> | rm <ns> <key> [--json]   # the state KV; a value starting with "-": options first, then -- <value>
oa connector list [--json]                     # state, pid, restarts per connector
oa connector restart <name> [--json]           # kill, re-resolve secrets, respawn; exit 1 if not up after
oa reload [--json]                             # re-read agent.yaml + manifests + tasks, all or nothing; exit 1 when refused
oa health [--json]                             # ok | degraded | failing per check (dispatcher, database, connectors); exit 0 only when ok
oa metrics                                     # GET /metrics (Prometheus text)
oa backup /backup/state.db                     # consistent copy of the running database
```

`oa run` bypasses filters and cron overlap and gives the action `--event` as its
trigger event, so it tests the action and `emit`. `oa emit` goes through the trigger
and filter, so it tests the routing too. `--wait` prints the result and exits 1 on
failure.

To see what happened to a run: `oa runs ls --status failed`, then `oa runs show <id>`
for the error, cost and trigger event, and `oa runs logs <id>` for an agent run's
transcript (what it was asked, said, ran, and which permissions were refused).
`oa events tail --type 'task.*.failed' --follow` watches failures live.

A `chat` assistant's remembered notes are state in `chat_notes_<conversation id>`; the
id is `conversation.id` in the result of any turn of the chat task (`oa runs show`).
`oa state ls chat_notes_3` lists them, `oa state rm chat_notes_3 <key>` deletes a wrong one.

The API has more than the CLI exposes; use `scripts/oa-api.mjs` (Node, no
dependencies) or `curl --unix-socket`. Endpoints in `references/api.md`.

```
node skills/247-agent-operate/scripts/oa-api.mjs health
node skills/247-agent-operate/scripts/oa-api.mjs runs --status failed --limit 10
node skills/247-agent-operate/scripts/oa-api.mjs run <run_id>
node skills/247-agent-operate/scripts/oa-api.mjs event <event_id>
node skills/247-agent-operate/scripts/oa-api.mjs state email [last_uid]
node skills/247-agent-operate/scripts/oa-api.mjs state email last_uid --set '42'
node skills/247-agent-operate/scripts/oa-api.mjs GET '/v1/runs?task=fetch_email&limit=5'
```

## Local run in five steps

1. Build: `npm install && npm run build`.
2. Config in a scratch dir with short paths (a socket path may be at most 103 bytes on macOS, 107 on Linux):
   `docs/examples/hello-world/agent.yaml` is a ready-made one under `/tmp/247-agent`.
3. `oa validate <agent.yaml>`.
4. Start in the foreground: `node packages/core/dist/main.js --config <agent.yaml>`.
   Logs are JSON lines on stdout; add `--log-level debug` when hunting.
5. In another shell: `export OA_CORE_SOCKET=<socket>`; `oa run <task> --wait`.

To test one task without a daemon, a model or the network, use `oa dry-run <task>
--tasks <file> --event <event.json> --stubs <stubs.yaml>` (`docs/reference/cli.md`): stubs
answer its model, connector and wait steps, and it prints the result, the emitted events
and the state updates without applying them.

To exercise a whole workflow without a model or the network, replace the connectors
with the fakes in `packages/core/test/fixtures/` (inline manifests with
`exec: [node, …/fake-email.ts]`) and the `llm`/`decide`/`agent` tasks with `shell` stand-ins
that emit the same events. `packages/core/src/integration.test.ts` is a complete
example of both and is the pattern for a new integration test.

## Reading a failure

1. `oa-api.mjs runs --status failed` → pick the run, note `run_id`, `task`, `error`,
   `attempt`, `event_id`.
2. `oa-api.mjs run <run_id>` → the result/error in full and the `event_id`.
   `oa-api.mjs event <event_id>` (`GET /v1/events/{event_id}`) → the input event.
   `oa runs show <run_id>` does both.
3. Log lines: `grep '<run_id>'` on the daemon output, or on a server
   `journalctl -u 247-agent -o cat | grep <run_id>`. Every line about a run carries
   `run_id`, `task`, `correlation_id`; `correlation_id` links every task the same
   real-world event triggered.
4. Reproduce: save the input event's `{type, payload}` to a file and
   `oa run <task> --event f.json --wait`.

`references/troubleshooting.md` maps the common errors to their causes.

## Signals and lifecycle

| Signal | Effect |
|---|---|
| `SIGHUP` (`systemctl reload 247-agent`) or `oa reload` | Re-reads agent.yaml, the manifests and the tasks files and applies them together; running runs finish under the old config; if any file is invalid nothing changes (one error line per issue with `file`, `path`, `issue`, plus `task` and `line` in a tasks file: `daemon.reload_invalid` for agent.yaml or a manifest, `core.config_invalid` for the tasks files and cross-checks; `oa reload` prints the same issues). Connectors whose manifest changed are respawned. `db`, `socket`, `secrets` still need a restart (`daemon.reload_needs_restart`). |
| `oa connector restart <name>` | Respawns one connector with freshly resolved secrets; the daemon and the other connectors keep running. Refused (409) for a built-in poller. |
| `SIGTERM`/`SIGINT` (`systemctl stop`/`restart`) | Stops the daemon: no new run starts, runs in flight get `shutdown.grace` (30 s) to finish, the rest are aborted and given back (`run.abandoned`): they run the same attempt again on the next start. The unit's `KillMode=mixed` keeps their commands and connectors alive meanwhile; `systemctl kill` without `--kill-whom=main` signals every process, which cuts those runs off: they are given back too, with one `executor.children_killed` warning (a command counts only when SIGTERM or SIGINT killed it; a connector that exits during the stop always counts, so the warning can also come under `KillMode=mixed`). A second signal forces the exit (`daemon.stop_forced`, exit 143 for SIGTERM, 130 for SIGINT); its runs in flight keep their attempt counted, as when the daemon is killed outright. |

After an internal error (`daemon.crashed`) the daemon aborts the runs in flight at once
and gives them back as a stop does, unless that stop takes over 10 s. After the daemon is
killed outright (SIGKILL, the OOM killer, a power cut) or that stop runs out, a run that
was `running` is re-queued if `retry.attempts` allows, else failed as interrupted; `waiting` runs stay waiting and resume when their event arrives. A
stale socket file from a dead daemon is replaced; a live one refuses the start.

## After a change

Run this before saying a config change is done:

```
oa validate <changed files> docs/examples/*.yaml docs/examples/connectors.d/*.yaml
```

For code changes: `npm run build && npm test && npm run lint`.

### On Linux, from a Mac

On macOS the tests that need a real bubblewrap (`sandbox: bwrap` in `shell.test.ts`, the
net-proxy sandbox test) are skipped, and systemd and the `.deb` are not there at all. For
a change to sandboxing, packaging, the unit, install scripts or anything Linux-only, run
the checkout in a Debian 13 container (Docker or Podman; the working tree is copied in,
uncommitted changes included):

```
scripts/linux-test.sh                    # lint on the host; npm ci, build, test, validate in the container, with bwrap
scripts/linux-test.sh --systemd=always   # also: release tree, .deb, install, `oa run hello --wait`
scripts/linux-test.sh --keep             # leave the container running to look inside
```

Without `--keep` the run removes its own container however it ends, a failed step, a
timeout or a signal included. The last line is `RESULT: PASS`, `RESULT: FAIL <step>` or
`RESULT: ERROR <reason>`. Exit 0 passed, 1 a step failed (a regression), 2 usage, 3 the
environment: no container engine (Docker not running, no podman machine), or the image,
container or systemd could not be set up, or a step was killed with SIGKILL (the OOM
killer of a small podman machine: stop other containers, free its disk; or its
`podman exec` was killed, as by a timeout), 130 interrupted. The tests run with `OA_REQUIRE_BWRAP=1`, so a bwrap that does not work
fails them instead of skipping them. Run it alone, not next to the smoke rigs. On 3, CI is
the Linux run (it installs bubblewrap and does the same steps on ubuntu-latest):

1. Commit on a branch, never `main`. Pushing publishes the code: do it only when the
   user has asked for it or agrees.
2. `git push -u origin HEAD`. With an open PR for the branch the push starts CI; without
   one, `gh pr create --draft`. (`gh workflow run ci.yml --ref <branch>` works only once a
   `ci.yml` with `workflow_dispatch` is on `main`.)
3. Find the run for this commit: `gh run list --workflow ci.yml --branch <branch> -L 3
   --json databaseId,headSha,status`, the one whose `headSha` is `git rev-parse HEAD`
   (it can take a few seconds to appear).
4. `gh run watch <id> --exit-status` (exit status is the run's).
5. On failure: `gh run view <id> --log-failed`, fix, commit, push, and watch the new run.

Source of truth: `docs/reference/cli.md`, `docs/reference/api.md`, `docs/operations/`,
`docs/internal/architecture.md`, `docs/internal/testing.md`.
