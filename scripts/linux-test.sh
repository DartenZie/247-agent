#!/usr/bin/env bash
# Builds and tests this checkout on Linux, in a Debian 13 container with the Node version in
# .node-version and bubblewrap, so the tests that need a real bwrap run instead of being
# skipped (as they are on macOS):
#
#   scripts/linux-test.sh [--systemd=never|always] [--keep]
#
# Default (--systemd=never): lint on the host (it does not depend on the platform, and
# typed ESLint needs more memory than a small podman machine leaves), then npm ci, build,
# test and validate the examples in the container: together, what CI runs.
# The tests run with OA_REQUIRE_BWRAP=1, so a bwrap that does not work fails them instead
# of skipping them.
# --systemd=always boots systemd in the container and, after those, does what the last CI
# steps do: builds the release tree and the .deb, installs it, checks the unit is active,
# runs `oa run hello --wait`, restarts the unit while a run is in flight and requires the
# run to finish in the drain, restarts it again under KillMode=control-group and requires
# the runs in flight to be given back and run again, requires the sandbox check to fail with
# bubblewrap's message under unit options that stop bwrap (and to pass without them), and
# purges the package.
# --keep leaves the container running afterwards (its name is printed) to look inside.
# Without it the container is removed however the run ends: passed, a failed step, a podman
# exec that timed out, or SIGINT, SIGTERM or SIGHUP (an EXIT trap removes the container this
# run created, by its name, and nothing else). A run killed outright (SIGKILL) runs no trap:
# its container then removes itself after 3 hours (`sleep` as its main process, or podman's
# --timeout under systemd, with --rm); under systemd on docker it stays until removed by hand.
#
# The working tree is copied in (tracked and untracked files, minus what .gitignore drops),
# so uncommitted changes are tested; node_modules is installed fresh for Linux. The npm,
# Node and nfpm downloads are cached in the volume 247-agent-linux-test-cache. Runs on
# docker, else podman (CONTAINER_ENGINE=docker|podman picks one). The container is
# privileged: bwrap needs to create user, pid and network namespaces and mount a /proc.
#
# Exit status: 0 passed; 1 a step failed (npm ci, build, lint, test, validate, packages,
# install); 2 usage; 3 the environment: no container engine answers, or the image, the
# container or systemd in it could not be set up (disk full, no network for the image);
# 130 interrupted (SIGINT, SIGTERM, SIGHUP).
# The last line is always `RESULT: PASS`, `RESULT: FAIL <step>` or `RESULT: ERROR <reason>`.
#
# On Apple Silicon this tests linux-arm64; CI and the release also build linux-x64.
# Don't run it alongside the other podman rigs on a small podman machine: it needs about
# 2 GiB of memory and a few GiB of disk.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd -P)
cd "$root"

systemd=never
keep=0
result=
# What the EXIT trap cleans up: the image build's context, the `podman exec` running a step,
# and the container this run created (its name, unique to the run; empty until it exists).
ctx=
exec_pid=
container=
# Without --keep the container's main process ends after this long, and --rm removes it: the
# backstop for a run killed outright, which runs no trap. Far longer than a full run.
lifetime=10800
# Removes this run's container, unless --keep; says so when it could not. Never another one.
cleanup() {
  [ -z "$exec_pid" ] || kill "$exec_pid" 2> /dev/null || true
  [ -z "$ctx" ] || rm -rf "$ctx"
  [ -n "$container" ] || return 0
  if [ $keep = 1 ]; then
    echo "container $container kept: $engine exec -it -u ci -w /work $container bash; $engine rm -f $container"
    return 0
  fi
  # -t 0: kill at once, without podman's 10 s wait for a stop (systemd as PID 1 may take it).
  local rm_flags=(-f) left _
  [ "$engine" != podman ] || rm_flags+=(-t 0)
  for _ in 1 2 3; do
    "$engine" rm "${rm_flags[@]}" "$container" > /dev/null 2>&1 || true
    # An engine that does not answer cannot say it is gone: try again.
    left=$("$engine" ps -a --filter "name=^$container\$" --format '{{.Names}}' 2> /dev/null) || left=unknown
    [ -n "$left" ] || return 0
    sleep 2
  done
  echo "warning: could not remove the container $container; remove it with: $engine rm -f $container" >&2
}
# Every exit path sets `result`; the EXIT trap removes the container and prints it as the
# last line. A signal is an exit too, with 130.
on_exit() {
  local code=$?
  trap '' INT TERM HUP # a second Ctrl-C does not cut the cleanup short
  cleanup
  [ -n "$result" ] || result="ERROR exit $code"
  echo "RESULT: $result"
}
trap on_exit EXIT
for sig in INT TERM HUP; do
  # shellcheck disable=SC2064 # $sig expands now, once per signal
  trap "result='ERROR interrupted by SIG$sig'; exit 130" "$sig"
