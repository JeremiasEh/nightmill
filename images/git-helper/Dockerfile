# Helper image for the Docker runner: clones the input bundle into the
# workspace before a run, and bundles the result after it. Runs with the same
# isolation as the agent, without network.
#
# ca-certificates is not needed for that: the runner's tests also use this
# image as the agent image, which reaches HTTPS hosts through the egress proxy.
FROM debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates git \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --gid 1000 nightmill \
 && useradd --uid 1000 --gid 1000 --home-dir /home/nightmill --no-create-home --shell /usr/sbin/nologin nightmill \
 && install -d -o 1000 -g 1000 -m 0700 /repo /transfer /home/nightmill

USER 1000:1000
