# Agent image for the `claude-code` runtime: Claude Code on the agent base image
# (images/agent-base), which has git, the usual tools for working on a
# repository and `nightmill-harness`, which starts Claude Code by the agent
# contract. A run starts it as uid 1000 in the sandbox, with no credentials and
# no network but the egress proxy. setup.sh builds the base first and passes it;
# a release passes the published one.
ARG BASE_IMAGE=nightmill/agent-base:local
FROM ${BASE_IMAGE}
USER root

# Pinned; update deliberately.
ARG CLAUDE_CODE_VERSION=2.1.341

RUN npm install --global --no-fund --no-audit "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
 && npm cache clean --force \
 && claude --version

USER 1000:1000
