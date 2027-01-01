#!/usr/bin/env bash
# Writes a signed apt repository of the command line's .deb packages, to
# serve as it is: <directory>/{pool/,dists/stable/,nightmill.asc}.
#   build-apt-repo.sh <directory> <package.deb>...
# The key to sign with is in APT_SIGNING_KEY (armored, without a
# passphrase); it is imported into a keyring of its own and deleted after.
set -euo pipefail
[ $# -ge 2 ] || { sed -n '4p' "$0" >&2; exit 2; }
[ -n "${APT_SIGNING_KEY:-}" ] || { echo "APT_SIGNING_KEY is not set" >&2; exit 1; }
command -v apt-ftparchive >/dev/null || { echo "apt-ftparchive is missing: install apt-utils" >&2; exit 1; }
repo=$1
shift
mkdir -p "$repo/pool/main"
for deb in "$@"; do cp "$deb" "$repo/pool/main/"; done

GNUPGHOME=$(mktemp -d)
export GNUPGHOME
trap 'rm -rf "$GNUPGHOME"' EXIT
printf '%s\n' "$APT_SIGNING_KEY" | gpg --batch --quiet --import
key=$(gpg --batch --list-secret-keys --with-colons | awk -F: '$1 == "fpr" { print $10; exit }')
[ -n "$key" ] || { echo "APT_SIGNING_KEY holds no private key" >&2; exit 1; }

cd "$repo"
# Each architecture's list also names the packages for all (the command line
# on Node.js, of releases before 0.11).
for architecture in all amd64 arm64; do
  mkdir -p "dists/stable/main/binary-$architecture"
  apt-ftparchive --arch "$architecture" packages pool > "dists/stable/main/binary-$architecture/Packages"
  gzip -9kf "dists/stable/main/binary-$architecture/Packages"
done
apt-ftparchive \
  -o APT::FTPArchive::Release::Origin=nightmill \
  -o APT::FTPArchive::Release::Label=nightmill \
  -o APT::FTPArchive::Release::Suite=stable \
  -o APT::FTPArchive::Release::Codename=stable \
  -o APT::FTPArchive::Release::Architectures="all amd64 arm64" \
  -o APT::FTPArchive::Release::Components=main \
  release dists/stable > dists/stable/Release
gpg --batch --yes --local-user "$key" --clearsign -o dists/stable/InRelease dists/stable/Release
gpg --batch --yes --local-user "$key" --armor --detach-sign -o dists/stable/Release.gpg dists/stable/Release
gpg --batch --armor --export "$key" > nightmill.asc
echo "apt repository in $repo, signed by $key"
