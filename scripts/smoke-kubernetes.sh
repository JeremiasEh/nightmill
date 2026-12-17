#!/usr/bin/env bash
# Installs the Helm chart on a kind cluster from scripts/kind-cluster.sh and
# starts a run through the deployed runner, as the server does. Checks that
# the run reaches the egress proxy and nothing else, that the proxy knows it
# by its pod's address, and that the cluster tests of the runner pass.
#
#   scripts/smoke-kubernetes.sh [cluster] [values.yaml]
#
# Where the kernel keeps the network plugin from enforcing policies, as in
# some sandboxes, NIGHTMILL_SMOKE_NO_POLICIES=1 skips what depends on them.
set -euo pipefail
cd "$(dirname "$0")/.."

cluster=${1:-nightmill}
extra=${2:-}
node=$cluster-control-plane
namespace=nightmill
helm_image=alpine/helm:3.22.2@sha256:2dba0a1e8a094be67eeb5e816998dcf21d7ca3b717382f85a14263824bcc2cca
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
if [ -n "$extra" ]; then cp "$extra" "$work/extra.yaml"; fi

kubectl() { docker exec -i "$node" kubectl --kubeconfig /etc/kubernetes/admin.conf "$@"; }
fail() {
  echo "smoke-kubernetes: $*" >&2
  {
    kubectl -n "$namespace" get pods
    for container in runner server; do
      echo "--- $container"
      kubectl -n "$namespace" logs deploy/nightmill-server -c "$container" --tail 20 ||
        kubectl -n "$namespace" logs deploy/nightmill-server -c "$container" --previous --tail 20
    done
    echo "--- runs"
    kubectl -n nightmill-runs get pods,events
  } >&2 2>&1 || true
  exit 1
}

# Images, pushed to the cluster's registry and named by digest.
push() { # <name> <docker build arguments...>
  local name=$1; shift
  docker build --quiet -t "localhost:5001/nightmill/$name:smoke" "$@" >/dev/null
  docker push --quiet "localhost:5001/nightmill/$name:smoke" >/dev/null
  local digest
  digest=$(curl -fsSI -H "Accept: application/vnd.oci.image.index.v1+json,application/vnd.oci.image.manifest.v1+json,application/vnd.docker.distribution.manifest.list.v2+json,application/vnd.docker.distribution.manifest.v2+json" \
    "http://localhost:5001/v2/nightmill/$name/manifests/smoke" | tr -d '\r' | sed -n 's/^docker-content-digest: //Ip')
  echo "localhost:5001/nightmill/$name@$digest"
}
echo "building the images"
nightmill=$(push nightmill --file images/nightmill/Dockerfile .)
helper=$(push git-helper images/git-helper)

cat > "$work/values.yaml" <<EOF
images:
  nightmill: $nightmill
  gitHelper: $helper
  # Runs here need git and a shell, not Claude Code.
  agentClaudeCode: $helper
EOF
no_policies=${NIGHTMILL_SMOKE_NO_POLICIES:-}
if [ -n "$no_policies" ]; then echo "checkNetworkPolicies: false" >> "$work/values.yaml"; fi
# The node's own kubeconfig, for its API server's published port.
api=$(docker port "$node" 6443/tcp | head -1)
docker exec "$node" cat /etc/kubernetes/admin.conf |
  sed "s#server: https://.*#server: https://$api#" > "$work/kubeconfig"
chmod 600 "$work/kubeconfig"
helm() {
  docker run --rm --network host -v "$PWD/deploy/helm:/charts:ro" -v "$work:/work" \
    -e KUBECONFIG=/work/kubeconfig -w /charts "$helm_image" "$@"
}
echo "installing the chart"
helm lint nightmill -f /work/values.yaml >/dev/null
helm upgrade --install nightmill nightmill --namespace "$namespace" --create-namespace \
  -f /work/values.yaml ${extra:+-f /work/extra.yaml} --wait --timeout 5m >/dev/null \
  || fail "the chart did not come up"

server=$(kubectl -n "$namespace" get pod -l app.kubernetes.io/component=server -o jsonpath='{.items[0].metadata.name}')
egress=$(kubectl -n "$namespace" get svc nightmill-egress -o jsonpath='{.spec.clusterIP}')
web=$(kubectl -n "$namespace" get svc nightmill -o jsonpath='{.spec.clusterIP}')

