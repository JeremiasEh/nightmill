# The todo check: a shell script, git and jq. Build it, push it, and name it
# with its digest in a `check` stage of the library, as docs/factory-yaml.md says.
#   docker build -t registry.example.com/checks/todo:1 .
FROM alpine:3.22
RUN apk add --no-cache git jq
COPY check.sh /usr/local/bin/nightmill-check
USER 1000:1000
