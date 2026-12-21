#!/bin/sh
# 247-agent installer and upgrader. The usage text below (`install.sh --help`, or
# `curl ... | sh -s -- --help`) says what it does, its options and the layout it leaves.
set -eu
# In the script, not read from $0: a piped `sh -s -- --help` has no file to read.
# shellcheck disable=SC2016 # the backquotes and the $ are literal text
usage='247-agent installer and upgrader. Installs a release tarball as /opt/247-agent, links
`oa` into /usr/local/bin and, on Linux, sets up the 247-agent user, /etc/247-agent
and the systemd unit. Running it again upgrades in place (or re-installs the same
version). One line, as root or a sudoer:

  curl -fsSL https://raw.githubusercontent.com/DartenZie/247-agent/main/scripts/install.sh | sh
  curl -fsSL https://raw.githubusercontent.com/DartenZie/247-agent/main/scripts/install.sh | sh -s -- --version 0.2.0

Options (each also as an environment variable):
  --version <v>        release to install (default: the latest GitHub release)       OA_VERSION
  --from <file|url>    install this tarball instead of a release download (local     OA_FROM
                       builds from `npm run release`); its .sha256 and .sig are read
                       from next to it, as for a release
  --pubkey <file>      check the signature against the public key in this PEM file    OA_PUBKEY
                       instead of the 247-agent release key (a build you signed)
  --insecure           go on when the .sha256 or the .sig is missing or openssl is     OA_INSECURE=1
                       not installed, and say what was not checked; a .sha256 or
                       .sig that does not match still stops the install
  --repo <owner/name>  GitHub repository (default DartenZie/247-agent)               OA_REPO
  --prefix <dir>       the install root, a symlink (default /opt/247-agent); each     OA_PREFIX
                       version lives in <prefix>-<version>, so rollback is `ln -sfn`
  --bin-dir <dir>      where the `oa` symlink goes (default /usr/local/bin)           OA_BIN_DIR
  --no-service         only the tree and the symlinks: no user, no /etc, no unit
  --no-restart         do not restart a running daemon after an upgrade
  -h, --help

Before it unpacks anything, it checks the tarball against its .sha256 and its .sig, a
signature by the 247-agent release key (embedded in this script) that openssl verifies.
A missing file, a missing openssl, a wrong checksum or a bad signature stops it.

Layout after `install.sh` (docs/operations/production.md):
  /opt/247-agent -> /opt/247-agent-<version>   bin/ lib/ node/ node_modules/ share/
  /usr/local/bin/oa -> /opt/247-agent/bin/oa
  /etc/247-agent/{agent.yaml,tasks.d,connectors.d}   created once, never overwritten
  /etc/systemd/system/247-agent.service              replaced on upgrade; local
                                                      changes go in `systemctl edit`
  /etc/systemd/system/247-agent-connector@.service   the same; one instance per connector
                                                      with `managed_by: systemd`, enabled by hand
  /var/lib/247-agent, /run/247-agent                 by systemd (StateDirectory, RuntimeDirectory)'
# The service user must be able to read and run the tree, and a caller's 027 or 077 would
# close it to that user. sudo can impose its own umask (`Defaults umask=0077`), so what
# goes through `root` sets its modes explicitly as well; what must stay closed
# (/etc/247-agent, the config) is created with an explicit mode.
umask 022

# The 247-agent release key: every release tarball, .deb and .rpm has a .sig by its private
# half (docs/internal/packaging.md). packaging/release-signing.pub.pem holds the same bytes,
# and release-key.test.ts keeps the two equal. Only --pubkey (OA_PUBKEY) replaces it.
release_key='-----BEGIN PUBLIC KEY-----
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEM2U6/VEs242+WuWXAsnoreXCBaQj
ehbbBq1iX07rhT+uP9wwXajY9tXxdygG4xuOCpat744w0OLPv0nzUGYo+g==
-----END PUBLIC KEY-----'

