# Deployment on Linux with systemd

## Layout

```
/opt/247-agent/                  # the unpacked release tarball: bin/, lib/, node/, node_modules/, share/
/etc/247-agent/
  agent.yaml
  tasks.d/*.yaml
  connectors.d/*.yaml
  prompts/*.md                   # system prompts for llm/agent tasks (cached, versioned)
  schemas/*.json                 # RESULT.json schemas
/var/lib/247-agent/
  state.db                       # SQLite, WAL
  repos/                         # base checkouts for agent worktrees
  work/<run_id>/                 # per-run worktrees, GC'd by retention
/run/247-agent/core.sock
/etc/credstore/<secret>          # one file per secret, root:root 0600
```

Keep `/etc/247-agent` in git and run `oa validate agent.yaml` in CI and before every
deploy.

## Unit

Shipped as `/opt/247-agent/share/systemd/247-agent.service` (`packaging/247-agent.service`
in the repository). Secrets are added in a drop-in (`systemctl edit 247-agent`), one
`LoadCredential=<name>:/etc/credstore/<name>` per secret the tasks and manifests use,
so the shipped unit never references files that may not exist.

```ini
# /etc/systemd/system/247-agent.service
[Unit]
Description=247-agent core
Documentation=file:///opt/247-agent/share/doc/operations/production.md https://github.com/DartenZie/247-agent/blob/main/docs/operations/production.md
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=600
StartLimitBurst=5

[Service]
Type=notify
NotifyAccess=all
User=247-agent
Group=247-agent
ExecStart=/opt/247-agent/bin/247-agent-core --config /etc/247-agent/agent.yaml
ExecReload=/bin/sh -c 'kill -HUP "$MAINPID"'
Restart=always
RestartSec=5
TimeoutStartSec=300
TimeoutStopSec=90
KillMode=mixed
WatchdogSec=60
RuntimeDirectory=247-agent
StateDirectory=247-agent
StateDirectoryMode=0750
ProtectSystem=strict
ReadWritePaths=/var/lib/247-agent
PrivateTmp=yes
NoNewPrivileges=yes

[Install]
WantedBy=multi-user.target
```

