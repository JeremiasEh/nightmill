# Project images

Agents work in nightmill's agent image: Node.js, git and the agent's CLI. A project that needs more, such as another language or a database for its tests, brings a Dockerfile.

## Setting it up

1. Add the Dockerfile in a directory of its own, such as `.nightmill/sandbox/Dockerfile`:

   ```dockerfile
   ARG NIGHTMILL_AGENT
   FROM ${NIGHTMILL_AGENT}
   USER root
   RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 \
    && rm -rf /var/lib/apt/lists/*
   RUN npm install --global pnpm@12.26.0
   ```

2. Name it in `factory.yaml`:

   ```yaml
   sandbox:
     dockerfile: repo://.nightmill/sandbox/Dockerfile
     network: packages
   ```

3. Whoever runs the instance adds that network profile to the [settings](deployment.md#settings-stored-in-nightmill) (`nightmill config export`, add it, `nightmill config apply`; with configuration as code, in `nightmill.yaml`):

   ```yaml
   networks:
     packages: [deb.debian.org, registry.npmjs.org]
   ```

`network` here is for the build only. A stage in which the agent itself needs the registry, for example to add a dependency, also needs `network: packages`.

## Good to know

- **The base is fixed.** `NIGHTMILL_AGENT` is the agent's image (Debian). Other images cannot be pulled, neither with `FROM` nor with `COPY --from`.
- **The context is the Dockerfile's directory**, not the whole repository.
- **HTTPS only.** The [egress proxy](egress.md) refuses plain HTTP. Debian's package sources are set up for that.
- **Install outside of home and `/tmp`.** A run gets an empty home directory and `/tmp`, runs as uid 1000 and cannot write to the rest of the image. `USER`, `CMD`, `ENTRYPOINT` and `WORKDIR` have no effect; `ENV` does.
- **No secrets.** Everything in the Dockerfile and its directory ends up in an image the agent can read.
- **When it is built:** before a run, if the directory, the agent's image or the allowed hosts have changed. Expect several minutes, even for a small Dockerfile; after that the image is reused. Each build replaces the project's earlier image.
- **One at a time, with enough disk space.** Builds wait for each other. A build needs about four times the size of the agent's image for a while, some 4 GB, on Docker's disk. If less is free, it fails right away instead of filling the disk.
- **When it fails:** the run fails with the last lines of the output. `nightmill logs <ticket>` has all of it.

## Security

A Dockerfile's commands are code from a repository. `docker build` would run them on the host's kernel with open network, so nightmill does not use it.

- **The default branch counts.** A run can change the Dockerfile on its branch, but it takes effect only once the change is merged.
- **The build runs in a sandbox** like a run: gVisor's own kernel, the same limits, and no network but the allowed hosts. It has no access to Docker. Inside, [buildah](https://buildah.io) is root with extra capabilities, which count in gVisor's kernel only. A build therefore refuses to run with `container-insecure`.
- **The result is not trusted.** Only its files and `ENV` are taken over, as a new image, up to `maxImageBytes`. Runs in it are isolated like all others.
