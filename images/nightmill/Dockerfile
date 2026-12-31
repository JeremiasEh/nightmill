# The nightmill services: control plane, runner service, egress proxy and CLI.
# One image; which service runs, and what it may reach, is set in
# deploy/compose.yaml. Build from the repository's root:
#   docker build -f images/nightmill/Dockerfile .
FROM node:24-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS build
WORKDIR /app
COPY . .
# The web interface shows the version it was built as.
ARG NIGHTMILL_VERSION=dev
RUN npm install --global --no-fund --no-audit \
      "$(node -p 'require("./package.json").packageManager')" \
 && pnpm install --frozen-lockfile \
 && pnpm build \
 && find . -name node_modules -prune -exec rm -rf {} + \
 && pnpm install --frozen-lockfile --prod

FROM node:24-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates git \
 && rm -rf /var/lib/apt/lists/*
COPY --from=build /app /app
RUN install_command() { printf '#!/bin/sh\nexec node /app/packages/%s "$@"\n' "$2" > "/usr/local/bin/$1" && chmod 0755 "/usr/local/bin/$1"; } \
 && install_command nightmill cli/dist/main.js \
 && install_command nightmill-server server/dist/main.js \
 && install_command nightmill-runner runner/dist/service/main.js \
 && install_command nightmill-egress egress/dist/main.js
ARG NIGHTMILL_VERSION=dev
ENV NODE_ENV=production NIGHTMILL_VERSION=${NIGHTMILL_VERSION}
USER 1000:1000
CMD ["nightmill", "help"]