version=${OA_VERSION:-}
from=${OA_FROM:-}
repo=${OA_REPO:-DartenZie/247-agent}
prefix=${OA_PREFIX:-/opt/247-agent}
bin_dir=${OA_BIN_DIR:-/usr/local/bin}
pubkey=${OA_PUBKEY:-}
insecure=0
[ "${OA_INSECURE:-}" = 1 ] && insecure=1
service=1
restart=1
while [ $# -gt 0 ]; do
  case $1 in
    --version) version=$2; shift 2 ;;
    --from) from=$2; shift 2 ;;
    --repo) repo=$2; shift 2 ;;
    --prefix) prefix=$2; shift 2 ;;
    --bin-dir) bin_dir=$2; shift 2 ;;
    --pubkey) pubkey=$2; shift 2 ;;
    --insecure) insecure=1; shift ;;
    --no-service) service=0; shift ;;
    --no-restart) restart=0; shift ;;
    -h|--help) printf '%s\n' "$usage"; exit 0 ;;
    *) echo "install.sh: unknown argument: $1" >&2; exit 2 ;;
  esac
done
version=${version#v}

say() { printf '%s\n' "$*"; }
die() { printf 'install.sh: %s\n' "$*" >&2; exit 1; }
need() { command -v "$1" > /dev/null 2>&1 || die "$1 is required"; }

# --- platform ------------------------------------------------------------------------
case $(uname -s) in
  Linux) os=linux ;;
  Darwin) os=darwin ;;
  *) die "unsupported OS: $(uname -s)" ;;
esac
case $(uname -m) in
  x86_64|amd64) arch=x64 ;;
  aarch64|arm64) arch=arm64 ;;
  *) die "unsupported architecture: $(uname -m)" ;;
esac
target=$os-$arch
# The release bundles a glibc build of Node.js and of the SQLite addon; on musl (Alpine)
# they fail to load with a bare "not found". A musl loader alone is no sign: Debian's
# musl package installs one next to glibc. Without glibc, getconf has no GNU_LIBC_VERSION.
if [ $os = linux ] && { ldd --version 2>&1 | grep -qi musl \
  || { ! getconf GNU_LIBC_VERSION > /dev/null 2>&1 && ls /lib/ld-musl-* > /dev/null 2>&1; }; }; then
  die "musl libc (Alpine and similar) is not supported; releases are for Linux with glibc, on x64 or arm64"
fi

# --- a package owns the prefix -------------------------------------------------------
# The .deb and the .rpm install the same tree as a directory at /opt/247-agent. Moving it
# aside, or moving the symlink of a tarball install the package was later installed
# over, would leave the package manager with files that are gone.
if [ -e "$prefix/bin/247-agent-core" ]; then
  owner=
  pm=
  if command -v dpkg > /dev/null 2>&1 && out=$(dpkg -S "$prefix/bin/247-agent-core" 2> /dev/null); then
    owner=$(printf '%s\n' "$out" | sed -n '1s/:.*//p')
    pm=apt
  elif command -v rpm > /dev/null 2>&1 && out=$(rpm -qf --qf '%{NAME}\n' "$prefix/bin/247-agent-core" 2> /dev/null); then
    owner=$(printf '%s\n' "$out" | head -n 1)
    pm=dnf
  fi
  if [ -n "$owner" ]; then
    die "$prefix belongs to the installed package $owner; upgrade it with $pm, or remove the package before you use install.sh"
  fi
fi
if [ "$os" != linux ] && [ $service = 1 ]; then
  say "note: no systemd on $os, installing the tree and the symlinks only (--no-service)"
  service=0
fi

