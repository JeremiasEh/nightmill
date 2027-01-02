# The check base image: what nightmill's checks start from, and anyone's who
# writes one by the check contract (docs/custom-agents.md#the-check-contract).
# git and jq for reading the task and the change, and `nightmill-sarif`, which
# turns a tool's SARIF report into the contract's findings.
# On the Debian image of nightmill's git helper, whose layer installations have already.
FROM debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates git jq \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --gid 1000 nightmill \
 && useradd --uid 1000 --gid 1000 --home-dir /home/nightmill --no-create-home --shell /usr/sbin/nologin nightmill
COPY --chmod=0755 nightmill-sarif /usr/local/bin/nightmill-sarif
LABEL io.nightmill.check-contract="1" \
      org.opencontainers.image.description="nightmill's check base image: build a check on it, by the check contract"
USER 1000:1000
