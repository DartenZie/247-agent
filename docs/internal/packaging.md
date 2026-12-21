# Packaging and release

How a checkout becomes a release: the launchers, the bundle, the tarball, the packages,
the installer, the version and CI. Open this when touching `bin/`, `scripts/`,
`packaging/`, `.github/` or the version.

## The install root and the launchers

`bin/` holds the same launcher scripts in a checkout and in a release:
`247-agent-core`, `oa`, `247-agent-connector-host` and one
`247-agent-connector-<name>` per bundled connector. In a checkout they run the
workspace `dist/` under the Node on `PATH`; in a release they run `lib/<program>.mjs`
under the vendored `node/bin/node`.

`packages/core/src/home.ts` resolves the install root: `OA_HOME` if set (the launchers
set it), else the nearest ancestor of the running script that contains
`bin/247-agent-core`. The daemon exports `OA_HOME` and prepends `<root>/bin` and its
own Node's directory to `PATH` for every child it spawns, which is why a manifest can
say `exec: ["247-agent-connector-email"]` or `exec: ["node", …]` and get this install's
copies. The first log line, `daemon.home`, prints both.

Invariant: manifests name bundled connectors by launcher, never by a `dist/` path. A
new bundled connector needs a launcher in `bin/` and an entry in `scripts/bundle.mjs`
(`howto/add-connector.md`).

## The bundle

`scripts/bundle.mjs` runs esbuild once per program and writes one ESM file each under
`lib/`. `better-sqlite3` stays outside the bundle for its native addon; the release
ships `node_modules/better-sqlite3` with the target's prebuilt addon only.

## The release tarball

`scripts/build-release.sh [--target linux-x64|linux-arm64|darwin-x64|darwin-arm64]
[--node <version>] [--out <dir>] [--skip-build]` stages one directory and packs it:

```
bin/            the launchers
lib/            one bundled .mjs per program
node/           a vendored Node (bin/node, npm, npx) pinned by .node-version, verified against nodejs.org's SHASUMS256.txt, cached in .cache/
node_modules/   better-sqlite3 with the target's prebuilt addon
share/doc/      the user docs (docs/ without internal/ and examples/); doc/examples links to ../examples
share/examples/ docs/examples
share/connectors/<name>/examples/  connectors/<name>/examples
share/skills/   skills/
share/systemd/  247-agent.service, 247-agent-connector@.service
share/etc/      the starter config (packaging/etc)
share/install.sh, share/uninstall.sh, share/check-service.sh
LICENSE VERSION (version=, target=, node=)
```

When the target is the build machine it smoke-tests the stage: `oa --version` and
`247-agent-core --version` print the version, and `oa validate` accepts
`share/examples/agent.yaml` and `share/examples/automation-builder/agent.yaml`. The script sets umask 022 and makes the stage
`u+rwX,go+rX,go-w` before it packs, so a build host's umask or a checkout made under
077 cannot record a tree closed to the service user. `scripts/pack-release.sh <out>
<name>` packs it and records root (uid 0, gid 0) as the owner of every entry, so the
tarball does not carry the build user's uid. The tarball and its `.sha256` land in
`dist-release/`. Each `.sha256` file, here and from `scripts/build-package.sh`, is one
line `<hash>  <file name>` with two spaces, so `sha256sum -c` and `shasum -a 256 -c`
accept it; `install.sh` reads only the hash. Neither script signs: a local build has no
`.sig` until it is signed (below).

`scripts/stage-share.sh <stage>` fills `share/`. The layout keeps every relative link in
the shipped docs working as in a checkout: `share/doc/examples` is a link to
`../examples`, and the connector example task files sit where `../../connectors/<name>/examples/`
lands from `share/doc/`. `docs/skills` is a link to `../skills`, so an example one level
below `docs/examples` names a skill as `../../skills/<name>` in both trees;
`release-docs.test.ts` validates `share/examples/automation-builder/agent.yaml`, and the
smoke test above does too. The README (the repository's front page, whose links point into
the repository) and the connector READMEs (development notes; `docs/connectors/<name>.md`
is the reference) stay out. `release-docs.test.ts` stages `share/` and runs
`check-docs.mjs --links-only` over `share/doc` and `share/skills`.

`npm run release` is the same script for this machine; `--target` cross-builds, which
only needs the Node download for the target.

## The units

