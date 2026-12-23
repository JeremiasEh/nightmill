# Agent image for the `codex` runtime: Codex CLI with git and the usual tools
# for working on a repository. It runs as uid 1000 in the sandbox, with no
# credentials and no network but the egress proxy.
FROM node:24-trixie-slim@sha256:dba4ec110a0d6a2f5c030319586a231e634325e344b80577e25f9cbf303aa6f7

# Pinned, with the integrity npm gives for each Linux package; update all deliberately.
ARG CODEX_VERSION=0.180.0
ARG CODEX_INTEGRITY_AMD64=sha512-J4NDVus5omTCK+onN+a8KFUcXmP2ddc3FB/FPikrGQfIU5eJyMZ/5gu5bvp49+9pbbvx2YwO6VDMqmT+arcyQg==
ARG CODEX_INTEGRITY_ARM64=sha512-8biBqj5XLrjfB1PKB5/WlZjKUGhQ8koRBVi5CIRwg97ZXlcd039vizJ3gOfr/3z/0sUaI+9Rx8GVEtS+fsQ5sA==
ARG TARGETARCH

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl openssl git ripgrep procps \
 && rm -rf /var/lib/apt/lists/* \
 && case "${TARGETARCH:-$(dpkg --print-architecture)}" in \
      amd64) suffix=linux-x64; target=x86_64-unknown-linux-musl; integrity=$CODEX_INTEGRITY_AMD64 ;; \
      arm64) suffix=linux-arm64; target=aarch64-unknown-linux-musl; integrity=$CODEX_INTEGRITY_ARM64 ;; \
      *) echo "no Codex for this architecture" >&2; exit 1 ;; \
    esac \
 # The binary alone, from npm, checked against the pinned integrity. Codex's
 # own sandbox (bubblewrap) is left out: nightmill's sandbox is the boundary.
 && curl -fsSL -o /tmp/codex.tgz "https://registry.npmjs.org/@openai/codex/-/codex-${CODEX_VERSION}-${suffix}.tgz" \
 && test "sha512-$(openssl dgst -sha512 -binary /tmp/codex.tgz | base64 -w0)" = "$integrity" \
 && tar -xzf /tmp/codex.tgz -C /tmp "package/vendor/$target/bin/codex" \
 && install -m 0755 "/tmp/package/vendor/$target/bin/codex" /usr/local/bin/codex \
 && rm -rf /tmp/codex.tgz /tmp/package \
 && apt-get purge -y curl && apt-get autoremove -y \
 && codex --version \
 # Projects install packages on top of this image, through a proxy that allows HTTPS only.
 && sed -i 's|http://|https://|' /etc/apt/sources.list.d/*.sources

# Codex's licence and notice, which go with every copy of it (from openai/codex, rust-v0.180.0).
COPY LICENSE.codex /usr/share/doc/codex/LICENSE
COPY NOTICE.codex /usr/share/doc/codex/NOTICE

USER 1000:1000
