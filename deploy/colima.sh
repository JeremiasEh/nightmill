# Sourced by setup.sh on macOS, where gVisor cannot run: nightmill runs in a
# small Linux VM instead, the Colima profile `nightmill`, with its own Docker
# and gVisor. Your home directory is shared with the VM, so the deployment
# must be in it. NIGHTMILL_VM=colima does the same on Linux, for testing.
#
# Sets: DOCKER_CONTEXT (exported), socket, docker_gid, vm_context.

vm_profile=${NIGHTMILL_VM_PROFILE:-nightmill}
vm_context=colima-$vm_profile
gvisor_version=20261214.0
gvisor_sha512_x86_64=d35b77097cb495e00b506532a66fd0459563cf20aee32df660eed4c51da48f4f39af2551b30cdca0d4e68c51c421ea78a92da22d6e6d4655d756887df9298181
gvisor_sha512_aarch64=0afc778f8fb97022db7de6f8cabff82c2d9e588b3630126634f2b2e0c3f3e97dc76994ee015fad0a3d611386ea445e9fdb4d84dafca63528c29abbd1fcb6f09d

command -v colima >/dev/null ||
  fail "nightmill runs in a Linux VM here, with Colima: brew install colima docker docker-compose"
case "$PWD/" in
  "$HOME"/*) ;;
  *) fail "the deployment must be inside your home directory, which the VM shares; it is in $PWD" ;;
esac

vm_config=${COLIMA_HOME:-$HOME/.colima}/$vm_profile/colima.yaml
if [ ! -e "$vm_config" ]; then
  if [ "$(uname)" = Darwin ]; then
    [ "$(sw_vers -productVersion | cut -d. -f1)" -ge 13 ] || fail "macOS 13 or later is required"
    vm_type=vz mount_type=virtiofs
  else
    vm_type=qemu mount_type=9p
  fi
  mkdir -p "$(dirname "$vm_config")"
  # Docker in the VM knows gVisor as `runsc`; the binaries come below.
  cat > "$vm_config" <<YAML
# Written by nightmill's setup.sh: the VM that nightmill runs in.
# CPUs and memory may be changed; then \`colima restart $vm_profile\`.
cpu: ${NIGHTMILL_VM_CPUS:-4}
memory: ${NIGHTMILL_VM_MEMORY_GB:-8}
disk: ${NIGHTMILL_VM_DISK_GB:-60}
arch: host
runtime: docker
autoActivate: false
vmType: $vm_type
mountType: $mount_type
kubernetes:
  enabled: false
docker:
  runtimes:
    runsc:
      path: /usr/local/lib/gvisor/runsc
YAML
  echo "created the VM's configuration: $vm_config"
fi

if ! colima status --profile "$vm_profile" >/dev/null 2>&1; then
  echo "starting the VM (Colima profile $vm_profile); the first time takes a few minutes"
  colima start --profile "$vm_profile" || fail "the VM did not start"
fi

# gVisor in the VM, this version, checked. Docker calls it for each run. The
# script goes in as one argument, encoded; nothing reads stdin.
gvisor_script() {
  cat <<'SH'
set -eu
version=$1 dir=/usr/local/lib/gvisor
[ "$(cat "$dir/version" 2>/dev/null)" != "$version" ] || exit 0
case $(uname -m) in
  x86_64) arch=x86_64 sum=$2 ;;
  aarch64 | arm64) arch=aarch64 sum=$3 ;;
  *) echo "gVisor does not run on $(uname -m)" >&2; exit 1 ;;
esac
echo "installing gVisor $version in the VM"
if ! command -v bzip2 >/dev/null; then
  apt-get update -q >/dev/null </dev/null && DEBIAN_FRONTEND=noninteractive apt-get install -y -q bzip2 >/dev/null </dev/null
fi
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
curl -fsSL --retry 3 --max-time 600 -o "$work/gvisor.tar.bz2" \
  "https://storage.googleapis.com/gvisor/releases/release/$version/$arch/gvisor.tar.bz2" </dev/null
echo "$sum  $work/gvisor.tar.bz2" | sha512sum -c --quiet -
mkdir "$work/gvisor"
tar -xjf "$work/gvisor.tar.bz2" -C "$work/gvisor" </dev/null
echo "$version" > "$work/gvisor/version"
rm -rf "$dir.old"
if [ -e "$dir" ]; then mv "$dir" "$dir.old"; fi
mv "$work/gvisor" "$dir"
rm -rf "$dir.old"
SH
}
vm_script=$(gvisor_script | base64 | tr -d '\n')
colima ssh --profile "$vm_profile" -- sh -c "echo $vm_script | base64 -d > /tmp/install-gvisor.sh && \
  sudo sh /tmp/install-gvisor.sh $gvisor_version $gvisor_sha512_x86_64 $gvisor_sha512_aarch64" </dev/null ||
  fail "gVisor could not be installed in the VM"
# The deployment's files must be there for Docker in the VM.
colima ssh --profile "$vm_profile" -- test -r "$PWD/compose.yaml" </dev/null ||
  fail "the VM does not see $PWD; Colima shares your home directory unless its configuration says otherwise"

export DOCKER_CONTEXT=$vm_context
docker info --format '{{range $name, $_ := .Runtimes}}{{println $name}}{{end}}' | grep -x runsc >/dev/null ||
  fail "Docker in the VM does not know gVisor; check $vm_config (docker.runtimes.runsc)"
# Paths in the VM, where the containers run.
socket=/var/run/docker.sock
docker_gid=$(colima ssh --profile "$vm_profile" -- stat -c %g "$socket") ||
  fail "cannot read the Docker socket in the VM"
