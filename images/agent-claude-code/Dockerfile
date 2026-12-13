# Agent image for the `claude-code` runtime: Claude Code with git and the usual
# tools for working on a repository. It runs as uid 1000 in the sandbox, with
# no credentials and no network but the egress proxy.
FROM node:24-trixie-slim@sha256:dba4ec110a0d6a2f5c030319586a231e634325e344b80577e25f9cbf303aa6f7

# Pinned; update deliberately.
ARG CLAUDE_CODE_VERSION=2.1.341

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates git ripgrep procps \
 && rm -rf /var/lib/apt/lists/* \
 && npm install --global --no-fund --no-audit "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
 && npm cache clean --force \
 && claude --version \
 # Projects install packages on top of this image, through a proxy that allows HTTPS only.
 && sed -i 's|http://|https://|' /etc/apt/sources.list.d/*.sources

USER 1000:1000
