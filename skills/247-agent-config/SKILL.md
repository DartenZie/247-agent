---
name: 247-agent-config
description: "Set up and change the global configuration and deployment of a 247-agent daemon, meaning `agent.yaml` (db, socket, tasks and connectors paths, workers, log level, defaults for timeout/retry/llm/agent, budgets, retention, limits), the secrets backend (`env`, `file`, `systemd-credentials`) and how secret names are resolved, the `/etc/247-agent` layout, the systemd unit with `LoadCredential=`, hardening, and installing or upgrading the daemon on a Linux server. Use it whenever the user mentions agent.yaml, secrets, credentials, API keys, systemd, deployment, install, production, `/etc/247-agent`, `/var/lib/247-agent`, daily budget, retention, or a new environment (dev, staging, server), and to review or approve a configuration change by comparing two configurations (`oa diff`). Also use it for self-configuration: an agent that must write or adjust its own daemon config follows this skill."
---

# 247-agent global config and deployment

One `agent.yaml` per daemon. It points at the tasks files and connector manifests,
chooses where the SQLite database and the Unix socket live, sets defaults and caps, and
names the secrets backend. Everything else lives in the tasks files
(`247-agent-tasks` skill) and manifests (`247-agent-connectors` skill).

## `agent.yaml`

```yaml
db: /var/lib/247-agent/state.db
socket: /run/247-agent/core.sock
tasks: [tasks.yaml, tasks.d]        # files and/or directories of *.yaml, merged
connectors: connectors.d            # manifest files, directories, or inline manifests
workers: 4                          # runs executing at once, globally
log: { level: info }                # debug | info | warn | error
limits: { max_event_depth: 32, max_runs_per_chain: 1000 }   # loop guards on causal chains
defaults:
  timeout: 15m                      # per attempt, for tasks without their own
  retry: { attempts: 3, backoff: exponential, base: 30s, max: 1h }
  sandbox: none                     # bwrap: shell actions run in bubblewrap unless they say otherwise
  llm:   { provider: anthropic, model: claude-haiku-4-5, max_tokens: 1024 }
  decide: { provider: openrouter }     # model defaults to typesafe/jev-1.13
  agent: { connector: claude, max_tool_calls: 30, budget: { max_usd: 1.0 } }   # agent actions; work_dir defaults to work/ next to db
secrets: { backend: systemd-credentials }
budgets: { daily_usd: 10 }          # global cap per UTC day on model spend
retention: { events: 90d, runs: 90d, workspaces: 7d, interval: 1h }   # + ledger (defaults to runs), conversations (never); `never` keeps a kind forever
```

Relative `db`, `socket`, `tasks` and `connectors` paths resolve against the directory
of `agent.yaml`. Every key has a default (`references/agent-yaml.md`), so a minimal
dev file is three lines. Task names must be unique across all tasks files, connector
names across all manifests. `docs/examples/agent.yaml` is the annotated reference.

## Workflow for a new environment

1. **Choose the layout.** Production: `/etc/247-agent` for config (in git),
   `/var/lib/247-agent` for `state.db`, `repos/` and `work/`, `/run/247-agent/core.sock`.
   Development: one scratch directory with short paths (`docs/examples/hello-world/`
   shows a complete one under `/tmp/247-agent`).
2. **Write `agent.yaml`** with only the keys that differ from the defaults, plus the
   secrets backend.
3. **Provide secrets by name**, never by value in config (`references/secrets.md`).
   Collect every `${secrets.<name>}` used in tasks and manifests:

   ```
   grep -rhoE 'secrets\.[a-z0-9_]+' tasks*.yaml tasks.d connectors.d agent.yaml | sort -u
   ```

   and make sure the backend has each one. A missing secret fails the run that needs it,
   without retry, at run time, not at validate time.
4. **Validate the whole tree** from the top: `oa validate agent.yaml` follows every
   tasks file and manifest it names.
5. **Install the service** (`references/systemd.md`), `systemctl enable --now 247-agent`,
   then `journalctl -u 247-agent -o cat | jq` to watch the JSON logs.
6. **Smoke test** with `oa run <task> --wait` from the `247-agent-operate` skill.

## Changing a running daemon

| change | how it takes effect |
|---|---|
| tasks files, connector manifests, `agent.yaml` | `oa reload` or `systemctl reload 247-agent` (SIGHUP): all three re-read and applied together; running runs finish under the old config; if any file is invalid nothing changes (`oa reload` prints the issues, exit 1). Connectors whose manifest changed are respawned, new ones spawned, removed ones stopped |
| `db`, `socket`, `secrets` in `agent.yaml` | restart the service (`oa reload` reports them as `restart required`) |
| secrets (`file` backend) | re-read on every resolve for actions and pollers; `oa connector restart <name>` for a connector that holds the old value |
| secrets (`env`, `systemd-credentials`) | restart the service (systemd re-loads credentials at start) |

Run `oa validate agent.yaml` before any reload or restart; CI should run it on the
config repo. To show a person what a change does before they approve it, run
`oa diff <current dir> <changed dir>` (each an `agent.yaml` or its directory; no daemon
needed): widened permissions first (tasks chat may now start, also through an old
pattern; events and what they reach; agent allowlists; sandboxes and caps loosened, also
through `defaults`; secrets newly referenced), then every other change. It never prints
a secret value and never reads the secrets file. Keep the paths in `agent.yaml` relative
to its directory: a tasks file or manifest outside the compared directory makes it exit 1.
Exit 0 compared, 1 a tree invalid, 2 usage; `--json` for a program, `--max-chars <n>` for a
chat message (`docs/reference/cli.md`).

## Self-configuration rules

When an agent edits the daemon's own configuration:

- Never write a secret value anywhere: not in YAML, not in a log, not in an event. Add
  the secret by name and tell the human which backend entry to create.
- Prefer adding a tasks file under `tasks.d/` over editing an existing one; the loader
  merges them and uniqueness is checked.
- Keep `docs/examples/*.yaml` and `docs/examples/connectors.d/*.yaml` valid if the
  repo's examples are touched.
- Validate, then reload. Never restart while an `agent` run is in flight unless the
  human asked: a run that does not finish within `shutdown.grace` is aborted and starts
  its attempt again from a fresh worktree.
- Budgets and caps go down easily and up only with the human's say-so.
- Describe your change to the human with `oa diff` output, not your own summary of it:
  the human approves what the code computed.

Source of truth: `docs/reference/agent-yaml.md`, `docs/operations/production.md`,
`docs/internal/config.md`, `docs/internal/security.md`; `packages/core/src/config/agent.ts`.
