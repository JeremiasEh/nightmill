#!/usr/bin/env bash
# Packs the developer command line (packages/client) of a release, built
# with tsc before: an archive for any system with Node.js, a .deb, an .rpm
# if rpmbuild is there, a Homebrew formula and an installer.
#   package-client.sh <version> <output directory>
# It needs Node.js 18.19 or newer where it runs, and nothing else.
set -euo pipefail
[ $# = 2 ] || { sed -n '5p' "$0" >&2; exit 2; }
version=$1 out=$2
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9a-z.]+)?$ ]] || { echo "not a version: $version" >&2; exit 1; }
root=$(cd "$(dirname "$0")/.." && pwd)
client=$root/packages/client
[ -f "$client/dist/bin.js" ] || { echo "build the client first: pnpm exec tsc --build packages/client" >&2; exit 1; }
repository=${GITHUB_REPOSITORY:-JeremiasEh/nightmill}
base_url="https://github.com/$repository/releases/download/v$version"
summary="Command line for nightmill: follow tickets and runs, and decide gates"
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

# The archive: unpack anywhere, put bin/ on the PATH.
stage "$work/nightmill-cli"
tar -C "$work" --owner=0 --group=0 --numeric-owner -czf "$out/nightmill-cli-$version.tar.gz" nightmill-cli
archive_sha256=$(sha256sum "$out/nightmill-cli-$version.tar.gz" | cut -d' ' -f1)

# Debian and Ubuntu: sudo apt install ./nightmill-cli_<version>_all.deb
deb_version=${version//-/\~}
deb=$work/deb
stage "$deb/usr/lib/nightmill-cli"
mkdir -p "$deb/usr/bin" "$deb/DEBIAN" "$deb/usr/share/doc/nightmill-cli"
rm -r "$deb/usr/lib/nightmill-cli/bin"
ln -s ../lib/nightmill-cli/dist/bin.js "$deb/usr/bin/nightmill"
mv "$deb/usr/lib/nightmill-cli/LICENSE" "$deb/usr/share/doc/nightmill-cli/copyright"
cat > "$deb/DEBIAN/control" <<EOF
Package: nightmill-cli
Version: $deb_version
Architecture: all
Maintainer: nightmill <noreply@nightmill.io>
Depends: nodejs (>= 18.19)
Section: devel
Priority: optional
Homepage: https://nightmill.io
Description: $summary
 Signs in to a nightmill through the browser, lists tickets, shows and
 follows the logs of runs, and approves or sends back work at its gates.
EOF
dpkg-deb --root-owner-group -Zxz --build "$deb" "$out/nightmill-cli_${deb_version}_all.deb" >/dev/null

# Fedora, RHEL and openSUSE: sudo dnf install ./nightmill-cli-<version>.noarch.rpm
if command -v rpmbuild >/dev/null; then
  rpm_version=${version%%-*}
  rpm_release=1
  [[ $version == *-* ]] && rpm_release="0.${version#*-}"
  mkdir -p "$work/rpm/SOURCES"
  cp -a "$work/nightmill-cli" "$work/rpm/SOURCES/"
  cat > "$work/rpm/nightmill-cli.spec" <<EOF
Name: nightmill-cli
Version: $rpm_version
Release: ${rpm_release//-/.}
Summary: $summary
License: Apache-2.0
URL: https://nightmill.io
BuildArch: noarch
Requires: nodejs >= 18.19
%global __os_install_post %{nil}
%global __requires_exclude ^/usr/bin/env\$

%description
Signs in to a nightmill through the browser, lists tickets, shows and
follows the logs of runs, and approves or sends back work at its gates.

%install
mkdir -p %{buildroot}/usr/lib/nightmill-cli %{buildroot}/usr/bin
cp -a %{_sourcedir}/nightmill-cli/dist %{_sourcedir}/nightmill-cli/package.json %{buildroot}/usr/lib/nightmill-cli/
ln -s ../lib/nightmill-cli/dist/bin.js %{buildroot}/usr/bin/nightmill
mkdir -p %{buildroot}/usr/share/licenses/nightmill-cli
cp %{_sourcedir}/nightmill-cli/LICENSE %{buildroot}/usr/share/licenses/nightmill-cli/

%files
/usr/lib/nightmill-cli
/usr/bin/nightmill
%license /usr/share/licenses/nightmill-cli/LICENSE
EOF
  rpmbuild --quiet --define "_topdir $work/rpm" --define "_rpmdir $work/rpm/out" --define "_dbpath $work/rpmdb" \
    -bb "$work/rpm/nightmill-cli.spec"
  find "$work/rpm/out" -name '*.rpm' -exec cp {} "$out/" \;
else
  echo "rpmbuild is not installed: no .rpm" >&2
fi

# Homebrew, for a tap: brew install <tap>/nightmill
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

# Anything else with Node.js: curl -fsSL <release>/install-cli.sh | sh
sed -e "s|^version=@VERSION@$|version=$version|" \
  -e "s|^archive_sha256=@ARCHIVE_SHA256@$|archive_sha256=$archive_sha256|" \
  -e "s|^base_url=@BASE_URL@$|base_url=$base_url|" \
  "$client/install.sh" > "$out/install-cli.sh"
grep -q "^archive_sha256=$archive_sha256$" "$out/install-cli.sh" ||
  { echo "the client's installer template has changed" >&2; exit 1; }
chmod +x "$out/install-cli.sh"
ls -1 "$out"