`Type=notify`: `systemctl start` returns once the daemon has loaded its config, opened
the database and bound its socket, and fails if it cannot. The daemon notifies through a
`systemd-notify` child, hence `NotifyAccess=all`. `WatchdogSec=60`: a daemon whose event
loop stops for a minute is killed (`Watchdog timeout` in the journal) and restarted.
`TimeoutStopSec` stays above `shutdown.grace` plus 10 seconds. `KillMode=mixed`: a stop
or restart sends SIGTERM to the daemon alone, so the shell commands and connectors of
runs in flight keep working while it drains; systemd SIGKILLs what is left once the
daemon has exited. Without it (systemd's default `control-group`) every process gets
SIGTERM at once and the runs in flight are cut off (given back, to run again after the
next start, with an `executor.children_killed` warning); `systemctl show -p KillMode --value
247-agent` must print `mixed`, and `share/check-service.sh` warns otherwise.
`systemctl kill 247-agent` signals every process unless given `--kill-whom=main`.
`StartLimitIntervalSec=600` and `StartLimitBurst=5`: a sixth start within ten minutes
is refused and the unit stays `failed`; `systemctl reset-failed 247-agent` clears it.

With `secrets: { backend: systemd-credentials }` each `LoadCredential=` name is a
secret of the same name. `RuntimeDirectory` creates `/run/247-agent` for the socket;
`StateDirectory` creates `/var/lib/247-agent`, and `StateDirectoryMode=0750` keeps
other local users out of it. Add `ReadWritePaths` for any other
directory a `shell` task writes to (a site checkout, for example).

## Install and upgrade

On Debian, Ubuntu or Fedora the package is the normal path; installing a newer file
upgrades, `apt remove` keeps config, state, drop-ins and the user, `apt purge` removes
them:

```
apt install ./247-agent_<version>-1_amd64.deb      # dnf install ./247-agent-<version>-1.x86_64.rpm
```

Elsewhere the installer script does the same things from the tarball; run it again to
upgrade (never mix the two on one machine, both own /opt/247-agent):

```
curl -fsSL https://raw.githubusercontent.com/DartenZie/247-agent/main/scripts/install.sh | sh
curl -fsSL https://raw.githubusercontent.com/DartenZie/247-agent/main/scripts/install.sh | sh -s -- --version 0.2.0
sh /opt/247-agent/share/uninstall.sh [--purge]      # keeps config, state, drop-ins, user unless --purge
```

Before it unpacks anything it checks the tarball's `.sha256` and its `.sig`, a signature
by the release key embedded in the script, with `openssl`; a missing file, no `openssl`,
a wrong checksum or a bad signature stops it (`--insecure` lets only the missing cases
through, with a warning). It installs `/opt/247-agent-<version>` with
`/opt/247-agent` as a symlink (rollback: `ln -sfn` the old tree, restart; an old tree
refuses a `state.db` a newer one migrated; restore the `state.db.schema-<n>.bak` the
daemon wrote before migrating), links
`/usr/local/bin/oa`, creates the user and a starter `/etc/247-agent` once, replaces the
unit file (keep local changes in `systemctl edit 247-agent`), validates the existing
config with the new version before switching, and restarts a running service unless
`--no-restart`, then checks that the daemon came up (`share/check-service.sh`) and
exits 1 with the rollback command if it did not. The packages do the same check, and
fail an upgrade whose kept config the new version rejects. `--from <tarball>` installs
a local build, which has no project signature: sign it with a key of your own and pass
`--pubkey <pub.pem>` (docs/operations/production.md, "Verifying a release"), or pass
`--insecure`. `--no-service` installs only the tree.

By hand:

```
useradd --system --home /var/lib/247-agent --shell /usr/sbin/nologin 247-agent
tar -xzf 247-agent-<version>-linux-x64.tar.gz   # from the GitHub release of tag v<version>
mv 247-agent-<version>-linux-x64 /opt/247-agent
ln -s /opt/247-agent/bin/oa /usr/local/bin/oa
apt install bubblewrap          # for sandbox: bwrap on shell actions and agent programs
install -d -m 750 -o root -g 247-agent /etc/247-agent
# write agent.yaml, tasks.d/, connectors.d/ as root:247-agent, mode 640 ; put secrets under /etc/credstore
cp /opt/247-agent/share/systemd/247-agent.service /etc/systemd/system/
systemctl edit 247-agent        # drop-in with one LoadCredential= per secret
oa validate /etc/247-agent/agent.yaml
systemctl daemon-reload && systemctl enable --now 247-agent
journalctl -u 247-agent -o cat -f | jq
```

The tarball is self-contained (bundled code, vendored Node, the SQLite addon); the
machine needs nothing else. Manifests name the bundled connectors by launcher,
`exec: ["247-agent-connector-email"]`, since the daemon puts `/opt/247-agent/bin` and
its Node first on `PATH` for every child. A source checkout has the same `bin/`, so the
same manifests work in development; `npm run release` builds the tarball
(`scripts/build-release.sh --target linux-x64` cross-builds from a Mac).

Upgrade: unpack the new tarball as `/opt/247-agent-<version>`, repoint `/opt/247-agent`
(a symlink is easiest), `oa validate`, copy the new `share/systemd/247-agent.service` over
the one in `/etc/systemd/system/` (local changes live in drop-ins) and
`systemctl daemon-reload`, then `systemctl restart 247-agent`. The restart gives runs in
flight `shutdown.grace` (30 s) to finish; a run still going then is aborted and runs the
same attempt again after the start, an `agent` run from a fresh worktree. Prefer
restarting when no `agent` run is in flight (`oa runs ls --status running`). An
operation in flight on a connector in its own unit fails: systemd stops that unit first.

## Operating

- `oa` on the server: `/opt/247-agent/bin/oa` (symlinked to `/usr/local/bin/oa`
  above); the default socket path matches the unit, so no `OA_CORE_SOCKET` is needed. The
  invoking user needs write access to the socket (the daemon creates it `0660`, so add
  them to the `247-agent` group, or run `oa` as that user).
- Logs: JSON lines; `journalctl -u 247-agent -o cat | jq 'select(.run_id=="…")'`.
- Reload config (tasks, manifests, `agent.yaml`): `oa reload` (prints the outcome) or
  `systemctl reload 247-agent`. Only `db`, `socket` and `secrets` need
  `systemctl restart 247-agent`.
- Metrics: `oa metrics` prints `GET /metrics`. Prometheus cannot scrape the socket, so
  set `metrics: { listen: 9464 }` in `agent.yaml` and scrape `127.0.0.1:9464`. Without a
  port, write `oa metrics` to a node_exporter textfile on a timer.
- Backups: `oa backup <file>` for `state.db` (never copy it and its `-wal` while the
  daemon runs), `/etc/247-agent` in git, plus `/etc/credstore`, the unit drop-ins and
  `/var/lib/247-agent/.claude`. Restore: stop, remove `state.db-wal` and `-shm`, install
  the copy 0640 owned by `247-agent`, start. See docs/operations/production.md#backups.

## Hardening notes

- Core and connectors run unprivileged. A connector needing its own privileges or a
  secret the daemon must not hold says `managed_by: systemd` in its manifest and runs in
  the template unit `247-agent-connector@<name>` (installed next to the daemon's, never
  enabled by default): `systemctl edit 247-agent-connector@<name>` for `User=`,
  capabilities and its `LoadCredential=` lines (keep `Group=247-agent`), then
  `systemctl enable --now 247-agent-connector@<name>` and `oa reload`. Its secrets go on
  that unit, not on `247-agent.service`; the daemon never resolves them. See
  `docs/connectors/own-unit.md`.
- Trust model: anything running as the `247-agent` uid can reach the socket and every
  process's environment, so it is trusted. Untrusted work runs under `sandbox: bwrap`:
  `shell` steps that build or test what an agent produced set it on the action (or
  `defaults.sandbox`), and the agent program itself sets it on its `acp` manifest
  (`connectors.d/claude.yaml`: `sandbox: { backend: bwrap, ro_binds: [<repos>] }`). Own
  pid namespace, OS and install read-only, one writable path (`cwd`, or `work_dir` for an
  agent), the config, state and socket directories hidden, env cleared. Needs the
  `bubblewrap` package (the .deb/.rpm recommend it) and unprivileged user namespaces
  (`sysctl kernel.unprivileged_userns_clone=1` on Debian); a setuid `bwrap` fails under
  `NoNewPrivileges=yes`. The unit and its drop-ins must not set `RestrictNamespaces=`
  (`bwrap: No permissions to create a new namespace`), `ProtectKernelTunables=yes`,
  `ProtectKernelLogs=yes` or `ReadOnlyPaths=`/`InaccessiblePaths=` under `/proc` (`bwrap:
  Can't mount proc on /proc: Operation not permitted`), `RestrictSUIDSGID=yes` (`bwrap:
  Can't open source /usr: Function not implemented`), `ProcSubset=pid` or a
  `SystemCallFilter=` without `@mount`. The daemon checks at start and on reload and logs
  `core.sandbox_unavailable` with the cause; to check by hand, run `sudo systemd-run
  --pty --wait -p User=247-agent` with one `-p` per hardening option of the unit and
  `bwrap --unshare-pid --unshare-ipc --ro-bind / / --proc /proc --dev /dev --tmpfs /tmp
  true`. Writable paths still need `ReadWritePaths=` in the unit (`/var/lib/247-agent` is
  covered).
- Agent runs get a fresh worktree, a tool allowlist and a bash allowlist inside that
  sandbox. Its network is the host's until the manifest sets `sandbox.network: { allow:
  [api.anthropic.com, registry.npmjs.org] }`: then the program reaches only those hosts,
  through a filtering proxy in the daemon, and refusals are logged as
  `sandbox.net_denied`. Nothing to install for it and no unit change: the proxy's socket
  lives beside the core socket (`core.sock.net/`), so in the unit's `RuntimeDirectory`.
- Inbound content is untrusted data; the capability surface, not the prompt, limits
  damage.
