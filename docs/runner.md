# Docker runner

The `docker` runner executes runs on a Docker host, isolated with
[gVisor](https://gvisor.dev) (`runsc`): every run gets its own user-space kernel,
so code the agent runs never talks to the host kernel directly.

It is the only part of nightmill with access to the Docker socket. It runs in
its own process, the [runner service](#runner-service); the control plane
hands it a run spec, and the runner checks it (`checkRunSpec` plus its own
rules) and refuses anything else.

## A run

| Step    | Image      | Network                    | Does                                                                 |
| ------- | ---------- | -------------------------- | -------------------------------------------------------------------- |
| prepare | git helper | none                       | Clones the input bundle into the workspace, receives the run's files |
| agent   | run image  | the run's internal network | Does the work                                                        |
| collect | git helper | none                       | Commits what is left uncommitted, bundles the branch                 |

- **The run image** is the agent's, started by the [agent contract](custom-agents.md):
  the run's files hold the task, and its output nightmill's events. An image
  named by digest that Docker does not have yet, such as a custom agent's, is
  pulled first, with the login of its registry if one is set under Agents →
  Registries (see [Private registries](custom-agents.md#private-registries));
  the digest pins what comes.
- **Copies, not mounts.** The repository arrives as a git bundle and leaves as one.
  Workspace, home and transfer area are Docker volumes of this run; nothing from
  the host is mounted.
- **The runner never runs git on repository content.** A repository's own
  configuration can execute commands, so cloning and bundling happen inside
  the sandbox, in the helper containers.
- **Network:** each run has its own internal Docker network with no route out.
  The [egress proxy](egress.md) is the only other member, and only for runs
  that ask for hosts or model providers. Without a configured proxy, such runs
  are refused.
- **Every container** runs as uid 1000 with a read-only root file system, no
  capabilities, `no-new-privileges`, CPU, memory, process and file limits, and a
  size-limited `/tmp`.
- **Time limit:** the agent step is stopped at `limits.timeoutSeconds`; the work
  so far is still collected. A cancelled run is not collected.
- **Clean-up:** containers, network and volumes are removed after every run.
  `removeOrphans()` removes what a crashed runner left behind.

## Settings

| Setting                | Default                | Meaning                                                                                                       |
| ---------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------- |
| `helperImage`          | required               | Image built from `images/git-helper`, pinned by digest                                                        |
| `instance`             | `nightmill`            | Must differ between instances on one Docker host: each removes only its own leftovers                         |
| `builderImage`         | none                   | Image built from `images/image-builder`, pinned by digest; without it, no [project images](project-images.md) |
| `maxImageBytes`        | 10 GiB                 | Largest project image                                                                                         |
| `runtimes`             | `{ gvisor: "runsc" }`  | OCI runtime per isolation; only listed ones are offered                                                       |
| `allowInsecure`        | `false`                | Allows `container-insecure` (plain `runc`), development only                                                  |
| `uid`, `gid`           | `1000`                 | Run user; never root                                                                                          |
| `home`                 | `/home/nightmill`      | Home of the run user; a run's files go here                                                                   |
| `socketPath`           | `/var/run/docker.sock` | Docker socket                                                                                                 |
| `tmpSizeMb`            | `256`                  | Size of `/tmp`                                                                                                |
| `helperTimeoutSeconds` | `300`                  | Time limit of prepare and collect                                                                             |
| `bundleDirectory`      | required               | Directory with the bundles, shared with the control plane                                                     |

## Runner service

`nightmill-runner <config.json>` serves the Docker runner over HTTP on a unix
socket. The control plane talks to it with `RemoteRunner` (the `remote` runner
plugin, from `@nightmill/runner/client`) and never gets the Docker socket.

| Method | Path                           | Does                                                                                 |
| ------ | ------------------------------ | ------------------------------------------------------------------------------------ |
| GET    | `/v1/health`                   | Isolations the runner offers                                                         |
| POST   | `/v1/runs`                     | Starts a run; the body is a run spec                                                 |
| POST   | `/v1/images`                   | Starts an image build; its id then works like a run's                                |
| GET    | `/v1/runs/:id`                 | State of a run                                                                       |
| GET    | `/v1/runs/:id/events?after=`   | Events as NDJSON (`{seq, event}`), live to the end                                   |
| POST   | `/v1/runs/:id/cancel`          | Cancels a run                                                                        |
| GET    | `/v1/models`                   | The egress proxy's model credentials: the key to seal for, and where each comes from |
| PUT    | `/v1/models/credentials/:name` | Passes `{ sealed }` on to the egress proxy, which alone can open it                  |

- **Access:** the socket is readable and writable by owner and group only, and
  every request needs `Authorization: Bearer <token>`, a shared secret of at
  least 32 characters read from a file (a compose secret).
- **Input:** a run spec must have exactly the expected shape before the runner
  sees it; the runner then applies its own checks. A rejected run comes back as
  `RunRejectedError` with every problem. Internal errors are logged, not
  returned.
- **Reading again:** the service keeps the events of every run, so a client
  that lost its connection reads on from the last event it got, and a restarted
  control plane attaches to its runs with `RemoteRunner.attach(runId)`. Ended
  runs are kept for `retentionSeconds`.
- **Stopping:** on `SIGTERM` the service cancels its active runs and waits for
  their clean-up. On start it removes what an earlier process left behind.

Config file (in the [deployment](deployment.md), `docker.helperImage` and
`docker.builderImage` come from the environment variables
`NIGHTMILL_HELPER_IMAGE` and `NIGHTMILL_BUILDER_IMAGE` if the file leaves them out):

```json
{
  "socket": "/run/nightmill/runner.sock",
  "tokenFile": "/run/secrets/runner_token",
  "bundleDirectory": "/var/lib/nightmill/bundles",
  "docker": { "helperImage": "nightmill/git-helper@sha256:..." },
  "service": { "maxConcurrentRuns": 4 }
}
```

| Setting                     | Default                            | Meaning                                                                                             |
| --------------------------- | ---------------------------------- | --------------------------------------------------------------------------------------------------- |
| `socket`                    | `/run/nightmill/runner.sock`       | Socket, in a volume shared with the control plane                                                   |
| `tokenFile`                 | `/run/secrets/runner_token`        | File with the shared token                                                                          |
| `sealingKeyFile`            | `/run/secrets/sealing_key`         | The key [registry logins](custom-agents.md#private-registries) are sealed for; without it, none     |
| `bundleDirectory`           | required                           | Bundles, shared with the control plane                                                              |
| `docker`                    | required                           | The [settings](#settings) above; or `kubernetes`, see the [Kubernetes runner](kubernetes-runner.md) |
| `egress.container`          | none                               | The egress proxy's container; without it, no egress                                                 |
| `egress.adminSocket`        | `/run/nightmill-egress/admin.sock` | The proxy's admin socket                                                                            |
| `egress.tokenFile`          | `/run/secrets/egress_token`        | The proxy's admin token                                                                             |
| `service.maxConcurrentRuns` | `4`                                | Further starts are refused with 503                                                                 |
| `service.maxRequestBytes`   | 8 MiB                              | Largest run spec                                                                                    |
| `service.maxLogBytes`       | 64 MiB                             | Output kept per run; more is dropped with a notice                                                  |
| `service.retentionSeconds`  | `3600`                             | How long ended runs stay readable                                                                   |

Runners on other hosts, over TCP with mutual TLS, can follow later.

## Installing gVisor

On Debian or Ubuntu, [`scripts/install-gvisor.sh`](../scripts/install-gvisor.sh)
installs `runsc` from gVisor's signed repository and registers it with Docker.

Use a current release. Older releases (such as the one in Debian 13) may refuse
to start their own network stack when Docker runs inside a container or VM
("cannot run with network enabled in root network namespace"). As a fallback for
development only, a runtime with `runtimeArgs: ["--network=host"]` uses the
host's network stack inside the run's network namespace; point
`runtimes.gvisor` at it.

With gVisor's own network stack, Docker's embedded DNS server is not reachable
from a run: it depends on firewall rules inside the container that gVisor does
not use. Runs therefore have no DNS at all, which also closes DNS as a way to
leak data. They reach the egress proxy through an `/etc/hosts` entry, and the
proxy resolves names.
