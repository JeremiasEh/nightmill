#!/usr/bin/env bash
# Creates a local Kubernetes cluster for trying and testing nightmill's Helm
# chart: kind, with gVisor as the RuntimeClass `gvisor` and a registry at
# localhost:5001 that the cluster pulls from. Needs Docker and gVisor on this
# host (scripts/install-gvisor.sh); fetches kind if it is missing.
#
# The network plugin is Calico, which enforces network policies on all of a
# pod's traffic, also to the node it runs on (where the API server of a
# one-node cluster listens). kind's own plugin does not, so nightmill's runner
# would refuse to start. NETWORK_PLUGIN=kindnet keeps kind's own.
#
#   scripts/kind-cluster.sh [name]     creates the cluster (default: nightmill)
set -euo pipefail

name=${1:-nightmill}
kind_version=v0.33.0
kind_sha256=aee6151561422756b764a4ae28e7f44cda5af5a9eead3cc9985112b1de8d8e0d
node_image=kindest/node:v1.37.0@sha256:a1ed56cfb0e7b93589bdf97c8cd566405a265939e3620fc4f5de89adff580ae5
registry_image=registry:2@sha256:a3d8aaa63ed8681a604f1dea0aa03f100d5895b6a58ace528858a7b332415373
calico_version=v3.33.1
calico_sha256=3368e62807b949438842e31f46c9b6df741731b4c755d0a622dd062b2cb20495
# Its images, which the manifest names by tag only.
calico_images=(
  calico@sha256:fc7c26a079896ada2bea3b0bd7732430e0b095a9af726ed2150fe0894d748d4b
  node@sha256:1820b229f4aa6192bd2fc73930fcebd724387e6b8ff944c45061e81529bbd337
  third-party-cni-plugins@sha256:3e1f07559df83c36cc3ff6db7d288e8893893ea9517434d5d9cf1e326737b6f3
)
network_plugin=${NETWORK_PLUGIN:-calico}

# This version of kind, checked, unless KIND names one.
kind=${KIND:-${RUNNER_TEMP:-/tmp}/kind-$kind_version}
if [ ! -x "$kind" ]; then
  curl -fsSL -o "$kind.part" "https://github.com/kubernetes-sigs/kind/releases/download/$kind_version/kind-linux-amd64"
  echo "$kind_sha256  $kind.part" | sha256sum -c --quiet -
  chmod +x "$kind.part"
  mv "$kind.part" "$kind"
fi

# RUNSC names another runsc, with containerd-shim-runsc-v1 beside it.
runsc=${RUNSC:-$(command -v runsc)} || { echo "gVisor is missing: scripts/install-gvisor.sh" >&2; exit 1; }
runsc_dir=$(dirname "$(readlink -f "$runsc")")
shim=$runsc_dir/containerd-shim-runsc-v1
[ -x "$shim" ] || shim=$(command -v containerd-shim-runsc-v1) ||
  { echo "containerd-shim-runsc-v1 is missing beside $runsc" >&2; exit 1; }

# Some sandboxes have no /dev/kmsg, which the kubelet wants.
mounts=""
if [ ! -e /dev/kmsg ]; then
  mounts='    extraMounts: [{ hostPath: /dev/null, containerPath: /dev/kmsg }]'
fi
"$kind" create cluster --name "$name" --image "$node_image" --config - <<EOF
kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
networking:
  disableDefaultCNI: $([ "$network_plugin" = calico ] && echo true || echo false)
  podSubnet: 192.168.0.0/16
nodes:
  - role: control-plane
$mounts
EOF
node=$name-control-plane

# gVisor in the node, as a containerd runtime.
docker cp "$(readlink -f "$runsc")" "$node:/usr/local/bin/runsc"
docker cp "$shim" "$node:/usr/local/bin/containerd-shim-runsc-v1"
if [ -d "$runsc_dir/gvisor-bin" ]; then docker cp "$runsc_dir/gvisor-bin" "$node:/usr/local/bin/gvisor-bin"; fi

# The registry, reachable from the node as kind-registry:5000.
if ! docker inspect kind-registry >/dev/null 2>&1; then
  docker run -d --restart=always -p 127.0.0.1:5001:5000 --name kind-registry "$registry_image" >/dev/null
fi
docker network connect kind kind-registry 2>/dev/null || true

docker exec -i "$node" sh -s <<'EOF'
set -e
cat >> /etc/containerd/config.toml <<TOML

[plugins."io.containerd.grpc.v1.cri".containerd.runtimes.runsc]
  runtime_type = "io.containerd.runsc.v1"

[plugins."io.containerd.grpc.v1.cri".registry]
  config_path = "/etc/containerd/certs.d"
TOML
mkdir -p /etc/containerd/certs.d/localhost:5001
printf '[host."http://kind-registry:5000"]\n' > /etc/containerd/certs.d/localhost:5001/hosts.toml
# Behind a proxy, the node must reach the registry directly.
if [ -n "${NO_PROXY:-}" ]; then
  mkdir -p /etc/systemd/system/containerd.service.d
  printf '[Service]\nEnvironment="NO_PROXY=%s,kind-registry" "no_proxy=%s,kind-registry"\n' "$NO_PROXY" "$NO_PROXY" \
    > /etc/systemd/system/containerd.service.d/zz-registry.conf
  systemctl daemon-reload
fi
systemctl restart containerd
EOF

kubectl() { docker exec -i "$node" kubectl --kubeconfig /etc/kubernetes/admin.conf "$@"; }
if [ "$network_plugin" = calico ]; then
  manifest=$(mktemp)
  curl -fsSL -o "$manifest" "https://raw.githubusercontent.com/projectcalico/calico/$calico_version/manifests/calico.yaml"
  echo "$calico_sha256  $manifest" | sha256sum -c --quiet -
  for image in "${calico_images[@]}"; do
    sed -i "s#image: quay.io/calico/${image%@*}:$calico_version\$#image: quay.io/calico/${image%@*}:$calico_version@${image#*@}#" "$manifest"
  done
  if grep -E 'image: quay.io/calico/' "$manifest" | grep -qv '@sha256:'; then
    echo "an image of Calico $calico_version is not pinned" >&2
    exit 1
  fi
  kubectl apply -f - < "$manifest" >/dev/null
  rm "$manifest"
fi
kubectl wait --for=condition=Ready node --all --timeout=300s >/dev/null

kubectl apply -f - <<'EOF'
apiVersion: node.k8s.io/v1
kind: RuntimeClass
metadata: { name: gvisor }
handler: runsc
EOF
echo "cluster $name is ready: \`$kind get kubeconfig --name $name\` for its kubeconfig; push images to localhost:5001"
