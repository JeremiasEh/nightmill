# nightmill's licence check: syft reads the packages of the repository before
# and after the change, and the licences of those the change adds are checked,
# by the check contract. It reads lockfiles and installed packages; it asks no
# registry, so a package whose licence the repository does not carry is "not
# known".
ARG BASE_IMAGE=nightmill/check-base:local
FROM docker.io/anchore/syft:v1.58.0@sha256:1be4f32a53fdf0e20751603b88a26853044648089a017cc5cad7f5778a9fda03 AS syft
FROM ${BASE_IMAGE}
COPY --from=syft /syft /usr/local/bin/syft
# syft's licence, which goes with every copy of it (from anchore/syft, v1.58.0).
COPY LICENSE.syft /usr/share/doc/syft/LICENSE
COPY --chmod=0755 nightmill-check /usr/local/bin/nightmill-check
ENV SYFT_CHECK_FOR_APP_UPDATE=false
LABEL org.opencontainers.image.description="nightmill's licence check: syft, by the check contract"
