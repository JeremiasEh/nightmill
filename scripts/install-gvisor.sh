#!/usr/bin/env bash
# Installs gVisor (runsc) from its signed apt repository and registers it with
# Docker as the runtime `runsc`. Used in CI; works on Debian and Ubuntu hosts.
#
# Docker is reloaded, not restarted, so running containers keep running.
set -euo pipefail

keyring=/usr/share/keyrings/gvisor-archive-keyring.gpg
curl -fsSL https://gvisor.dev/archive.key | sudo gpg --batch --yes --dearmor -o "$keyring"
echo "deb [arch=$(dpkg --print-architecture) signed-by=$keyring] https://storage.googleapis.com/gvisor/releases release main" |
  sudo tee /etc/apt/sources.list.d/gvisor.list >/dev/null
sudo apt-get update -q
sudo apt-get install -y -q runsc

sudo runsc install
sudo systemctl reload docker

for _ in $(seq 30); do
  # Read whole: with pipefail, a reader that stops early (grep -q, head) fails the
  # pipeline with SIGPIPE as soon as the writer has more to say.
  if docker info --format '{{json .Runtimes}}' | grep '"runsc"' >/dev/null; then
    runsc --version | sed -n 1p
    exit 0
  fi
  sleep 1
done
echo "Docker did not pick up the runsc runtime" >&2
exit 1