done
fail() { result="FAIL $1"; exit 1; }
env_error() { echo "$1" >&2; result="ERROR $1"; exit 3; }
while [ $# -gt 0 ]; do
  case $1 in
    --systemd=never|--systemd=always) systemd=${1#--systemd=}; shift ;;
    --keep) keep=1; shift ;;
    -h|--help) trap - EXIT; sed -n '2,39p' "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; result="ERROR usage"; exit 2 ;;
  esac
done

# A container engine whose daemon (or podman machine) answers.
engine=${CONTAINER_ENGINE:-}
if [ -z "$engine" ]; then
  for candidate in docker podman; do
    if command -v "$candidate" > /dev/null && "$candidate" info > /dev/null 2>&1; then
      engine=$candidate
      break
    fi
  done
fi
if [ -z "$engine" ] || ! "$engine" info > /dev/null 2>&1; then
  env_error "no container engine available: start Docker or the podman machine (podman machine start), or set CONTAINER_ENGINE"
fi

echo "==> lint (host)"
npm run lint || fail "lint (host)"

node_version=$(tr -d '[:space:]' < .node-version)
image=247-agent-linux-test:node-$node_version
cache=247-agent-linux-test-cache
# The pid and a random part: unique to this run, so the trap never removes another one.
name=247-agent-linux-test-$$-$(od -An -N3 -tx1 /dev/urandom | tr -d ' \n')

echo "==> image $image ($engine)"
ctx=$(mktemp -d)
cat > "$ctx/Dockerfile" << 'EOF'
FROM docker.io/library/debian:trixie
LABEL org.247-agent.linux-test=1
# g++, make, python3: the npm of Node 22 builds better-sqlite3 from source, as on CI's runner.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      bubblewrap ca-certificates curl g++ git make python3 systemd systemd-sysv xz-utils
# After apt, so a Node bump reuses the apt layer.
ARG NODE_VERSION
RUN set -eu; \
    case $(dpkg --print-architecture) in amd64) arch=x64 ;; arm64) arch=arm64 ;; *) exit 1 ;; esac; \
    dist=node-v$NODE_VERSION-linux-$arch; \
    cd /tmp; \
    curl -fsSLO "https://nodejs.org/dist/v$NODE_VERSION/$dist.tar.xz"; \
    curl -fsSL "https://nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt" | grep " $dist.tar.xz\$" | sha256sum -c -; \
    tar -xJf "$dist.tar.xz" -C /usr/local --strip-components=1 --no-same-owner; \
    rm "$dist.tar.xz"
RUN useradd -m -u 1000 ci && mkdir -p /work /cache/npm /cache/repo && chown -R ci:ci /work /cache
EOF
"$engine" build --build-arg "NODE_VERSION=$node_version" -t "$image" "$ctx" > "$ctx/build.log" 2>&1 || {
  tail -n 40 "$ctx/build.log" >&2
  env_error "the image $image did not build (see above; a full podman machine disk is a common cause)"
}
rm -rf "$ctx"
ctx=
# Drop this script's older images: other Node versions, and builds this one replaced
# (untagged, labelled). Each is about 1 GB; the podman machine's disk is small.
"$engine" images --format '{{.Repository}}:{{.Tag}}' 2> /dev/null |
  grep -E '(^|/)247-agent-linux-test:' | grep -v ":node-$node_version\$" |
  while read -r old; do "$engine" rmi "$old" > /dev/null 2>&1 || true; done || true # none to drop
"$engine" image prune -f --filter label=org.247-agent.linux-test=1 > /dev/null 2>&1 || true

run_flags=(-d --name "$name" --privileged -v "$cache:/cache")
# Without systemd, PID 1 is the engine's init in front of `sleep`: it reaps the orphans a
# step leaves (a killed process that nobody reaps stays a zombie, and `kill -0` still finds
# it) and passes SIGTERM on. Under systemd, systemd is PID 1 and reaps them itself.
main=(sleep infinity)
if [ $keep = 0 ]; then
  run_flags+=(--rm)
  main=(sleep "$lifetime")