# --- privileges ----------------------------------------------------------------------
# Root is needed for the service, or when the prefix or the bin dir is not ours to write
# (a user-local install, `--prefix ~/.local/opt/247-agent --bin-dir ~/.local/bin
# --no-service`, needs no sudo). Writes then go through sudo when not root already.
writable() { # the nearest existing ancestor of $1 is writable
  d=$1
  while [ ! -e "$d" ]; do d=$(dirname "$d"); done
  [ -w "$d" ]
}
needs_root=$service
writable "$(dirname "$prefix")" || needs_root=1
writable "$bin_dir" || needs_root=1
sudo=
if [ $needs_root = 1 ] && [ "$(id -u)" -ne 0 ]; then
  if command -v sudo > /dev/null 2>&1; then sudo=sudo; else die "run as root, or install sudo"; fi
fi
root() { $sudo "$@"; }
# mkdir -p as root, with any directory it creates 755 whatever sudo's umask.
root_mkdir() { root sh -c 'umask 022 && mkdir -p "$1"' sh "$1"; }

sha256() {
  if command -v sha256sum > /dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
  else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

need tar
tmp=$(mktemp -d)
# A signal trap that returns lets sh carry on with the next command, so INT and TERM
# exit after the cleanup, with the status a shell killed by the signal would have.
trap 'rm -rf "$tmp"' EXIT
trap 'rm -rf "$tmp" || :; trap - EXIT; exit 130' INT
trap 'rm -rf "$tmp" || :; trap - EXIT; exit 143' TERM

# --- the key the signature is checked against ---------------------------------------
# The embedded release key, or the local file --pubkey names. Nothing downloaded is ever
# used as the key, and a key other than the project's is named in the output.
if [ -n "$pubkey" ]; then
  [ -f "$pubkey" ] || die "no such key file: $pubkey"
  if command -v openssl > /dev/null 2>&1; then
    openssl pkey -pubin -in "$pubkey" -noout > /dev/null 2>&1 || die "not a PEM public key: $pubkey"
  fi
  cp "$pubkey" "$tmp/key.pem"
  key_name="the key in $pubkey"
  say "note: checking the signature against the key in $pubkey, not the 247-agent release key"
else
  printf '%s\n' "$release_key" > "$tmp/key.pem"
  key_name="the 247-agent release key"
fi

# --- get the tarball, its .sha256 and its .sig -----------------------------------------
# A .sha256 or .sig that cannot be fetched is left out; the checks below decide.
fetch_beside() { # $1: the tarball's URL
  for ext in sha256 sig; do
    curl -fsSL -o "$tmp/release.tar.gz.$ext" "$1.$ext" 2> /dev/null || rm -f "$tmp/release.tar.gz.$ext"
  done
}
if [ -n "$from" ]; then
  src=$from
  case $from in
    http://*|https://*)
      need curl
      say "downloading $from"
      curl -fsSL -o "$tmp/release.tar.gz" "$from"
      fetch_beside "$from" ;;
    *)
      [ -f "$from" ] || die "no such file: $from"
      cp "$from" "$tmp/release.tar.gz"
      for ext in sha256 sig; do
        if [ -f "$from.$ext" ]; then cp "$from.$ext" "$tmp/release.tar.gz.$ext"; fi
      done ;;
  esac
else
  need curl
  if [ -z "$version" ]; then
    # The latest release: tag_name from the API, else the redirect of /releases/latest.
    version=$(curl -fsSL "https://api.github.com/repos/$repo/releases/latest" 2> /dev/null \
      | sed -n 's/.*"tag_name": *"v\{0,1\}\([^"]*\)".*/\1/p' | head -n 1)
    if [ -z "$version" ]; then
      version=$(curl -fsSI "https://github.com/$repo/releases/latest" | tr -d '\r' \
        | sed -n 's|^[Ll]ocation: .*/tag/v\{0,1\}||p' | head -n 1)
    fi
    [ -n "$version" ] || die "cannot determine the latest release of $repo; pass --version"
  fi
  asset=247-agent-$version-$target.tar.gz
  url=https://github.com/$repo/releases/download/v$version/$asset
  src=$url
  say "downloading $url"
  curl -fsSL -o "$tmp/release.tar.gz" "$url" || die "no release $version for $target at $url"
  fetch_beside "$url"
fi

