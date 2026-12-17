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

# The deployment's files must be there for Docker in the VM.
if ! colima ssh --profile "$vm_profile" -- test -r "$PWD/compose.yaml" </dev/null; then
  colima ssh --profile "$vm_profile" -- sh -c 'mount | grep -e " / " -e 9p -e virtiofs -e sshfs' </dev/null >&2 || true
  fail "the VM does not see $PWD; Colima shares your home directory unless its configuration says otherwise"
fi

# gVisor in the VM, this version, checked. Docker calls it for each run. It is
# fetched and checked here, and goes into the VM unpacked, through ssh.
installed=$(colima ssh --profile "$vm_profile" -- cat /usr/local/lib/gvisor/version </dev/null 2>/dev/null || true)
if [ "$installed" != "$gvisor_version" ]; then
  echo "installing gVisor $gvisor_version in the VM"
  case $(colima ssh --profile "$vm_profile" -- uname -m </dev/null) in
    x86_64) gvisor_arch=x86_64 gvisor_sha512=$gvisor_sha512_x86_64 ;;
    aarch64 | arm64) gvisor_arch=aarch64 gvisor_sha512=$gvisor_sha512_aarch64 ;;
    *) fail "gVisor does not run on this VM's processor" ;;
  esac
  gvisor_work=$(mktemp -d)
  curl -fsSL --retry 3 -o "$gvisor_work/gvisor.tar.bz2" \
    "https://storage.googleapis.com/gvisor/releases/release/$gvisor_version/$gvisor_arch/gvisor.tar.bz2" ||
    fail "cannot download gVisor"
  if command -v sha512sum >/dev/null; then
    gvisor_sum=$(sha512sum "$gvisor_work/gvisor.tar.bz2" | cut -d' ' -f1)
  else
    gvisor_sum=$(shasum -a 512 "$gvisor_work/gvisor.tar.bz2" | cut -d' ' -f1)
  fi
  [ "$gvisor_sum" = "$gvisor_sha512" ] || fail "the download of gVisor does not match its checksum"
  mkdir "$gvisor_work/gvisor"
  tar -xjf "$gvisor_work/gvisor.tar.bz2" -C "$gvisor_work/gvisor"
  echo "$gvisor_version" > "$gvisor_work/gvisor/version"
  COPYFILE_DISABLE=1 tar -cf - -C "$gvisor_work/gvisor" . |
    colima ssh --profile "$vm_profile" -- sudo sh -c 'set -e; cd /usr/local/lib; rm -rf gvisor.new; mkdir gvisor.new; tar -xf - -C gvisor.new --no-same-owner; chown -R root:root gvisor.new; rm -rf gvisor; mv gvisor.new gvisor' ||
    { rm -rf "$gvisor_work"; fail "gVisor could not be installed in the VM"; }
  rm -rf "$gvisor_work"
fi

export DOCKER_CONTEXT=$vm_context
docker info --format '{{range $name, $_ := .Runtimes}}{{println $name}}{{end}}' | grep -x runsc >/dev/null ||
  fail "Docker in the VM does not know gVisor; check $vm_config (docker.runtimes.runsc)"
# Paths in the VM, where the containers run.
socket=/var/run/docker.sock
docker_gid=$(colima ssh --profile "$vm_profile" -- stat -c %g "$socket") ||
  fail "cannot read the Docker socket in the VM"
