#!/usr/bin/env bash
# Packs the developer command line (packages/client) of a release, built
# with tsc before: an archive for any system with Node.js, a .deb, an .rpm
# if rpmbuild is there, a Homebrew formula and an installer. Given the
# directory of the binaries scripts/build-cli-binary.sh packed on each system,
# the .deb, .rpm and formula hold those instead, and need no Node.js.
#   package-client.sh <version> <output directory> [<binaries directory>]
# It needs Node.js 18.19 or newer where it runs, and nothing else.
set -euo pipefail
[ $# = 2 ] || [ $# = 3 ] || { sed -n '7p' "$0" >&2; exit 2; }
version=$1 out=$2 binaries=${3:-}
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9a-z.]+)?$ ]] || { echo "not a version: $version" >&2; exit 1; }
root=$(cd "$(dirname "$0")/.." && pwd)
client=$root/packages/client
[ -f "$client/dist/bin.js" ] || { echo "build the client first: pnpm exec tsc --build packages/client" >&2; exit 1; }
repository=${GITHUB_REPOSITORY:-JeremiasEh/nightmill}
base_url="https://github.com/$repository/releases/download/v$version"
summary="Command line for nightmill: follow tickets and runs, and decide gates"
description=" Signs in to a nightmill through the browser, lists tickets, shows and
 follows the logs of runs, and approves or sends back work at its gates."
