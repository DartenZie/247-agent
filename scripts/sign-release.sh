#!/bin/sh
# Signs every release tarball, .deb and .rpm in a directory, then checks each signature
# against a public key, so a signing key that is not the project's fails here and not on
# a user's server (docs/internal/packaging.md, "Signed releases").
#
#   scripts/sign-release.sh [--pubkey <pub.pem>] <key-file> <dir>
#
# <key-file> is a PEM private key (`openssl genpkey -algorithm EC -pkeyopt
# ec_paramgen_curve:P-256`). Each <artifact> gets <artifact>.sig, a DER signature over the
# artifact itself (`openssl dgst -sha256 -sign`). The check uses
# packaging/release-signing.pub.pem unless --pubkey names another key, as the Linux rig
# does for a local build it signs with a throwaway key. On a failed check it removes the
# .sig files it wrote. It never prints the key.
set -eu

die() { printf 'sign-release.sh: %s\n' "$*" >&2; exit 1; }
usage() { printf 'usage: scripts/sign-release.sh [--pubkey <pub.pem>] <key-file> <dir>\n' >&2; exit 2; }

pubkey=$(cd "$(dirname "$0")/.." && pwd)/packaging/release-signing.pub.pem
while [ $# -gt 0 ]; do
  case $1 in
    --pubkey) [ $# -ge 2 ] || usage; pubkey=$2; shift 2 ;;
    -h|--help) usage ;;
    -*) usage ;;
    *) break ;;
  esac
done
[ $# -eq 2 ] || usage
key=$1
dir=$2

command -v openssl > /dev/null 2>&1 || die "openssl is required"
[ -s "$key" ] || die "no signing key: $key is missing or empty"
[ -f "$pubkey" ] || die "no such public key: $pubkey"
[ -d "$dir" ] || die "no such directory: $dir"

# Removes every artifact's .sig in the directory, so a failed run leaves nothing to publish.
unsign() {
  for signed in "$dir"/*.tar.gz "$dir"/*.deb "$dir"/*.rpm; do rm -f "$signed.sig"; done
}
count=0
for artifact in "$dir"/*.tar.gz "$dir"/*.deb "$dir"/*.rpm; do
  [ -f "$artifact" ] || continue
  rm -f "$artifact.sig"
  if ! openssl dgst -sha256 -sign "$key" -out "$artifact.sig" "$artifact" > /dev/null; then
    unsign
    die "cannot sign $artifact with $key (is it a PEM private key?)"
  fi
  if ! openssl dgst -sha256 -verify "$pubkey" -signature "$artifact.sig" "$artifact" > /dev/null 2>&1; then
    unsign
    die "the signature of $artifact does not verify against $pubkey: the signing key is not the private half of that public key (no .sig was kept)"
  fi
  count=$((count + 1))
done
[ $count -gt 0 ] || die "nothing to sign in $dir (no .tar.gz, .deb or .rpm)"
printf 'signed %s artifacts in %s, each verified against %s\n' "$count" "$dir" "$pubkey"
