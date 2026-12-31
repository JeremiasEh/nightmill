# Agent image for the `opencode` runtime: OpenCode on the agent base image
# (images/agent-base), which has git, the usual tools for working on a
# repository and `nightmill-harness`, which starts OpenCode by the agent
# contract. A run starts it as uid 1000 in the sandbox, with no credentials and
# no network but the egress proxy. setup.sh builds the base first and passes it;
# a release passes the published one.
ARG BASE_IMAGE=nightmill/agent-base:local
FROM ${BASE_IMAGE}
USER root

# Pinned, with the integrity npm gives for each Linux package; update all deliberately.
ARG OPENCODE_VERSION=1.19.6
ARG OPENCODE_INTEGRITY_AMD64=sha512-SUQS023u46+2+wMUej1Cm8VSFpHUd2c6cO4m2r7suRaCgrdIjR1iXr7ebl31xb/gHzaYS65xnj1fxRqHpzhU1A==
ARG OPENCODE_INTEGRITY_ARM64=sha512-WnlZe6BgxKMeauniWrfiKNSq2tkz4FGwAdsBMeN5WPwsxURVu6Qm2eQuv1SvmJYGEmNKxyVfX3m1worvcP+c9Q==
ARG TARGETARCH

RUN apt-get update \
 && apt-get install -y --no-install-recommends curl openssl \
 && rm -rf /var/lib/apt/lists/* \
 && case "${TARGETARCH:-$(dpkg --print-architecture)}" in \
      amd64) package=opencode-linux-x64; integrity=$OPENCODE_INTEGRITY_AMD64 ;; \
      arm64) package=opencode-linux-arm64; integrity=$OPENCODE_INTEGRITY_ARM64 ;; \
      *) echo "no OpenCode for this architecture" >&2; exit 1 ;; \
    esac \
 # The binary alone, from npm, checked against the pinned integrity.
 && curl -fsSL -o /tmp/opencode.tgz "https://registry.npmjs.org/$package/-/$package-${OPENCODE_VERSION}.tgz" \
 && test "sha512-$(openssl dgst -sha512 -binary /tmp/opencode.tgz | base64 -w0)" = "$integrity" \
 && tar -xzf /tmp/opencode.tgz -C /tmp package/bin/opencode \
 && install -m 0755 /tmp/package/bin/opencode /usr/local/bin/opencode \
 && rm -rf /tmp/opencode.tgz /tmp/package \
 && apt-get purge -y curl && apt-get autoremove -y \
 && opencode --version

# OpenCode's licence, which goes with every copy of it (from the package opencode-ai).
COPY LICENSE.opencode /usr/share/doc/opencode/LICENSE

USER 1000:1000