# --- verify, before anything is unpacked ---------------------------------------------
# The same for every source. A .sha256 or .sig that is there must match, --insecure or
# not. --insecure only lets a missing one, or a missing openssl, through, and says so.
unverified() { # $1: what is missing; $2: the check it leaves undone
  if [ "$insecure" = 1 ]; then
    printf 'install.sh: WARNING: %s; --insecure: the %s was NOT checked\n' "$1" "$2" >&2
  else
    die "$1; pass --insecure to install without checking the $2"
  fi
}
if [ -f "$tmp/release.tar.gz.sha256" ]; then
  expected=$(cut -d' ' -f1 "$tmp/release.tar.gz.sha256")
  actual=$(sha256 "$tmp/release.tar.gz")
  [ "$expected" = "$actual" ] || die "checksum mismatch: $src.sha256 says $expected, $src is $actual"
  say "checksum ok"
else
  unverified "no checksum: $src.sha256 was not found" checksum
fi
if [ ! -f "$tmp/release.tar.gz.sig" ]; then
  unverified "no signature: $src.sig was not found" signature
elif ! command -v openssl > /dev/null 2>&1; then
  if [ "$insecure" = 1 ]; then
    unverified "no openssl: it is needed to check the signature of $src" signature
  else
    die "no openssl: it is needed to check the signature of $src; install it, or pass --insecure to install without checking the signature"
  fi
elif openssl dgst -sha256 -verify "$tmp/key.pem" -signature "$tmp/release.tar.gz.sig" \
  "$tmp/release.tar.gz" > /dev/null 2>&1; then
  say "signature ok ($key_name)"
else
  die "bad signature: $src.sig is not a signature of $src by $key_name"
fi

# --- unpack and read what it is ------------------------------------------------------
mkdir "$tmp/unpack"
tar -xzf "$tmp/release.tar.gz" -C "$tmp/unpack"
tree_src=$(find "$tmp/unpack" -mindepth 1 -maxdepth 1 -type d | head -n 1)
[ -n "$tree_src" ] && [ -f "$tree_src/VERSION" ] && [ -x "$tree_src/bin/247-agent-core" ] \
  || die "not a 247-agent release tarball"
tb_version=$(sed -n 's/^version=//p' "$tree_src/VERSION")
tb_target=$(sed -n 's/^target=//p' "$tree_src/VERSION")
[ "$tb_target" = "$target" ] || die "tarball is for $tb_target, this machine is $target"
if [ -n "$version" ] && [ "$version" != "$tb_version" ]; then
  die "asked for $version, tarball is $tb_version"
fi
version=$tb_version
tree=$prefix-$version

# What is installed now, if anything.
# `previous` is the tree the rollback hint names.
current=
previous=
manual=0
# Set once the daemon has been (re)started on the new tree.
restarted=0
if [ -L "$prefix" ]; then
  current=$(sed -n 's/^version=//p' "$prefix/VERSION" 2> /dev/null || true)
  previous=$(readlink "$prefix")
elif [ -e "$prefix" ]; then
  # A tree copied by hand (docs/getting-started/install.md) sits where the symlink goes; it is moved
  # aside once the new version has accepted the config.
  current=$(sed -n 's/^version=//p' "$prefix/VERSION" 2> /dev/null || true)
  [ -n "$current" ] || die "$prefix exists and is not a 247-agent install; move it away"
  manual=1
fi

# --- stage the new version's tree ----------------------------------------------------
say "installing 247-agent $version for $target into $tree"
root rm -rf "$tree.new"
root_mkdir "$(dirname "$tree")"
root cp -R "$tree_src" "$tree.new"
# Root-owned whenever root installs it, even without sudo or the service: GNU tar run as
# root restores the owner the tarball recorded, and an older tarball records the build
# user's uid (issue #86).
if [ $needs_root = 1 ] || [ "$(id -u)" -eq 0 ]; then root chown -R 0:0 "$tree.new"; fi
# Readable by all, writable by the owner only, whatever the tarball or the umask held.
root chmod -R u+rwX,go+rX,go-w "$tree.new"

