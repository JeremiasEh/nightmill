# Agent image for the `gemini-cli` runtime: Gemini CLI with git and the usual
# tools for working on a repository. It runs as uid 1000 in the sandbox, with no
# credentials and no network but the egress proxy.
FROM node:24-trixie-slim@sha256:dba4ec110a0d6a2f5c030319586a231e634325e344b80577e25f9cbf303aa6f7

# Pinned, with the integrity npm gives for it; update both deliberately.
ARG GEMINI_CLI_VERSION=0.74.1
ARG GEMINI_CLI_INTEGRITY=sha512-QeBEtT+qh/1nqv+MxV6gGlGNzitJ0X5B2cy77vmAz35vlcwxYYGua1H7KsSn38MUsEceL7IqV7Ok/kgoAb/ZJg==

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl openssl git ripgrep procps \
 && rm -rf /var/lib/apt/lists/* \
 # The package from npm, checked against the pinned integrity: one bundle, with
 # no dependencies to install; its licence and third-party notices stay with it.
 && curl -fsSL -o /tmp/gemini-cli.tgz "https://registry.npmjs.org/@google/gemini-cli/-/gemini-cli-${GEMINI_CLI_VERSION}.tgz" \
 && test "sha512-$(openssl dgst -sha512 -binary /tmp/gemini-cli.tgz | base64 -w0)" = "$GEMINI_CLI_INTEGRITY" \
 && mkdir -p /opt/gemini-cli /usr/share/doc/gemini-cli \
 && tar -xzf /tmp/gemini-cli.tgz -C /opt/gemini-cli --strip-components=1 --no-same-owner \
 && rm /tmp/gemini-cli.tgz \
 && ln -s /opt/gemini-cli/bundle/gemini.js /usr/local/bin/gemini \
 && ln -s /opt/gemini-cli/LICENSE /usr/share/doc/gemini-cli/LICENSE \
 && ln -s /opt/gemini-cli/bundle/bundled/third_party/THIRD_PARTY_NOTICES /usr/share/doc/gemini-cli/THIRD_PARTY_NOTICES \
 && apt-get purge -y curl && apt-get autoremove -y \
 && GEMINI_CLI_NO_RELAUNCH=true gemini --version \
 # Projects install packages on top of this image, through a proxy that allows HTTPS only.
 && sed -i 's|http://|https://|' /etc/apt/sources.list.d/*.sources

# nightmill's settings, above those of the user and of the repository: Gemini
# CLI reads them only from a file that root owns and nobody else may change.
COPY settings.json /etc/gemini-cli/settings.json
# And its rules, at the admin tier, which binds YOLO mode too.
COPY policy.toml /etc/gemini-cli/policies/nightmill.toml

USER 1000:1000
