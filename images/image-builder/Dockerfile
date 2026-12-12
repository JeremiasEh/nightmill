# Builds the sandbox images that projects define with a Dockerfile, inside a
# gVisor sandbox: see `packages/runner/src/image-build.ts`. Nothing here needs
# Docker or access to the host.
FROM debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0

RUN apt-get update \
 && apt-get install -y --no-install-recommends buildah ca-certificates netavark \
 && rm -rf /var/lib/apt/lists/*