fi
# From here on the trap removes it: also one that `run` created but could not start.
container=$name
if [ "$systemd" = always ]; then
  if [ "$engine" = podman ]; then
    run_flags+=(--systemd=always)
    [ $keep = 1 ] || run_flags+=(--timeout "$lifetime")
  else
    run_flags+=(--cgroupns=private --tmpfs /run --tmpfs /run/lock)
  fi
  "$engine" run "${run_flags[@]}" "$image" /sbin/init > /dev/null || env_error "the container did not start"
  echo "==> waiting for systemd"
  state=
  for _ in $(seq 60); do
    state=$("$engine" exec "$name" systemctl is-system-running 2> /dev/null || true)
    case $state in running|degraded) break ;; esac
    sleep 1
  done
  case $state in
    running|degraded) ;;
    *) env_error "systemd did not come up in the container (state: ${state:-none})" ;;
  esac
else
  "$engine" run "${run_flags[@]}" --init "$image" "${main[@]}" > /dev/null || env_error "the container did not start"
fi

echo "==> copying the working tree"
tar_flags=()
if [[ $(tar --version 2> /dev/null) == *bsdtar* ]]; then tar_flags=(--no-xattrs --no-mac-metadata); fi
git ls-files -z --cached --others --exclude-standard |
  while IFS= read -r -d '' f; do
    # Files only (a deleted tracked file is gone; a nested worktree is listed as a directory).
    if [ -f "$f" ] || [ -L "$f" ]; then printf '%s\0' "$f"; fi
  done |
  COPYFILE_DISABLE=1 tar ${tar_flags[@]+"${tar_flags[@]}"} -cf - --null -T - |
  "$engine" exec -i -u ci -w /work "$name" tar -xf - || env_error "copying the working tree into the container failed"
"$engine" exec -u ci -w /work "$name" ln -sfn /cache/repo .cache

# Runs a bash script in the container as the given user, in /work. step() records the
# current step in /tmp/step.<user> (one per user: root may not overwrite another user's
# file in sticky /tmp) so a failure can name it. The exec runs in the background and this
# shell waits for it, so a signal reaches the trap at once, not when the step ends.
in_container() {
  local user=$1 script=$2 status=0 step
  "$engine" exec -u "$user" -w /work -e npm_config_cache=/cache/npm -e CI=true -e OA_REQUIRE_BWRAP=1 "$name" \
    bash -c "set -euo pipefail; step() { printf '\n==> %s\n' \"\$*\"; printf '%s' \"\$*\" > /tmp/step.$user; }; $script" &
  exec_pid=$!
  wait "$exec_pid" || status=$?
  exec_pid=
  [ $status = 0 ] && return
  step=$("$engine" exec "$name" cat "/tmp/step.$user" 2> /dev/null || echo unknown)
  # 137: SIGKILL, not the code: in practice the OOM killer of a small podman machine, or the
  # exec client itself killed, as by a timeout.
  [ $status = 137 ] && env_error "step \"$step\" was killed with SIGKILL: the OOM killer (stop other containers or give the podman machine more memory), or its $engine exec was killed (a timeout?)"
  fail "$step"
}

