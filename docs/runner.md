# Docker runner

The `docker` runner executes runs on a Docker host, isolated with
[gVisor](https://gvisor.dev) (`runsc`): every run gets its own user-space kernel,
so code the agent runs never talks to the host kernel directly.

It is the only part of nightmill with access to the Docker socket. The control
plane hands it a run spec; the runner checks it (`checkRunSpec` plus its own
rules) and refuses anything else.

## A run

| Step    | Image      | Network                    | Does                                                                 |
| ------- | ---------- | -------------------------- | -------------------------------------------------------------------- |
| prepare | git helper | none                       | Clones the input bundle into the workspace, receives the run's files |
| agent   | run image  | the run's internal network | Does the work                                                        |
| collect | git helper | none                       | Commits what is left uncommitted, bundles the branch                 |

- **Copies, not mounts.** The repository arrives as a git bundle and leaves as one.
  Workspace, home and transfer area are Docker volumes of this run; nothing from
  the host is mounted.
- **The runner never runs git on repository content.** A repository's own
  configuration can execute commands, so cloning and bundling happen inside
  the sandbox, in the helper containers.
- **Network:** each run has its own internal Docker network with no route out.
  The egress proxy (next step) will be the only other member. A run that asks
  for egress is refused while no proxy is configured.
- **Every container** runs as uid 1000 with a read-only root file system, no
  capabilities, `no-new-privileges`, CPU, memory, process and file limits, and a
  size-limited `/tmp`.
- **Time limit:** the agent step is stopped at `limits.timeoutSeconds`; the work
  so far is still collected. A cancelled run is not collected.
- **Clean-up:** containers, network and volumes are removed after every run.
  `removeOrphans()` removes what a crashed runner left behind.

## Settings

| Setting                | Default                | Meaning                                                      |
| ---------------------- | ---------------------- | ------------------------------------------------------------ |
| `helperImage`          | required               | Image built from `images/git-helper`, pinned by digest       |
| `runtimes`             | `{ gvisor: "runsc" }`  | OCI runtime per isolation; only listed ones are offered      |
| `allowInsecure`        | `false`                | Allows `container-insecure` (plain `runc`), development only |
| `uid`, `gid`           | `1000`                 | Run user; never root                                         |
| `home`                 | `/home/nightmill`      | Home of the run user; a run's files go here                  |
| `socketPath`           | `/var/run/docker.sock` | Docker socket                                                |
| `tmpSizeMb`            | `256`                  | Size of `/tmp`                                               |
| `helperTimeoutSeconds` | `300`                  | Time limit of prepare and collect                            |
| `bundleDirectory`      | required               | Directory with the bundles, shared with the control plane    |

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
leak data. They reach the egress proxy by IP address, and the proxy resolves
names.
