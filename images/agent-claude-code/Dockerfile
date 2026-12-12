# Agent image for the `claude-code` runtime: Claude Code with git and the usual
# tools for working on a repository. It runs as uid 1000 in the sandbox, with
# no credentials and no network but the egress proxy.
FROM node:24-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8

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