# --- the config must satisfy the new version before anything changes -----------------
config=/etc/247-agent/agent.yaml
# /etc/247-agent is 750 and owned by root:247-agent, so a sudoer cannot see into it: look
# through root.
has_config=0
[ $service = 1 ] && root test -f "$config" && has_config=1
if [ $has_config = 1 ]; then
  if ! root "$tree.new/bin/oa" validate "$config"; then
    root rm -rf "$tree.new"
    die "247-agent $version rejects $config; nothing was changed (the old version stays)"
  fi
fi

# --- move a manual install aside ----------------------------------------------------
if [ $manual = 1 ]; then
  aside=$prefix-$current
  [ -e "$aside" ] && aside=$prefix-$current.$(date +%Y%m%d%H%M%S)
  say "moving the manual install at $prefix to $aside"
  root mv "$prefix" "$aside"
  previous=$aside
fi

# --- put the tree in place (replacing the same version, if it is there) --------------
if [ -e "$tree" ]; then
  root rm -rf "$tree.old"
  root mv "$tree" "$tree.old"
fi
root mv "$tree.new" "$tree"
root rm -rf "$tree.old"

# --- switch --------------------------------------------------------------------------
root ln -sfn "$tree" "$prefix"
root_mkdir "$bin_dir"
root ln -sfn "$prefix/bin/oa" "$bin_dir/oa"

