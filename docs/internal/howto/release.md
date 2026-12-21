# Cut a release

A release is a tag; CI builds and attaches everything (`../packaging.md`).

1. **Check the signing key.** The release workflow fails without the repository secret
   `RELEASE_SIGNING_KEY`, the private half of `packaging/release-signing.pub.pem`
   (`../packaging.md`, "Signed releases"). Done when
   `gh secret list --repo DartenZie/247-agent` lists it. Without it, the `preflight` job
   fails before anything is built. A secret that does not match the public key fails the
   `publish` job at the signing step, before anything is published.
2. **Start from a green `main`.** The CI run of the commit you will tag passed. Done
   when `gh run list --branch main --limit 1` shows success for that commit.
3. **Bump the version** in `packages/core/src/version.ts` and the root `package.json`,
   together, to the same value. Done when `npm test` passes (`version.test.ts` compares
   them) and `node packages/cli/dist/main.js --version` prints the new value after
   `npm run build`.
4. **Check the user docs for the version** where they quote it: the install page's
   download commands name a tarball and a package file. Done when
   `grep -rn "0\.[0-9]\+\.[0-9]\+" docs --include=*.md` shows only the new version or
   placeholders.
5. **Build what CI will build**, on this machine: `npm run release` and `npm run
   package` (or `npm run test:linux -- --systemd=always`, which also installs the
   `.deb`). Done when both scripts exit 0 and `dist-release/` holds the tarball, the
   `.deb`, the `.rpm` and their `.sha256` files.
6. **Commit the bump** with the message `Release v<version>` and push it. Done when CI
   is green on that commit.
7. **Tag and push the tag**: `git tag v<version> && git push origin v<version>`. The
   `release` workflow runs three jobs. `preflight` checks that the secret is set. `build`
   runs once per target with no secret and a read-only token, so a dependency's install
   script never runs next to the key. `publish` checks the artifacts against their
   `.sha256` files, signs, attests and publishes (`../packaging.md`, "Signed releases").
   `build` refuses a tag that does not match `package.json`. If only `publish` failed,
   re-run the failed jobs (`gh run rerun <id> --failed`) within 7 days, while the build
   artifacts are kept. Done when the `release` workflow finishes and the GitHub release
   of that tag lists, for both `linux-x64` and `linux-arm64`, the tarball, the `.deb`,
   the `.rpm`, their `.sha256` and `.sig` files, and once `install.sh` and `uninstall.sh`,
   and
   `gh attestation verify <file> --repo DartenZie/247-agent` passes on a downloaded
   tarball.
8. **Prove the artefacts.** On a Linux host or in the container
   (`scripts/linux-test.sh --systemd=always` with the released `.deb`), or with the
   installer against the release: `curl -fsSL
   https://raw.githubusercontent.com/DartenZie/247-agent/main/scripts/install.sh | sh`
   then `sudo oa run hello --wait`. Done when the installer prints `checksum ok` and
   `signature ok (the 247-agent release key)`, the run succeeds and `oa --version`
   prints the new version.
9. **Report** with the verification block the `verify` skill asks for.

## Rotate the signing key

Rotate when the private key may have leaked, or when whoever held it should no longer
sign. Never tag while the secret and the committed public key disagree: the release
fails at the signing step.

1. **Make a new pair** on a trusted machine, outside any checkout:
   `openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out release.key`,
   then `openssl pkey -in release.key -pubout -out release.pub`. Print the fingerprint
   with `openssl pkey -pubin -in release.pub -outform DER | sha256sum`. Done when both
   files exist.
2. **Replace the secret**: `gh secret set RELEASE_SIGNING_KEY --repo
   DartenZie/247-agent < release.key`. Done when `gh secret list` shows it updated now.
3. **Replace the public key in one commit on `main`**: `packaging/release-signing.pub.pem`,
   the `release_key` block in `scripts/install.sh`, the key and the fingerprint (both
   places) in `docs/operations/production.md`, and the pinned fingerprint in
   `packages/core/src/release-key.test.ts`. Done when `npm test` passes and
   `scripts/sign-release.sh release.key <dir>` on a directory with a test tarball exits
   0 against the committed key.
4. **Destroy the private key file** once the secret is set. Done when `release.key` is
   gone from the machine.
5. **Cut the next release** as above. Done when its `install.sh` run prints
   `signature ok`.

What an operator sees: an `install.sh` fetched from `main` after the commit trusts only
the new key, so it refuses a release signed before the rotation (`bad signature: …`);
install such a release with an older copy of `install.sh` or verify it by hand with the
old key. An old copy of `install.sh`, saved before the rotation, refuses every release
signed after it with the same `bad signature` message; fetching the installer again from
`main` fixes it. A rotation after a leak should also re-sign or delete the releases the
old key signed, since the leaked key can sign a replacement for any of them.
