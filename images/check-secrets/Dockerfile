# nightmill's secret scan: gitleaks on the commits of the change, by the check
# contract. A project's `.gitleaks.toml` and `.gitleaksignore` count, as
# gitleaks reads them.
ARG BASE_IMAGE=nightmill/check-base:local
FROM docker.io/zricethezav/gitleaks:v8.30.1@sha256:c00b6bd0aeb3071cbcb79009cb16a60dd9e0a7c60e2be9ab65d25e6bc8abbb7f AS gitleaks
FROM ${BASE_IMAGE}
COPY --from=gitleaks /usr/bin/gitleaks /usr/local/bin/gitleaks
# gitleaks's licence, which goes with every copy of it (from gitleaks/gitleaks, v8.30.1).
COPY LICENSE.gitleaks /usr/share/doc/gitleaks/LICENSE
COPY --chmod=0755 nightmill-check /usr/local/bin/nightmill-check
LABEL org.opencontainers.image.description="nightmill's secret scan: gitleaks, by the check contract"
