# What agents find in their sandbox when they work on nightmill, besides Node.js and git.
ARG NIGHTMILL_AGENT
FROM ${NIGHTMILL_AGENT}
USER root

RUN export DEBIAN_FRONTEND=noninteractive \
 && apt-get update \
 && apt-get install -y --no-install-recommends postgresql-17 \
 && rm -rf /var/lib/apt/lists/* /var/lib/postgresql/17
# Keep in step with `packageManager` in package.json.
RUN npm install --global --no-fund --no-audit pnpm@12.26.0

COPY --chmod=755 start-postgres /usr/local/bin/start-postgres

# Set even while Postgres is stopped: the database tests then fail instead of being skipped.
ENV DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres
# pnpm's default would be next to the repository, where it could end up in a commit.
ENV pnpm_config_store_dir=/home/nightmill/.pnpm-store
