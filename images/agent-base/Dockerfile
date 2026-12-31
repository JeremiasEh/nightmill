# The agent base image: what every agent image starts from, nightmill's own
# and anyone else's. Node.js, git and the usual tools for working on a
# repository, and `nightmill-harness`, which runs nightmill's own agents' CLIs
# by the agent contract (docs/custom-agents.md). Build from the repository's
# root:
#   docker build -f images/agent-base/Dockerfile .
# An agent's run starts as uid 1000 in the sandbox, with no credentials and no
# network but the egress proxy.
FROM node:24-trixie-slim@sha256:dba4ec110a0d6a2f5c030319586a231e634325e344b80577e25f9cbf303aa6f7 AS build
WORKDIR /app
COPY . .
RUN npm install --global --no-fund --no-audit \
      "$(node -p 'require("./package.json").packageManager')" \
 && pnpm install --frozen-lockfile --filter "@nightmill/harness..." \
 && pnpm exec tsc --build packages/harness \
 && pnpm --filter @nightmill/harness deploy --prod /harness

FROM node:24-trixie-slim@sha256:dba4ec110a0d6a2f5c030319586a231e634325e344b80577e25f9cbf303aa6f7
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates git ripgrep procps \
 && rm -rf /var/lib/apt/lists/* \
 # Projects install packages on top of their agent's image, through a proxy that allows HTTPS only.
 && sed -i 's|http://|https://|' /etc/apt/sources.list.d/*.sources
COPY --from=build /harness /usr/local/lib/nightmill-harness
RUN printf '#!/bin/sh\nexec node /usr/local/lib/nightmill-harness/dist/main.js "$@"\n' > /usr/local/bin/nightmill-harness \
 && chmod 0755 /usr/local/bin/nightmill-harness \
 && nightmill-harness --version
LABEL io.nightmill.agent-contract="1" \
      org.opencontainers.image.description="nightmill's agent base image: build an agent on it, by the agent contract"
USER 1000:1000