# --- service -------------------------------------------------------------------------
# The daemon did not come up: say so, name the way back, and fail. The new tree stays in
# place so its logs can be read; nothing is rolled back automatically, because the new
# version may already have migrated state.db.
not_up() {
  printf 'install.sh: %s\n' "$1" >&2
  printf '  see: systemctl status 247-agent; journalctl -u 247-agent -n 50 --no-pager\n' >&2
  if [ -n "$previous" ] && [ -n "$current" ] && [ "$current" != "$version" ]; then
    printf '  rollback: ln -sfn %s %s && systemctl reset-failed 247-agent; systemctl restart 247-agent\n' "$previous" "$prefix" >&2
    printf '  (if %s migrated state.db, restore the state.db.schema-<n>.bak copy next to it first)\n' "$version" >&2
  fi
  exit 1
}
# After a start: the unit stays active, systemd does not restart it, `oa health` answers.
# A tarball older than share/check-service.sh gets only the is-active check.
check_up() {
  if [ -f "$tree/share/check-service.sh" ]; then
    root sh "$tree/share/check-service.sh" --oa "$tree/bin/oa" || not_up "$1"
  else
    sleep 5
    root systemctl is-active --quiet 247-agent || not_up "$1"
  fi
}
if [ $service = 1 ]; then
  user=247-agent
  if ! id "$user" > /dev/null 2>&1; then
    nologin=/bin/false
    for s in /usr/sbin/nologin /sbin/nologin; do
      if [ -x "$s" ]; then nologin=$s; break; fi
    done
    root useradd --system --home-dir /var/lib/247-agent --no-create-home --shell "$nologin" "$user"
    say "created user $user"
  fi
  # The config is root's and the service group only reads it, so neither the daemon nor a
  # task or connector running as the user can rewrite the workflows it trusts (issue #117).
  root install -d -m 750 -o root -g "$user" /etc/247-agent /etc/247-agent/tasks.d /etc/247-agent/connectors.d
  # An install before #117 gave the config to the user: take back what the group can still
  # read once root owns it. A file the admin closed to the group (mode 600) stays as it is.
  # One chown per path, -h, as find reaches it: a directory is root's before find reads it,
  # so the user cannot swap an entry for a symlink to a file outside.
  root find /etc/247-agent -user "$user" -group "$user" \( -type f -perm -g=r -o -type d -perm -g=rx \) \
    -exec chown -h "root:$user" {} \;
  if [ $has_config = 0 ]; then
    # The starter config from the tree (packaging/etc in the repository, shared with the
    # .deb/.rpm): the production defaults and a manual `hello` task.
    root install -m 640 -o root -g "$user" "$tree/share/etc/agent.yaml" "$config"
    root install -m 640 -o root -g "$user" "$tree/share/etc/tasks.d/hello.yaml" /etc/247-agent/tasks.d/hello.yaml
    say "wrote $config and /etc/247-agent/tasks.d/hello.yaml"
  fi

  unit=/etc/systemd/system/247-agent.service
  if command -v systemctl > /dev/null 2>&1; then
    fresh=1
    [ -f "$unit" ] && fresh=0
    # The unit names /opt/247-agent; point it at this prefix.
    sed "s|/opt/247-agent/|$prefix/|g" "$tree/share/systemd/247-agent.service" > "$tmp/247-agent.service"
    root install -m 644 "$tmp/247-agent.service" "$unit"
    # The template for connectors with `managed_by: systemd`; nothing is enabled here,
    # `systemctl enable --now 247-agent-connector@<name>` is the admin's call.
    sed "s|/opt/247-agent/|$prefix/|g" "$tree/share/systemd/247-agent-connector@.service" > "$tmp/247-agent-connector@.service"
    root install -m 644 "$tmp/247-agent-connector@.service" "/etc/systemd/system/247-agent-connector@.service"
    root systemctl daemon-reload
    if [ $fresh = 1 ]; then
      root systemctl reset-failed 247-agent 2> /dev/null || true
      root systemctl enable --now 247-agent || not_up "the start of 247-agent $version failed"
      check_up "247-agent $version did not stay up after its first start"
      say "enabled and started 247-agent"
      restarted=1
    # Running, or enabled but down (crash-looping after a failed upgrade, which a rerun
    # must not report as fine). A unit that is stopped and disabled stays that way.
    elif root systemctl is-active --quiet 247-agent || root systemctl is-enabled --quiet 247-agent; then
      if [ $restart = 1 ]; then
        # A unit that crash-looped into its start limit refuses a restart until it is reset.
        root systemctl reset-failed 247-agent 2> /dev/null || true
        root systemctl restart 247-agent || not_up "the restart into 247-agent $version failed"
        check_up "247-agent $version did not stay up after the restart"
        say "restarted 247-agent"
        restarted=1
      else
        say "247-agent was not restarted. Restart it when no run is in flight"
        say "(\`sudo oa runs ls --status running\` prints \`no runs\`), then check that it came up:"
        say "  sudo systemctl restart 247-agent && sudo sh $prefix/share/check-service.sh"
      fi
    fi
  else
    say "note: no systemctl here; the unit is in $tree/share/systemd/247-agent.service"
  fi
fi

# --- report --------------------------------------------------------------------------
say ""
if [ -n "$current" ] && [ "$current" != "$version" ]; then
  say "upgraded 247-agent $current -> $version ($prefix -> $tree)"
  say "rollback: ln -sfn $previous $prefix && systemctl reset-failed 247-agent; systemctl restart 247-agent"
  say "  (if $version migrated state.db, $current refuses it: stop it, then restore the state.db.schema-<n>.bak copy next to state.db)"
  say "remove an old version only after 247-agent runs on $version and you no longer want to roll back to it:"
  say "  rm -rf $previous"
  if [ $restarted = 0 ]; then
    say "  (247-agent was not restarted: if a daemon still runs $current, it uses $previous; keep it until the restart)"
  fi
else
  say "installed 247-agent $version ($prefix -> $tree)"
fi
oa_version=$("$tree/bin/oa" --version) || die "$tree/bin/oa does not run"
say "oa: $bin_dir/oa ($oa_version)"
if [ $service = 1 ]; then
  say "config: /etc/247-agent    logs: journalctl -u 247-agent -o cat -f | jq"
  say "try:    sudo oa run hello --wait"
  say "uninstall: sh $prefix/share/uninstall.sh"
fi