mkdir -p "$out"
out=$(cd "$out" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# One layout everywhere: <prefix>/dist/*.js, <prefix>/package.json, and
# bin/nightmill linked to dist/bin.js. Node follows the link to find the rest.
stage() {
  local into=$1
  mkdir -p "$into/dist" "$into/bin"
  find "$client/dist" -maxdepth 1 -name '*.js' ! -name '*.test.js' -exec cp {} "$into/dist/" \;
  node -e '
    const [from, to, version] = process.argv.slice(1);
    const pkg = JSON.parse(require("fs").readFileSync(from, "utf8"));
    const kept = { name: "nightmill-cli", version, description: pkg.description, license: pkg.license,
      type: pkg.type, engines: pkg.engines, bin: pkg.bin };
    require("fs").writeFileSync(to, JSON.stringify(kept, null, 2) + "\n");
  ' "$client/package.json" "$into/package.json" "$version"
  cp "$root/LICENSE" "$into/LICENSE"
  chmod 0755 "$into/dist/bin.js"
  ln -s ../dist/bin.js "$into/bin/nightmill"
}

# The archive: unpack anywhere, put bin/ on the PATH. Kept with binaries too,
# for systems that have none, such as FreeBSD or Linux on RISC-V.
stage "$work/nightmill-cli"
tar -C "$work" --owner=0 --group=0 --numeric-owner -czf "$out/nightmill-cli-$version.tar.gz" nightmill-cli
archive_sha256=$(sha256sum "$out/nightmill-cli-$version.tar.gz" | cut -d' ' -f1)

# The binaries, as built on each system: all of them, or none.
declare -A binary_sha256=()
binary_sha256s=
if [ -n "$binaries" ]; then
  for platform in linux-x64 linux-arm64 darwin-x64 darwin-arm64; do
    file=$binaries/nightmill-$version-$platform.tar.gz
    [ -f "$file" ] || { echo "missing: $file" >&2; exit 1; }
    cp "$file" "$out/"
    binary_sha256[$platform]=$(sha256sum "$file" | cut -d' ' -f1)
    binary_sha256s="$binary_sha256s $platform=${binary_sha256[$platform]}"
  done
  binary_sha256s=${binary_sha256s# }
  windows=$binaries/nightmill-$version-windows-x64.zip
  [ -f "$windows" ] || { echo "missing: $windows" >&2; exit 1; }
  cp "$windows" "$out/"
  for platform in linux-x64 linux-arm64; do
    mkdir -p "$work/bin-$platform"
    tar -xzf "$binaries/nightmill-$version-$platform.tar.gz" -C "$work/bin-$platform" --strip-components=1
  done
fi

# Debian and Ubuntu: sudo apt install ./nightmill-cli_<version>_<architecture>.deb
deb_version=${version//-/\~}
# deb <architecture> <Depends line or nothing> <fills the tree under $1>
deb() {
  local architecture=$1 depends=$2 fill=$3
  local tree=$work/deb-$architecture
  mkdir -p "$tree/usr/bin" "$tree/DEBIAN" "$tree/usr/share/doc/nightmill-cli"
  "$fill" "$tree"
  cp "$root/LICENSE" "$tree/usr/share/doc/nightmill-cli/copyright"
  {
    echo "Package: nightmill-cli"
    echo "Version: $deb_version"
    echo "Architecture: $architecture"
    echo "Maintainer: nightmill <noreply@nightmill.io>"
    [ -z "$depends" ] || echo "Depends: $depends"
    echo "Section: devel"
    echo "Priority: optional"
    echo "Homepage: https://nightmill.io"
    echo "Description: $summary"
    echo "$description"
  } > "$tree/DEBIAN/control"
  dpkg-deb --root-owner-group -Zxz --build "$tree" "$out/nightmill-cli_${deb_version}_${architecture}.deb" >/dev/null
}
node_tree() {
  stage "$1/usr/lib/nightmill-cli"
  rm -r "$1/usr/lib/nightmill-cli/bin" "$1/usr/lib/nightmill-cli/LICENSE"
  ln -s ../lib/nightmill-cli/dist/bin.js "$1/usr/bin/nightmill"
}
amd64_tree() { install -m 0755 "$work/bin-linux-x64/nightmill" "$1/usr/bin/nightmill"; }
arm64_tree() { install -m 0755 "$work/bin-linux-arm64/nightmill" "$1/usr/bin/nightmill"; }
if [ -n "$binaries" ]; then
  deb amd64 "" amd64_tree
  deb arm64 "" arm64_tree
else
  deb all "nodejs (>= 18.19)" node_tree
fi

# Fedora, RHEL and openSUSE: sudo dnf install ./nightmill-cli-<version>.<architecture>.rpm
# rpm <architecture> <Requires line or nothing> <%install lines>
rpm() {
  local architecture=$1 requires=$2 install=$3
  local top=$work/rpm-$architecture
  mkdir -p "$top/SOURCES"
  cp -a "$work/nightmill-cli" "$top/SOURCES/"
  [ -z "$binaries" ] || cp -a "$work/bin-linux-x64" "$work/bin-linux-arm64" "$top/SOURCES/"
  {
    echo "Name: nightmill-cli"
    echo "Version: $rpm_version"
    echo "Release: ${rpm_release//-/.}"
    echo "Summary: $summary"
    echo "License: Apache-2.0"
    echo "URL: https://nightmill.io"
    [ "$architecture" != noarch ] || echo "BuildArch: noarch"
    [ -z "$requires" ] || echo "Requires: $requires"
    # Not stripped, nor its build id changed: the binary carries the client at its end.
    echo "%global __os_install_post %{nil}"
    echo "%global debug_package %{nil}"
    echo "%global _build_id_links none"
    echo "%global __requires_exclude ^/usr/bin/env\$"
    echo
    echo "%description"
    echo "$description" | sed 's/^ //'
    echo
    echo "%install"
    echo "mkdir -p %{buildroot}/usr/bin %{buildroot}/usr/share/licenses/nightmill-cli"
    echo "$install"
    echo "cp %{_sourcedir}/nightmill-cli/LICENSE %{buildroot}/usr/share/licenses/nightmill-cli/"
    echo
    echo "%files"
    echo "/usr/bin/nightmill"
    [ -n "$binaries" ] || echo "/usr/lib/nightmill-cli"
    echo "%license /usr/share/licenses/nightmill-cli/LICENSE"
  } > "$top/nightmill-cli.spec"
  rpmbuild --quiet --target "$architecture-linux" --define "_topdir $top" --define "_rpmdir $top/out" \
    --define "_dbpath $work/rpmdb-$architecture" -bb "$top/nightmill-cli.spec"
  find "$top/out" -name '*.rpm' -exec cp {} "$out/" \;
}
if command -v rpmbuild >/dev/null; then
  rpm_version=${version%%-*}
  rpm_release=1
  [[ $version == *-* ]] && rpm_release="0.${version#*-}"
  if [ -n "$binaries" ]; then
    rpm x86_64 "" "install -m 0755 %{_sourcedir}/bin-linux-x64/nightmill %{buildroot}/usr/bin/nightmill"
    rpm aarch64 "" "install -m 0755 %{_sourcedir}/bin-linux-arm64/nightmill %{buildroot}/usr/bin/nightmill"
  else
    rpm noarch "nodejs >= 18.19" "mkdir -p %{buildroot}/usr/lib/nightmill-cli
cp -a %{_sourcedir}/nightmill-cli/dist %{_sourcedir}/nightmill-cli/package.json %{buildroot}/usr/lib/nightmill-cli/
ln -s ../lib/nightmill-cli/dist/bin.js %{buildroot}/usr/bin/nightmill"
  fi
else
  echo "rpmbuild is not installed: no .rpm" >&2
fi

# Homebrew, for a tap: brew install <tap>/nightmill
if [ -n "$binaries" ]; then
  cat > "$out/nightmill.rb" <<EOF
class Nightmill < Formula
  desc "$summary"
  homepage "https://nightmill.io"
  version "$version"
  license "Apache-2.0"

  on_macos do
    on_arm do
      url "$base_url/nightmill-$version-darwin-arm64.tar.gz"
      sha256 "${binary_sha256[darwin-arm64]}"
    end
    on_intel do
      url "$base_url/nightmill-$version-darwin-x64.tar.gz"
      sha256 "${binary_sha256[darwin-x64]}"
    end
  end

  on_linux do
    on_arm do
      url "$base_url/nightmill-$version-linux-arm64.tar.gz"
      sha256 "${binary_sha256[linux-arm64]}"
    end
    on_intel do
      url "$base_url/nightmill-$version-linux-x64.tar.gz"
      sha256 "${binary_sha256[linux-x64]}"
    end
  end

  def install
    bin.install "nightmill"
  end

  test do
    assert_equal "$version", shell_output("#{bin}/nightmill --version").strip
  end
end
EOF
else
  cat > "$out/nightmill.rb" <<EOF
class Nightmill < Formula
  desc "$summary"
  homepage "https://nightmill.io"
  url "$base_url/nightmill-cli-$version.tar.gz"
  sha256 "$archive_sha256"
  license "Apache-2.0"

  depends_on "node"

  def install
    libexec.install "dist", "package.json"
    bin.install_symlink libexec/"dist/bin.js" => "nightmill"
  end

  test do
    assert_equal "$version", shell_output("#{bin}/nightmill --version").strip
  end
end
EOF
fi

# Linux and macOS: curl -fsSL <release>/install-cli.sh | sh
sed -e "s|^version=@VERSION@$|version=$version|" \
  -e "s|^archive_sha256=@ARCHIVE_SHA256@$|archive_sha256=$archive_sha256|" \
  -e "s|^base_url=@BASE_URL@$|base_url=$base_url|" \
  -e "s|^binary_sha256s=@BINARY_SHA256S@$|binary_sha256s=\"$binary_sha256s\"|" \
  "$client/install.sh" > "$out/install-cli.sh"
grep -q "^archive_sha256=$archive_sha256$" "$out/install-cli.sh" && ! grep -q "@[A-Z0-9_]*@" "$out/install-cli.sh" ||
  { echo "the client's installer template has changed" >&2; exit 1; }
chmod +x "$out/install-cli.sh"
ls -1 "$out"
