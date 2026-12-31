# The hello agent: nightmill's agent base image and one file. Build it, push it,
# and add it under Agents with its digest, as docs/custom-agents.md says.
#   docker build -t registry.example.com/agents/hello:1 --build-arg BASE_IMAGE=ghcr.io/jeremiaseh/nightmill-agent-base:<version> .
ARG BASE_IMAGE=nightmill/agent-base:local
FROM ${BASE_IMAGE}
COPY agent.mjs /usr/local/lib/hello/agent.mjs
USER root
RUN printf '#!/bin/sh\nexec node /usr/local/lib/hello/agent.mjs "$@"\n' > /usr/local/bin/nightmill-agent \
 && chmod 0755 /usr/local/bin/nightmill-agent
USER 1000:1000
