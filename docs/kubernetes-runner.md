# Kubernetes runner

The `kubernetes` runner executes each run as a pod in a namespace of its own,
isolated by a RuntimeClass such as gVisor. It keeps the guarantees of the
[Docker runner](runner.md): a separate kernel for each run, no way out but the
[egress proxy](egress.md), and git on the repository only inside the sandbox.
It runs in the [runner service](runner.md#runner-service), the only part of
nightmill with rights in the cluster, and only on pods in that namespace.

## A run

One pod, every container non-root, with a read-only root file system, no
capabilities, no privilege escalation, the RuntimeDefault seccomp profile, no
service account token, no service links and no name service:

1. **prepare** (init container, `git-helper` image): waits for the input, which
   the runner sends through `exec`, and clones it into the workspace.
2. **agent** (the run's image): does the work, with the run's CPU and memory
   as requests and limits.
3. **collect** (`git-helper` image): waits beside the agent. When the agent has
   ended, the runner runs the collect script in it, which commits what is left
   uncommitted (hooks off) and writes the bundle to its stdout.

The workspace and the home directory are directories in one `emptyDir`, made
by prepare so that they belong to the run user; `/tmp` is in memory. Every
volume has a size limit. A run that needs a way out gets the proxy's address
in its hosts file and the proxy variables; the proxy knows the run by its
pod's address, registered before the agent starts and removed before the pod
is deleted.

On its time limit the agent's processes are ended from the collect container
(the pod shares one process namespace) and its work is still collected; if
they do not end within 30 seconds, the pod is deleted. A cancelled run is
deleted at once. On start the runner deletes the pods of its instance that
no active run owns.

## Differences from Docker

- **Output:** Kubernetes gives stdout and stderr as one stream; every line
  arrives as `stdout`, and a line without its newline may come after later
  ones.
- **Processes:** there is no per-container process limit; set `podPidsLimit`
  in the kubelet configuration of the nodes for runs.
- **Shared process namespace:** the agent can see the collect container's
  processes and files. gVisor keeps it from tracing them (`ptrace_scope` 1),
  and collect holds nothing but the workspace. Its output is the agent's to
  shape either way: like in Docker, it runs git on the agent's repository.
- **Images:** runs need images from a registry, pinned by digest
  (`name@sha256:…`). The runner builds no [project images](project-images.md).

## Settings

In the runner service's config file, `kubernetes` instead of `docker`:

```json
{
  "bundleDirectory": "/var/lib/nightmill/bundles",
  "kubernetes": { "helperImage": "ghcr.io/example/git-helper@sha256:..." },
  "egress": {
    "admin": { "host": "nightmill-egress", "port": 3129 },
    "proxyHost": "nightmill-egress"
  }
}
```

| Setting                        | Default                           | Meaning                                                                                                                            |
| ------------------------------ | --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `server`                       | the cluster's own                 | API server                                                                                                                         |
| `caFile`, `tokenFile`          | the pod's service account         | CA and token; the token is read for each request                                                                                   |
| `namespace`                    | `nightmill-runs`                  | Namespace of the run pods, for them alone                                                                                          |
| `instance`                     | `nightmill`                       | Must differ between instances that share the namespace                                                                             |
| `runtimeClasses`               | `{ "gvisor": "gvisor" }`          | RuntimeClass per isolation; only listed isolations are offered                                                                     |
| `helperImage`                  | required                          | `images/git-helper` from a registry, pinned by digest                                                                              |
| `imagePullSecrets`             | none                              | Secrets in the namespace for private registries                                                                                    |
| `nodeSelector`                 | none                              | Where run pods may go                                                                                                              |
| `uid`, `gid`, `home`           | `1000`, `1000`, `/home/nightmill` | The run user                                                                                                                       |
| `workspaceSizeMb`              | `10240`                           | Size limit of the workspace and of the input                                                                                       |
| `homeSizeMb`                   | `1024`                            | Size limit of the home directory                                                                                                   |
| `tmpSizeMb`                    | `256`                             | `/tmp`, in memory: counts against the run's memory                                                                                 |
| `helperCpus`, `helperMemoryMb` | `1`, `1024`                       | Limits of prepare and collect                                                                                                      |
| `startTimeoutSeconds`          | `600`                             | Until a container runs: scheduling and pulling images                                                                              |
| `helperTimeoutSeconds`         | `300`                             | For prepare and collect                                                                                                            |
| `maxBundleBytes`               | 512 MiB                           | Largest result                                                                                                                     |
| `requireNetworkPolicy`         | `true`                            | Refuses to start unless a policy in the namespace denies all traffic of every pod, and a pod there cannot reach the Kubernetes API |

`egress.admin` is the proxy's admin API on its `adminPort`, `egress.proxyHost`
its name for run pods; the proxy needs `identifyBy: "source"` (see
[egress](egress.md)).

The runner's service account needs, in the runs namespace only: `pods`
create, get, list, delete; `pods/log` get; `pods/exec` get and create (the API server checks one or the other, by version); and
`networkpolicies` list; `secrets` create, for a run's login to a private
image registry, which the run's pod owns (see
[Private registries](custom-agents.md#private-registries)). It never reads,
lists or changes Secrets. The cluster's network plugin must enforce network
policies.