`packaging/247-agent.service` is `Type=notify` with `NotifyAccess=all` and
`WatchdogSec=60`. Node cannot send a datagram on a Unix socket, so `systemd.ts` sends each
notification through a `systemd-notify` child, which is why the access is `all` and not
`main`. `TimeoutStartSec=300` covers a database migration before `READY=1`. The connector
template's `After=247-agent.service` therefore waits for a daemon that is ready, not one
that was forked. A notification from a short-lived child counts only if systemd can
still attribute it to the unit; the rigs prove it on systemd 255 (CI, Ubuntu 24.04) and
257 (`npm run test:linux`, Debian 13). `StartLimitIntervalSec=600` and
`StartLimitBurst=5` sit in `[Unit]`: systemd's default (5 starts in 10 seconds) never
trips with `RestartSec=5`, so a crash loop would restart forever and never show as
`failed` (issue #108). Every start counts, manual ones too, so `postinstall.sh` and
`install.sh` run `systemctl reset-failed 247-agent` before they start or restart the
unit; a retry after a crash-looping upgrade would otherwise be refused.
`KillMode=mixed`: a stop sends SIGTERM to the daemon alone, so the shell children and
connector processes of runs in flight live through the drain (`shutdown.grace`); once the
daemon exits, or at `TimeoutStopSec=`, systemd SIGKILLs what is left. systemd's default,
`control-group`, signals every process at once, and the runs in flight lose their
processes before the drain can wait for them (issue #348); the daemon gives those runs
back and logs `executor.children_killed` (`architecture.md`). Connectors in their own unit are outside this: their
units stop before the daemon. A full copy of the unit under `/etc/systemd/system` shadows
the packaged one and never gets the change, so `check-service.sh` warns about
`control-group`. `docs/operations/production.md` shows the unit and must match it;
`systemd-unit.test.ts` checks both, `KillMode`, and the reset before each start.

## The packages

`scripts/build-package.sh [--target …]` turns the staged tree into a `.deb` and an
`.rpm` with nfpm (`packaging/nfpm.yaml`, nfpm downloaded on first use). The package
installs the identical tree under `/opt/247-agent`, links `/usr/bin/oa`, ships the two
units under `/usr/lib/systemd/system` and the starter `/etc/247-agent` as conffiles.
The maintainer scripts in `packaging/scripts/` create the user on install, enable and
start the service on a fresh install, restart it on upgrade, stop it on removal and
clean up on purge. The connector template unit is installed, never enabled. On an
upgrade, postinstall first runs the new `oa validate` on the kept `agent.yaml`. If it
fails, the script does not restart the daemon and exits 1. apt then reports the upgrade
as failed, and `dpkg --configure -a` retries it once the config is fixed. rpm only
warns about a failed `%post`, so an rpm user restarts by hand. Either way, the new tree
is already unpacked, so a connector respawn or a crash restart picks it up. After each
start or restart, the script runs `share/check-service.sh` (below). It exits 1 with the
rollback command when the daemon is not up. On an upgrade it restarts a unit that is
active or enabled, so a retry after a crash-looping upgrade checks again instead of
passing. `install.sh` does the same.

nfpm copies the modes of the stage. The script opens the stage again in case an older
build left it closed, and `nfpm.yaml` gives the units 644 and the starter config 640.
CI and `npm run test:linux -- --systemd=always` build both under umask 077 from a
checkout closed to other users. They check that the tarball and the `.deb` carry only
755, 644 and symlinks outside `/etc/247-agent`. The `.rpm` is not checked: it has the
same contents as the `.deb`.

## The installer

`scripts/install.sh`, shipped as `share/install.sh` and attached to every release,
installs or upgrades from the GitHub release: it picks the tarball for the machine's
architecture, verifies the checksum and the signature (signed releases, below), unpacks to `/opt/247-agent-<version>` with
`/opt/247-agent` as a symlink, links `oa` into `/usr/local/bin`, creates the user, writes
a starter `/etc/247-agent` once, installs the units and starts the service. It sets
umask 022 and makes the tree `u+rwX,go+rX,go-w` after the copy, so neither a caller's
umask nor sudo's (`Defaults umask=0077`) nor a tarball built under 077 can close the
tree to the service user. When it runs as root or through sudo, it also gives the tree
to root (uid 0, gid 0), with or without `--no-service`, whatever owner the tarball
records. `/etc/247-agent` gets its 750 and 640 from explicit modes and belongs to
`root:247-agent`, as in the packages, so the service user can read the config but not
change it. Both the installer and the package postinstall give back to root what an
older version left with the user and the group can read; a file closed to the group
stays as it is. On an
upgrade the new version's `oa validate` must accept the existing config before the
symlink moves; the unit file is replaced, the config never touched, and the service
restarted unless `--no-restart`. After a start or a restart it runs the new tree's
`share/check-service.sh` and, if the daemon is not up, exits 1 with the rollback
command. It never rolls back by itself, because the new version may already have
migrated `state.db`. Options: `--version`, `--from <tarball>`, `--repo`, `--prefix`,
`--bin-dir`, `--no-service`, `--no-restart`, `--pubkey <file>`, `--insecure`, each but
the last three also as an `OA_*` variable (`OA_PUBKEY`, `OA_INSECURE=1`). `uninstall.sh` removes what the installer
put there and keeps config, state, drop-ins and the user unless `--purge`.

The package and the installer both own `/opt/247-agent`; the user docs say not to mix
them on one machine. The installer enforces it: when `dpkg -S` or `rpm -qf` names a
package that owns `<prefix>/bin/247-agent-core`, whether the prefix is a directory or
the installer's symlink, it exits 1 before it downloads anything and names the
package manager. It also exits 1 on a musl host (`ldd --version` says musl, or
`getconf GNU_LIBC_VERSION` fails and `/lib/ld-musl-*` exists; a musl loader next to
glibc, as Debian's `musl` package installs, is not enough), because the bundled Node.js and SQLite addon are glibc
builds. The usage text is a string in the script, not its header comment read from
`$0`, so `--help` works when the script is piped into `sh -s --`.

## Signed releases

Every `.tar.gz`, `.deb` and `.rpm` a release publishes has a `.sig` next to its
`.sha256`: a DER ECDSA signature over the artifact itself (not over the `.sha256`), made
with `openssl dgst -sha256 -sign` by the project's release key, an ECDSA P-256 key. It is
checked with `openssl dgst -sha256 -verify <pub.pem> -signature <artifact>.sig
<artifact>`, which OpenSSL 1.1.1, 3.x and LibreSSL all accept.

Where the key lives:

- The private key is the repository secret `RELEASE_SIGNING_KEY`, a PEM private key. Only
  the release workflow reads it, in its `preflight` and `publish` jobs (below).
- The public key is `packaging/release-signing.pub.pem`. `scripts/install.sh` embeds the
  same bytes as `release_key`, and `docs/operations/production.md` prints them with
  their fingerprint, the SHA-256 of the DER form. `release-key.test.ts` keeps all three
  equal and pins the fingerprint, the way `version.test.ts` keeps the version.

`scripts/sign-release.sh [--pubkey <pub.pem>] <key-file> <dir>` signs every `.tar.gz`,
`.deb` and `.rpm` in `<dir>`, then verifies each signature against
`packaging/release-signing.pub.pem`, or the key `--pubkey` names. A key that does not
match fails the script and leaves no `.sig` behind. `sign-release-script.test.ts` drives
it with throwaway keys. `build-release.sh` and `build-package.sh` never sign and need no
key.

The release workflow (`.github/workflows/release.yml`) has three jobs, and the key exists
only in the last:

- `preflight` fails when the secret is empty, before anything is built: there are no
  unsigned releases. It has no checkout, no action and no permissions.
- `build`, one per target, runs `npm ci`, the build, the tests, `build-release.sh` and
  `build-package.sh`, and uploads the tarball, the packages and their `.sha256` files as
  the workflow artifact `release-<target>`. It gets no secret, and its token is read-only.
- `publish`, one job, checks out the tag for `sign-release.sh`, the public key and the
  installer scripts, and installs nothing: no Node, no `npm ci`. It downloads both
  artifacts into `dist-release/`. It requires two of each kind, a `.sha256` for each
  artifact, and `sha256sum -c` to pass, so an artifact that changed between the jobs is
  never signed. Then it writes the secret to a file under `$RUNNER_TEMP` (outside the
  workspace) with umask 077, runs `sign-release.sh` against the committed public key, and
  removes the file in an `if: always()` step. Nothing echoes the key. A secret that is not
  the private half of the committed key fails the job before anything is published. Last,
  the job attests and publishes. Only this job has `contents: write`, `id-token: write`
  and `attestations: write`.

The key is confined to `publish` because `npm ci` runs every dependency's install script,
and so does whatever the build and the tests load. That code runs in `build`, where there
is no key to read and no token that can change the release. The split does not protect
the build: a malicious dependency can still change the artifacts before `build` writes
their `.sha256`, and `publish` then signs what it was given. The checksums catch a change
between the jobs, not one inside `build`.

`publish` also creates a GitHub build-provenance attestation for each `.tar.gz`, `.deb`
and `.rpm` (`actions/attest-build-provenance`, which needs `id-token: write` and
`attestations: write`). The installer does not read attestations;
`gh attestation verify <file> --repo DartenZie/247-agent` is the second, independent check
the user docs show.

`install.sh` checks the same way for every source, a release download, `--from <url>`
and `--from <file>`, before it unpacks anything: the `.sha256` must match, and the `.sig`
must verify against the embedded key, or against the local PEM file `--pubkey`
(`OA_PUBKEY`) names. The output names a key other than the project's. Nothing downloaded
is ever used as the key, and no other variable changes the trust anchor. A missing
`.sha256` or `.sig`, or a host without `openssl`, stops it unless `--insecure`
(`OA_INSECURE=1`), which goes on with a warning on stderr naming each check it skipped. A
file that is present and does not match stops it with or without `--insecure`. It never
installs `openssl`. The messages name the problem and the file (`no checksum:`,
`no signature:`, `no openssl:`, `checksum mismatch:`, `bad signature:`);
`install-script.test.ts` covers each with each source, through a `curl` shim and a `PATH`
without `openssl`.

Why this scheme: `openssl` is on every host that has `curl` with CA certificates, so the
default `curl | sh` keeps working with no GitHub login and no extra tool. Keyless Sigstore
(attestations alone, or `cosign`) would need `gh` or `cosign` on the server, and a
default install that fails there would teach everyone `--insecure`
(`decisions.md`).

What it protects against: someone who can replace release assets (a stolen token with
`contents: write`, a compromised release) replaces the tarball and its `.sha256`, but
cannot make a `.sig` the embedded key accepts. What it does not: the installer and the
key both come from `main` (`raw.githubusercontent.com/…/main/scripts/install.sh`), so
whoever can push to `main` can change both. The attestation ties an artifact to a
workflow run in this repository; it does not help against a compromised `main` either.
An `install.sh` attached to a release is the copy of that tag; it is not signed, since
the documented source of the installer is the repository.

A local build has no project signature. The Linux rig signs its build with a throwaway
key and installs it with `--pubkey`, which takes the same path as a release;
`docs/operations/production.md` shows the same for an operator's own build.
`howto/release.md` says how to set the secret and how to rotate the key.

## The service check

`scripts/check-service.sh`, shipped as `share/check-service.sh` in the tarball and the
packages, decides whether a start or a restart worked. `Type=notify` makes the restart
return only after `READY=1`, which catches a build that cannot load. It does not catch a
build that dies a moment later. So the script waits `--settle` seconds (default 5), then
requires three things: the unit is active, its `NRestarts` did not change, and
`oa health` answers with neither the dispatcher nor the database `failing`. A
`degraded` status, or a `failing` one that comes only from the connectors, passes with
a warning, and so does a unit whose `KillMode` is `control-group` (the units, above). A
connector whose server is unreachable is not a failed upgrade. It asks
`oa health` up to `--tries` times, one second apart, on the `socket:` that `--config`
(default `/etc/247-agent/agent.yaml`) names, resolved against the file's directory as
the daemon does. Exit 0 when the daemon is up, 1 when it is not, with the reason and
the `journalctl` command on stderr. `check-service-script.test.ts` drives it with a fake
`systemctl` and a fake `oa`.

## The version

`packages/core/src/version.ts` carries `VERSION`; `version.test.ts` keeps it equal to
the root `package.json`. Bump both together. `oa --version` and `247-agent-core
--version` print it, and it is the MCP client version connectors see. Release tags are
`v<version>`; the release workflow refuses a tag that does not match.

## CI

`.github/workflows/ci.yml` on every push to `main` and every pull request: `npm ci`,
build, lint (with shellcheck and actionlint, below), test, `oa validate` on the examples, the docs checker, a release tarball
(`--skip-build`), the packages, and an install of the `.deb` on the runner that checks
the unit is active, `oa health` exits 0, a stopped daemon is restarted by the watchdog,
`sudo oa run hello --wait` succeeds, a `shell` run in flight finishes while a restart
drains it, and, under a drop-in `KillMode=control-group`, a `shell` run whose `sleep` the
restart kills is given back and finishes after the start; then it purges the package.

`.github/workflows/release.yml` on a `v*` tag. `preflight` fails at once without the
`RELEASE_SIGNING_KEY` secret. `build` runs on a `linux-x64` and a `linux-arm64` runner. It
checks the tag against `package.json`, builds, tests, builds the tarball and the packages
for the target, and uploads them. `publish` checks them against their `.sha256` files,
signs them, attests their provenance, and attaches the tarballs, the packages, their
`.sha256` and `.sig` files and the installer scripts to the GitHub release, once, with
generated notes ("Signed releases", above). The secret reaches two steps:
`preflight`'s check that it is set, and `publish`'s signing step, which writes the key
file and runs `sign-release.sh`. The next step removes the file, so no action runs while
it exists. The attestation and the upload come after. `ci.yml` never signs and never
reads the secret. Every `actions/checkout` in both workflows sets
`persist-credentials: false`: no step pushes, so the token does not stay in
`.git/config` for the steps after it.

Every `uses:` in `.github/workflows/` names a full 40-character commit SHA, with the
release tag it was resolved from in a trailing comment (`actions/checkout@<sha> #
v4.4.0`): `actions/checkout`, `actions/setup-node`, `actions/upload-artifact`,
`actions/download-artifact`, `actions/attest-build-provenance` and
`softprops/action-gh-release`. A tag can be moved to other code, and `publish` runs its
actions with `contents: write` in the job that held the signing key; a commit cannot be
moved. To update a pin, resolve the new tag in the action's repository and change the SHA
and the comment together:

```sh
gh api repos/actions/checkout/git/ref/tags/v4.4.0 --jq '.object.type + " " + .object.sha'
```

`commit` gives the SHA to pin. `tag` is an annotated tag: resolve it once more with
`gh api repos/<owner>/<repo>/git/tags/<sha> --jq .object.sha`. Never take a SHA from a
web page or from memory. `.github/dependabot.yml` opens these updates for the
`github-actions` ecosystem: one grouped PR a week for minor and patch releases, and a PR
of its own for a new major version.

`npm run lint` ends with `scripts/lint-shell.sh` (also `npm run lint:shell`). It runs
shellcheck on `scripts/*.sh`, `packaging/scripts/*.sh` and the launchers in `bin/`, each
as the shell its first line names: `#!/bin/sh` as POSIX `sh` (`install.sh`,
`sign-release.sh`, the maintainer scripts, the launchers), `#!/usr/bin/env bash` as
bash. Any other first line fails. It then runs actionlint on the workflows, which passes
each `run:` step to the same shellcheck. A tool that is not on `PATH` is skipped with a
note, so `npm run lint` passes on a machine without them; CI sets
`OA_REQUIRE_LINT_TOOLS=1`, which fails instead. A finding is fixed in the code, or, when
the code is right, disabled for that one command with the reason on the directive:
`# shellcheck disable=SC2016 # the backquotes are literal text`. Install the tools with
`brew install shellcheck actionlint` or from their GitHub releases. CI downloads pinned
releases in a step before the lint and checks each against a SHA-256 in `ci.yml`
(shellcheck v0.12.0, actionlint v1.7.12). Dependabot does not update them. To update one,
take the new asset's digest from `gh api repos/<owner>/<repo>/releases/tags/<tag> --jq
'.assets[] | .name + " " + .digest'`, check it against the downloaded file
(`sha256sum`), and change the URL and the checksum together.

`scripts/linux-test.sh` (`npm run test:linux`) is the local counterpart for a Mac:
lint on the host, then `npm ci`, build, test with `OA_REQUIRE_BWRAP=1` and validate in a
Debian 13 container with bubblewrap; `--systemd=always` also installs the `.deb` and
runs the starter task (`testing.md`). It restarts the unit with a `shell` run in flight
and requires the run to finish in the drain, then checks that `check-service.sh` warns
about a drop-in `KillMode=control-group`. Under that drop-in it restarts the unit with a
`shell` run and a `connector` op in flight (`fake-mcp.ts` from the tree, as a manifest in
`connectors.d/`) and requires the old daemon to give both back (`run.abandoned` with a
`reason`, one `executor.children_killed`, no `run.failed`, no
`connector.restart_scheduled`) and the new one to finish them, without a
`task.<name>.failed`. It then installs the same `.deb` again, which
takes the upgrade path: once with a good config, once with a config the build rejects,
and once with a drop-in `RuntimeMaxSec=2` that stops the daemon after it is ready. The
last two must fail the upgrade. Then it purges the package and checks `install.sh` with
the tarball the same way. The tarball and packages are signed first with a throwaway key
(`sign-release.sh` must refuse that key against the committed public key, then sign
with `--pubkey`), `install.sh` must refuse the build against the embedded key, and every
install after that passes `--pubkey`.

## Cutting a release

`howto/release.md` is the procedure.