echo "starting a run through the deployed runner"
output=$(kubectl -n "$namespace" exec -i "$server" -c server -- node --input-type=module - <<EOF
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { RemoteRunner } from "/app/packages/runner/dist/service/client.js";
import { Secret } from "/app/packages/sdk/dist/index.js";
const source = mkdtempSync("/tmp/smoke-");
const git = (...args) => execFileSync("git", args, { cwd: source, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", HOME: "/tmp" } });
git("init", "-q", "-b", "main");
writeFileSync(source + "/README.md", "smoke\n");
git("add", ".");
git("-c", "user.name=smoke", "-c", "user.email=smoke@invalid", "commit", "-qm", "Initial");
mkdirSync("/var/lib/nightmill/bundles/input", { recursive: true });
git("bundle", "create", "-q", "/var/lib/nightmill/bundles/input/smoke.bundle", "main");
const runner = await RemoteRunner.connect({
  socketPath: "/run/nightmill/runner.sock",
  token: new Secret(readFileSync("/run/secrets/runner_token", "utf8").trim()),
});
const tcp = (name, host, port) =>
  \`if timeout 5 bash -c '</dev/tcp/\${host}/\${port}' 2>/dev/null; then echo "\${name}: open"; else echo "\${name}: closed"; fi\`;
const script = [
  tcp("proxy", "$egress", 3128),
  tcp("proxy admin", "$egress", 3129),
  tcp("kubernetes", "10.96.0.1", 443),
  tcp("web", "$web", 80),
  'echo "allowed host: \$(git ls-remote https://github.com/JeremiasEh/nightmill HEAD 2>&1 | grep -o "CONNECT tunnel failed, response [0-9]*")"',
  'echo "denied host: \$(git ls-remote https://gitlab.com/gitlab-org/gitlab HEAD 2>&1 | grep -o "CONNECT tunnel failed, response [0-9]*")"',
  "echo changed > CHANGED.md",
].join("; ");
const handle = await runner.start({
  runId: "smoke-" + Date.now(),
  image: "$helper",
  command: ["/bin/bash", "-c", script],
  env: {}, files: [],
  workspace: { bundle: "file:input/smoke.bundle", branch: "main", path: "/work" },
  egress: ["github.com"], models: [], mcp: [],
  about: { project: "smoke", stage: "smoke", agent: "smoke", model: "none/none", task: "" },
  isolation: "gvisor",
  limits: { cpus: 0.5, memoryMb: 512, pids: 128, timeoutSeconds: 120 },
});
for await (const event of handle.events()) {
  console.log(event.type === "output" ? event.line : JSON.stringify(event));
}
EOF
) || fail "the run could not start"
echo "$output"

expect() { grep -qxF -- "$1" <<<"$output" || fail "expected \`$1\`"; }
expect "proxy: open"
if [ -z "$no_policies" ]; then
  expect "proxy admin: closed"
  expect "kubernetes: closed"
  expect "web: closed"
fi
# The proxy knows the run by its pod's address: an allowed host is not refused
# (where the cluster has no way to the internet, the proxy answers 502)...
grep -q "^allowed host: " <<<"$output" || fail "no answer for the allowed host"
! grep -q "^allowed host: .*response 403" <<<"$output" || fail "the proxy refused an allowed host"
# ...and one off its list is.
expect "denied host: CONNECT tunnel failed, response 403"
grep -q '"type":"end","reason":"exited","exitCode":0,"resultBundle"' <<<"$output" || fail "the run did not end with its work"
[ "$(kubectl -n nightmill-runs get pods -o name | wc -l)" = 0 ] || fail "the run's pod was left behind"

echo "running the runner's cluster tests"
token=$(kubectl -n "$namespace" create token nightmill-runner --duration 1h)
kubectl config view --raw -o jsonpath='{.clusters[0].cluster.certificate-authority-data}' | base64 -d > "$work/ca.crt"
echo "$token" > "$work/token"
server_url=$(sed -n 's/^ *server: //p' "$work/kubeconfig")
cat > "$work/cluster.json" <<EOF
{ "server": "$server_url", "caFile": "$work/ca.crt", "tokenFile": "$work/token",
  "namespace": "nightmill-runs", "helperImage": "$helper", "agentImage": "$helper", "runtimeClass": "gvisor",
  "requireNetworkPolicy": $([ -n "$no_policies" ] && echo false || echo true) }
EOF
NIGHTMILL_TEST_KUBERNETES=$work/cluster.json pnpm exec vitest run --project runner src/kubernetes-runner.integration.test.ts

echo "backing up, and restoring through the chart"
cli() { kubectl -n "$namespace" exec -i "deploy/nightmill-server" -c server -- nightmill "$@" </dev/null; }
cli user add smoke@example.com >/dev/null
kubectl -n "$namespace" exec deploy/nightmill-server -c backup -- sh /etc/nightmill/backup.sh now ||
  fail "the backup failed"
backup=$(kubectl -n "$namespace" exec deploy/nightmill-server -c server -- ls /var/lib/nightmill/backups |
  grep '^nightmill-.*\.dump$' | tail -1)
[ -n "$backup" ] || fail "the server does not see the backup"
cli user remove smoke@example.com >/dev/null
helm upgrade nightmill nightmill --namespace "$namespace" --reuse-values \
  --set "backup.restore=$backup" --wait --timeout 5m >/dev/null || fail "the restore did not come up"
kubectl -n "$namespace" logs deploy/nightmill-server -c restore | tail -3
cli user list | grep -q smoke@example.com || fail "the restore did not bring the account back"
echo "smoke-kubernetes: ok"