in_container ci '
step "bubblewrap can create namespaces"
bwrap --unshare-pid --unshare-net --ro-bind / / --proc /proc --dev /dev true
step "npm ci"
npm ci --no-audit --no-fund
step "build"
npm run build
step "test"
npm test
step "validate"
node packages/cli/dist/main.js validate docs/examples/*.yaml docs/examples/connectors.d/*.yaml
'

if [ "$systemd" = always ]; then
  # shellcheck disable=SC2016 # expanded by the shell in the container
  in_container ci '
step "release tarball"
# As on a host with umask 077 that also checked out and installed under it (issue #211).
chmod -R go-rwx .
umask 077
scripts/build-release.sh --skip-build
step "packages"
scripts/build-package.sh
step "the tarball and the .deb are open to other users"
modes="^(drwxr-xr-x|-rw-r--r--|-rwxr-xr-x|l[rwx-]{9})\$"
closed=$(tar -tvzf dist-release/247-agent-*-linux-*.tar.gz | awk -v m="$modes" "\$1 !~ m")
closed=$closed$(dpkg-deb -c dist-release/247-agent_*.deb | awk -v m="$modes" "\$6 !~ /^\\.\\/etc\\// && \$1 !~ m")
[ -z "$closed" ] || { echo "entries closed to other users:"; echo "$closed" | head -n 20; exit 1; }
step "the tarball records root as the owner (issue #86)"
foreign=$(tar --numeric-owner -tvzf dist-release/247-agent-*-linux-*.tar.gz | awk "\$2 != \"0/0\"")
[ -z "$foreign" ] || { echo "entries not owned by 0/0:"; echo "$foreign" | head -n 20; exit 1; }
step "sign the build with a throwaway key, as the release workflow signs with the release key (issue #85)"
# A local build has no project signature: sign it with a key of its own and install it with
# --pubkey, which takes the same path as a release.
openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out /home/ci/release-test.key
openssl pkey -in /home/ci/release-test.key -pubout -out /home/ci/release-test.pub
if scripts/sign-release.sh /home/ci/release-test.key dist-release 2> /tmp/sign.err; then
  echo "sign-release.sh accepted a key that is not the release key"; exit 1
fi
grep "does not verify against .*packaging/release-signing.pub.pem" /tmp/sign.err
scripts/sign-release.sh --pubkey /home/ci/release-test.pub /home/ci/release-test.key dist-release
for f in dist-release/*.tar.gz dist-release/*.deb dist-release/*.rpm; do
  openssl dgst -sha256 -verify /home/ci/release-test.pub -signature "$f.sig" "$f"
done
'
  # shellcheck disable=SC2016 # expanded by the shell in the container
  in_container root '
step "the .deb installs, starts the service and runs the starter task"
apt-get install -y ./dist-release/247-agent_*_"$(dpkg --print-architecture)".deb
# Type=notify: the start in postinst returned only once the daemon was ready.
systemctl is-active 247-agent || { journalctl -u 247-agent --no-pager -n 50; exit 1; }
[ -S /run/247-agent/core.sock ] || { journalctl -u 247-agent --no-pager -n 50; exit 1; }
oa health
step "the watchdog restarts a daemon whose event loop stops"
mkdir -p /etc/systemd/system/247-agent.service.d
printf "[Service]\nWatchdogSec=3\nTimeoutAbortSec=5\n" > /etc/systemd/system/247-agent.service.d/watchdog-test.conf
systemctl daemon-reload
# Each restart below counts against the start limit (5 in 10 min); start from zero.
systemctl reset-failed 247-agent
systemctl restart 247-agent
pid=$(systemctl show -p MainPID --value 247-agent)
kill -STOP "$pid"
for _ in $(seq 30); do new=$(systemctl show -p MainPID --value 247-agent); [ "$new" != 0 ] && [ "$new" != "$pid" ] && systemctl is-active --quiet 247-agent && break; sleep 1; done
[ "$new" != 0 ] && [ "$new" != "$pid" ] || { journalctl -u 247-agent --no-pager -n 50; exit 1; }
journalctl -u 247-agent --no-pager | grep "Watchdog timeout" > /dev/null
rm -r /etc/systemd/system/247-agent.service.d
systemctl daemon-reload
systemctl restart 247-agent
oa health
oa --version
oa run hello --wait
# The state directory and the database are closed to other local users (issue #42).
open=$(find /var/lib/247-agent -maxdepth 1 -perm /o=rwx)
[ -z "$open" ] || { ls -la /var/lib/247-agent; echo "readable by other users: $open"; exit 1; }
# The config belongs to root, readable by the service group only (issue #117).
etc_owner() {
  wrong=$(find /etc/247-agent ! \( -user root -group 247-agent \) -o -type d ! -perm 750 -o -type f ! -perm 640)
  [ -z "$wrong" ] || { ls -laR /etc/247-agent; echo "not root:247-agent 750/640: $wrong"; exit 1; }
}
etc_owner
systemctl reload 247-agent
oa health
step "a restart lets a shell run in flight finish while the daemon drains (issue #348)"
cat > /etc/247-agent/tasks.d/drain.yaml << "EOF"
tasks:
  - name: drain
    trigger: { kind: manual }
    action: { kind: shell, cmd: [sleep, "5"] }
EOF
chown root:247-agent /etc/247-agent/tasks.d/drain.yaml
chmod 640 /etc/247-agent/tasks.d/drain.yaml
oa reload
run=$(oa run drain | awk "{print \$2}")
# The stop must find the sleep itself in the unit, not just a running run record.
procs=/sys/fs/cgroup$(systemctl show -p ControlGroup --value 247-agent)/cgroup.procs
in_unit() { while read -r p; do [ "$(cat "/proc/$p/comm" 2> /dev/null)" = "$1" ] && return 0; done < "$procs"; return 1; }
for _ in $(seq 50); do in_unit sleep && break; sleep 0.2; done
in_unit sleep || { echo "no sleep in $procs"; cat "$procs"; oa runs show "$run" || true; exit 1; }
cursor=$(journalctl -n 0 --show-cursor --no-pager | sed -n "s/^-- cursor: //p")
[ -n "$cursor" ] || { echo "journalctl printed no cursor"; exit 1; }
systemctl reset-failed 247-agent
systemctl restart 247-agent
# Type=notify: the new daemon is ready, so the old one has exited. `oa runs show` exits 1
# for a failed run.
status=$({ oa runs show "$run" || true; } | awk "\$1 == \"status\" {print \$2}")
for _ in $(seq 50); do
  journalctl -u 247-agent --after-cursor "$cursor" --no-pager -o cat > /tmp/drain.log
  grep -q "\"msg\":\"daemon.stopped\"" /tmp/drain.log && break
  sleep 0.2
done
drain_fail() { echo "$1"; oa runs show "$run" || true; cat /tmp/drain.log; exit 1; }
[ "$status" = succeeded ] || drain_fail "the run in flight ended ${status:-unknown}, not succeeded"
grep "$run" /tmp/drain.log | grep "\"msg\":\"run.succeeded\"" || drain_fail "the old daemon did not finish the run while it drained"
failed=$(oa events tail --type task.drain.failed -n 100 --json)
case $failed in *"$run"*) drain_fail "task.drain.failed was published for $run" ;; esac
grep "\"msg\":\"executor.draining\"" /tmp/drain.log || drain_fail "the old daemon did not drain"
if grep -q "killed by SIGTERM" /tmp/drain.log; then drain_fail "a process of the unit was killed by SIGTERM"; fi
rm /etc/247-agent/tasks.d/drain.yaml
oa reload
step "check-service.sh warns about a unit that signals every process on a stop"
sh /opt/247-agent/share/check-service.sh --settle 0 2> /tmp/check.err
if grep KillMode /tmp/check.err; then echo "the packaged unit has the wrong KillMode"; exit 1; fi
mkdir -p /etc/systemd/system/247-agent.service.d
printf "[Service]\nKillMode=control-group\n" > /etc/systemd/system/247-agent.service.d/killmode-test.conf
systemctl daemon-reload
sh /opt/247-agent/share/check-service.sh --settle 0 2> /tmp/check.err
grep "warning: 247-agent has KillMode=control-group" /tmp/check.err || { cat /tmp/check.err; exit 1; }
rm -r /etc/systemd/system/247-agent.service.d
systemctl daemon-reload
step "a unit that signals every process on a stop gives the runs in flight back (issue #348)"
# A shell run and a connector op in flight when a restart signals every process of the
# unit: the old daemon gives both back, the new one runs them again before and after its
# connector is up. The connector is the test fixture fake-mcp.ts, run from /work by the
# service user with the node of the daemon: open just what it reads (the release step
# closed the tree).
chmod go+rx /work /work/packages /work/packages/core /work/packages/core/test
chmod go+r /work/package.json /work/packages/core/package.json
chmod -R go+rX /work/node_modules /work/packages/connector-sdk /work/packages/core/test/fixtures
mark=/var/lib/247-agent/casualty-op.pid
rm -f "$mark"
cat > /etc/247-agent/connectors.d/casualty.yaml << "EOF"
name: casualty
exec: [node, /work/packages/core/test/fixtures/fake-mcp.ts]
ops: [slow]
EOF
cat > /etc/247-agent/tasks.d/casualty.yaml << EOF
tasks:
  - name: casualty_shell
    trigger: { kind: manual }
    action: { kind: shell, cmd: [sleep, "5"] }
  - name: casualty_op
    trigger: { kind: manual }
    action: { kind: connector, connector: casualty, op: slow, args: { ms: 5000, mark: "$mark" } }
EOF
chown root:247-agent /etc/247-agent/connectors.d/casualty.yaml /etc/247-agent/tasks.d/casualty.yaml
chmod 640 /etc/247-agent/connectors.d/casualty.yaml /etc/247-agent/tasks.d/casualty.yaml
oa validate /etc/247-agent/agent.yaml
cursor=$(journalctl -n 0 --show-cursor --no-pager | sed -n "s/^-- cursor: //p")
oa reload
for _ in $(seq 100); do
  journalctl -u 247-agent --after-cursor "$cursor" --no-pager -o cat > /tmp/casualty.log
  grep "\"msg\":\"connector.up\"" /tmp/casualty.log | grep "\"connector\":\"casualty\"" > /dev/null && break
  sleep 0.2
done
grep "\"msg\":\"connector.up\"" /tmp/casualty.log | grep "\"connector\":\"casualty\"" ||
  { cat /tmp/casualty.log; echo "the connector casualty did not come up"; exit 1; }
mkdir -p /etc/systemd/system/247-agent.service.d
printf "[Service]\nKillMode=control-group\n" > /etc/systemd/system/247-agent.service.d/killmode-test.conf
systemctl daemon-reload
[ "$(systemctl show -p KillMode --value 247-agent)" = control-group ]
shell_run=$(oa run casualty_shell | awk "{print \$2}")
op_run=$(oa run casualty_op | awk "{print \$2}")
casualty_fail() {
  echo "$1"
  oa runs show "$shell_run" || true
  oa runs show "$op_run" || true
  cat /tmp/casualty.log
  exit 1
}
# Both in flight: the sleep is a process of the unit, the op is in the handler of the
# connector, which writes its pid to the mark file.
for _ in $(seq 50); do in_unit sleep && [ -s "$mark" ] && break; sleep 0.2; done
in_unit sleep || { echo "no sleep in $procs"; cat "$procs"; casualty_fail "the shell run is not in flight"; }
[ -s "$mark" ] || casualty_fail "the connector op is not in flight"
cursor=$(journalctl -n 0 --show-cursor --no-pager | sed -n "s/^-- cursor: //p")
[ -n "$cursor" ] || { echo "journalctl printed no cursor"; exit 1; }
systemctl reset-failed 247-agent
systemctl restart 247-agent
# Type=notify: the new daemon is ready, so the old one has exited. Each run runs its
# attempt again, for 5 seconds; `oa runs show` exits 1 for a failed run.
run_status() { { oa runs show "$1" || true; } | awk "\$1 == \"status\" {print \$2}"; }
for _ in $(seq 100); do
  s1=$(run_status "$shell_run")
  s2=$(run_status "$op_run")
  case "$s1 $s2" in *running* | *queued*) sleep 0.2 ;; *) break ;; esac
done
journalctl -u 247-agent --after-cursor "$cursor" --no-pager -o cat > /tmp/casualty.log
# What the old daemon logged: up to its daemon.stopped.
sed -n "1,/\"msg\":\"daemon.stopped\"/p" /tmp/casualty.log > /tmp/casualty-old.log
grep "\"msg\":\"daemon.stopped\"" /tmp/casualty-old.log > /dev/null || casualty_fail "the old daemon did not log daemon.stopped"
if grep "\"msg\":\"run.failed\"" /tmp/casualty-old.log; then casualty_fail "the old daemon failed a run"; fi
for run in "$shell_run" "$op_run"; do
  grep "$run" /tmp/casualty-old.log | grep "\"msg\":\"run.abandoned\"" | grep "\"reason\":" ||
    casualty_fail "the old daemon did not give $run back with a reason"
done
[ "$(grep -c "\"msg\":\"executor.children_killed\"" /tmp/casualty-old.log)" = 1 ] ||
  casualty_fail "the old daemon did not log executor.children_killed once"
if grep "\"msg\":\"connector.restart_scheduled\"" /tmp/casualty-old.log; then
  casualty_fail "the supervisor scheduled a restart during the stop"
fi
[ "$s1" = succeeded ] || casualty_fail "the shell run ended ${s1:-unknown} after the restart, not succeeded"
[ "$s2" = succeeded ] || casualty_fail "the connector run ended ${s2:-unknown} after the restart, not succeeded"
for run in "$shell_run" "$op_run"; do
  grep "$run" /tmp/casualty.log | grep "\"msg\":\"run.recovered\"" > /dev/null ||
    casualty_fail "the new daemon did not resume $run"
done
for task in casualty_shell casualty_op; do
  failed=$(oa events tail --type "task.$task.failed" -n 100 --json)
  case $failed in *"$shell_run"* | *"$op_run"*) casualty_fail "task.$task.failed was published" ;; esac
done
echo "the resumed op waited for its connector to start: $(grep -c "\"msg\":\"connector.waiting\"" /tmp/casualty.log || true) time(s)"
rm -r /etc/systemd/system/247-agent.service.d
systemctl daemon-reload
rm /etc/247-agent/connectors.d/casualty.yaml /etc/247-agent/tasks.d/casualty.yaml "$mark"
oa reload
oa health
step "the sandbox check fails under a unit option that stops bwrap, with what bwrap says (issues #343, #344, #358, #359)"
# boxed_code returns its exit code: a sandbox that never started must still fail it (#359).
cat > /etc/247-agent/tasks.d/boxed.yaml << "EOF"
tasks:
  - name: boxed
    trigger: { kind: manual }
    action: { kind: shell, cmd: ["true"], sandbox: bwrap }
  - name: boxed_code
    trigger: { kind: manual }
    action: { kind: shell, cmd: ["sh", "-c", "exit 3"], result: exit_code, sandbox: bwrap }
EOF
# boxed_agent is a sandboxed agent connector: oa connector list must show what bwrap says (#358).
cat > /etc/247-agent/connectors.d/boxed_agent.yaml << "EOF"
name: boxed_agent
exec: ["true"]
transport: acp
sandbox: bwrap
restart: { base: 1s, max: 2s }
EOF
chown root:247-agent /etc/247-agent/tasks.d/boxed.yaml /etc/247-agent/connectors.d/boxed_agent.yaml
chmod 640 /etc/247-agent/tasks.d/boxed.yaml /etc/247-agent/connectors.d/boxed_agent.yaml
mkdir -p /etc/systemd/system/247-agent.service.d
# Restarts the unit with one more option (none: as shipped), then reloads it; what the
# daemon logged goes to /tmp/boxed.log, the outcome of one run of boxed to /tmp/boxed.run.
boxed_try() {
  if [ -n "$1" ]; then
    printf "[Service]\n%s\n" "$1" > /etc/systemd/system/247-agent.service.d/sandbox-test.conf
  else
    rm -f /etc/systemd/system/247-agent.service.d/sandbox-test.conf
  fi
  systemctl daemon-reload
  cursor=$(journalctl -n 0 --show-cursor --no-pager | sed -n "s/^-- cursor: //p")
  [ -n "$cursor" ] || { echo "journalctl printed no cursor"; exit 1; }
  systemctl reset-failed 247-agent
  # Type=notify, and the check runs before the daemon reports ready and before a reload returns.
  systemctl restart 247-agent
  oa reload
  journalctl -u 247-agent --after-cursor "$cursor" --no-pager -o cat > /tmp/boxed.log
  oa run boxed --wait > /tmp/boxed.run || true
  oa run boxed_code --wait > /tmp/boxed_code.run || true
}
for case in "ProtectKernelTunables=yes|Can.t mount proc on /proc: Operation not permitted" \
  "RestrictSUIDSGID=yes|Can.t open source /usr: Function not implemented"; do
  option=${case%%|*}
  said=${case#*|}
  boxed_try "$option"
  boxed_fail() { echo "under $option: $1"; cat /tmp/boxed.log /tmp/boxed.run /tmp/boxed_code.run; exit 1; }
  echo "under $option:"
  warned=$(grep "\"msg\":\"core.sandbox_unavailable\"" /tmp/boxed.log | grep "\"used_by\":\"task boxed, task boxed_code, connector boxed_agent\"" | grep -c "bwrap: $said" || true)
  # Once at the start, once on the reload.
  [ "$warned" = 2 ] || boxed_fail "core.sandbox_unavailable with \"bwrap: $said\" logged $warned times, not 2"
  grep "\"msg\":\"core.sandbox_unavailable\"" /tmp/boxed.log | head -n 1
  grep "^failed .* for boxed: .*bwrap: $said" /tmp/boxed.run || boxed_fail "the sandboxed run did not fail with what bwrap says"
  grep "^failed .* for boxed_code: the sandbox did not start the command (bwrap exited with code 1): bwrap: $said" /tmp/boxed_code.run ||
    boxed_fail "the sandboxed exit_code run did not fail with what bwrap says"
  # Between two attempts the connector is starting, without an error: look a few times.
  for _ in $(seq 30); do
    oa connector list > /tmp/boxed.connectors
    grep "^boxed_agent[[:space:]]down[[:space:]].*stderr: bwrap: $said" /tmp/boxed.connectors && break
    sleep 0.2
  done
  grep -q "^boxed_agent[[:space:]]down[[:space:]].*stderr: bwrap: $said" /tmp/boxed.connectors ||
    { cat /tmp/boxed.connectors; boxed_fail "oa connector list does not show what bwrap says"; }
done
boxed_try ""
if grep "\"msg\":\"core.sandbox_unavailable\"" /tmp/boxed.log; then
  cat /tmp/boxed.log; echo "core.sandbox_unavailable under the shipped unit"; exit 1
fi
grep "^succeeded .* for boxed" /tmp/boxed.run || { cat /tmp/boxed.log /tmp/boxed.run; echo "the sandboxed run failed under the shipped unit"; exit 1; }
grep "^succeeded .* for boxed_code" /tmp/boxed_code.run || { cat /tmp/boxed.log /tmp/boxed_code.run; echo "the sandboxed exit_code run failed under the shipped unit"; exit 1; }
[ "$(sed -n 2p /tmp/boxed_code.run)" = 3 ] || { cat /tmp/boxed_code.run; echo "the sandboxed exit_code run did not return the exit code of the command, 3"; exit 1; }
rm -r /etc/systemd/system/247-agent.service.d /etc/247-agent/tasks.d/boxed.yaml /etc/247-agent/connectors.d/boxed_agent.yaml
systemctl daemon-reload
oa reload
oa health
step "an upgrade checks the config and that the daemon came up (issue #61)"
deb=$(ls dist-release/247-agent_*_"$(dpkg --print-architecture)".deb)
# As a package before issue #117 left it: the upgrade gives the config back to root.
chown -R 247-agent:247-agent /etc/247-agent
dpkg -i "$deb" 2>&1 | tee /tmp/upgrade.log
grep "247-agent is up: ok" /tmp/upgrade.log
etc_owner
pid=$(systemctl show -p MainPID --value 247-agent)
echo "not_a_key: 1" >> /etc/247-agent/agent.yaml
if dpkg -i "$deb" 2> /tmp/upgrade.err; then echo "the upgrade accepted a bad config"; exit 1; fi
grep "the new version rejects /etc/247-agent/agent.yaml" /tmp/upgrade.err
[ "$(systemctl show -p MainPID --value 247-agent)" = "$pid" ]
sed -i "/^not_a_key: 1\$/d" /etc/247-agent/agent.yaml
dpkg --configure -a
mkdir -p /etc/systemd/system/247-agent.service.d
printf "[Service]\nRuntimeMaxSec=2\n" > /etc/systemd/system/247-agent.service.d/crash-test.conf
if dpkg -i "$deb" 2> /tmp/upgrade.err; then echo "the upgrade missed a daemon that went down"; exit 1; fi
cat /tmp/upgrade.err
grep "247-agent is not up" /tmp/upgrade.err
grep "the upgraded daemon did not come up" /tmp/upgrade.err
rm -r /etc/systemd/system/247-agent.service.d
dpkg --configure -a
oa health
apt-get purge -y 247-agent
step "install.sh refuses a build the release key did not sign (issue #85)"
tarball=$(ls dist-release/247-agent-*-linux-*.tar.gz)
pub=/home/ci/release-test.pub
if sh scripts/install.sh --from "$tarball" 2> /tmp/install.err; then echo "install.sh installed a build the release key did not sign"; exit 1; fi
grep "bad signature: $tarball.sig is not a signature of $tarball by the 247-agent release key" /tmp/install.err
if ls -d /opt/247-agent-* 2> /dev/null; then echo "install.sh unpacked a build it refused"; exit 1; fi
step "install.sh checks that the daemon came up (issue #61)"
sh scripts/install.sh --from "$tarball" --pubkey "$pub" | tee /tmp/install.log
grep "checksum ok" /tmp/install.log
grep "signature ok (the key in $pub)" /tmp/install.log
grep "247-agent is up: ok" /tmp/install.log
etc_owner
# As an install.sh before issue #117 left it: a rerun gives the config back to root.
chown -R 247-agent:247-agent /etc/247-agent
sh scripts/install.sh --from "$tarball" --pubkey "$pub" > /tmp/install.log
etc_owner
mkdir -p /etc/systemd/system/247-agent.service.d
printf "[Service]\nRuntimeMaxSec=2\n" > /etc/systemd/system/247-agent.service.d/crash-test.conf
if sh scripts/install.sh --from "$tarball" --pubkey "$pub" 2> /tmp/install.err; then echo "install.sh missed a daemon that went down"; exit 1; fi
cat /tmp/install.err
grep "did not stay up after the restart" /tmp/install.err
rm -r /etc/systemd/system/247-agent.service.d
sh /opt/247-agent/share/uninstall.sh --purge --yes
'
fi

echo
echo "==> linux-test passed (--systemd=$systemd)"
result="PASS (--systemd=$systemd)"
