# Kubernetes

nightmill runs on a Kubernetes cluster with the Helm chart in
`deploy/helm/nightmill`. It keeps the guarantees of the
[Compose deployment](deployment.md): every run in a sandbox with its own
kernel, no way out of it but the egress proxy, and each credential in one
place only.

| Pod        | Does                                                                                   | Holds                                                | Cannot reach                         |
| ---------- | -------------------------------------------------------------------------------------- | ---------------------------------------------------- | ------------------------------------ |
| `server`   | The control plane, and beside it the [runner](kubernetes-runner.md), which starts runs | The GitHub App's key; the runner: rights on run pods | Model credentials                    |
| `egress`   | The only way out of a run; calls the model                                             | The model credentials                                | The database                         |
| `postgres` | Tickets, history and the job queue (optional)                                          | The data                                             | Anything: only the server reaches it |
| runs       | One pod per run, in a namespace of their own                                           | Nothing                                              | Anything but the egress proxy        |

Only the runner container gets a token for the Kubernetes API, and its role
allows pods in the runs namespace, nothing else. Network policies keep runs
away from everything but the proxy, the proxy's admin port away from all but
the server pod, and the database away from all but the server.

## What the cluster needs

- **Kubernetes 1.30** or later.
- **gVisor as a RuntimeClass** named `gvisor` on the nodes that take runs: install
  `runsc` and `containerd-shim-runsc-v1`, add the runtime to containerd
  (`runtime_type = "io.containerd.runsc.v1"`), and create a RuntimeClass with
  the handler `runsc`. See [gVisor's guide](https://gvisor.dev/docs/user_guide/containerd/quick_start/).
  Managed clusters often offer it: GKE Sandbox, for one.
- **A network plugin that enforces network policies**, such as Calico or
  Cilium. Many accept policies and ignore them, so the runner checks: at
  start, a pod like a run's tries to reach the Kubernetes API, and if it can,
  the runner refuses to start. Some, such as kind's own, leave out traffic
  to the pod's own node, where the API server of a one-node cluster listens.
- **A registry** for the agent's image, and a default StorageClass.

## Setting it up

Build the agent's image and push it to your registry: it contains Claude Code,
which only Anthropic may distribute.

```sh
docker build -t registry.example.com/nightmill/agent-claude-code:1 images/agent-claude-code
docker push registry.example.com/nightmill/agent-claude-code:1
```

nightmill's own images are those of a [release](https://github.com/JeremiasEh/nightmill/releases):
`deploy/release.env` in its archive names them by digest. Then write your values:

```yaml
images:
  nightmill: ghcr.io/jeremiaseh/nightmill@sha256:...
  gitHelper: ghcr.io/jeremiaseh/nightmill-git-helper@sha256:...
  agentClaudeCode: registry.example.com/nightmill/agent-claude-code@sha256:...
publicUrl: https://nightmill.example.com
ingress:
  enabled: true
  host: nightmill.example.com
  tlsSecret: nightmill-tls
```

```sh
helm install nightmill deploy/helm/nightmill --namespace nightmill --create-namespace -f values.yaml
```

The chart prints how to open nightmill. Create the first administrator with
the setup link from the server's log, and follow the Setup page: it creates
the GitHub App, takes the model key (sealed for the egress proxy), and adds
your projects.

Instead of the Setup page, you can give credentials as Secrets of your own:
`serverSecret` with files for the server, such as `github_private_key`, and
`egress.secret` with model credentials, such as `anthropic_api_key`.

## Settings

The rest of `values.yaml` explains itself; the most important:

| Value                      | Default            | Meaning                                                                                |
| -------------------------- | ------------------ | -------------------------------------------------------------------------------------- |
| `config`                   | agents, prices     | More of [`nightmill.yaml`](factory.md); the chart sets database, runner and `http`     |
| `egress.config`            | Anthropic, API key | More of the proxy's [config](egress.md)                                                |
| `egress.policies`          | none               | [Cedar policies](egress.md): what no run may do                                        |
| `runs.namespace`           | `<namespace>-runs` | The namespace of run pods, created by the chart                                        |
| `runs.runtimeClass`        | `gvisor`           | The RuntimeClass of runs                                                               |
| `runs.nodeSelector`        | none               | Where run pods may go                                                                  |
| `runs.quota`               | 16 pods, 32 CPUs   | Limits of all runs together                                                            |
| `runner.maxConcurrentRuns` | `4`                | Runs at the same time                                                                  |
| `database.builtin`         | `true`             | A PostgreSQL in the cluster; for production, your own (`host`, `existingSecret`)       |
| `backup.at`, `backup.keep` | `03:00`, `7`       | When the database is backed up, and how many backups are kept; see [Backups](#backups) |
| `networkPolicies`          | `true`             | Turn off only if you enforce the same otherwise                                        |
| `checkNetworkPolicies`     | `true`             | Turn off only to try nightmill where policies are ignored: runs then reach the cluster |

## Trying it on your machine

`scripts/kind-cluster.sh` creates a local cluster with [kind](https://kind.sigs.k8s.io),
gVisor, Calico and a registry at `localhost:5001`; it needs Docker and gVisor
(`scripts/install-gvisor.sh`). `scripts/smoke-kubernetes.sh` then builds the
images, installs the chart and starts a run through it, as CI does.

## Differences from Compose

- Runs need images from a registry, pinned by digest. Projects with their own
  [image](project-images.md) (`sandbox.dockerfile`) are not supported yet.
- A run's output arrives as one stream; there is no per-run process limit
  (set the kubelet's `podPidsLimit` on the nodes for runs). See the
  [runner](kubernetes-runner.md#differences-from-docker).
- Backups run in a container next to the server, not as a service of their own,
  and are kept on the server's volume.

## Backups

A `backup` container in the server's pod backs up the database every day at
03:00 UTC, with the tools of `database.image`, and keeps the latest 7 on the
server's volume `<release>-data`. It checks each backup by restoring it into a
scratch database; with your own database, the user needs `CREATEDB` for that,
and without it only the archive is checked. Setup in the web interface shows
how the latest went, with the commands for this installation. `backup.at` and
`backup.keep` change the time and the number; `backup.enabled: false` turns
them off, for instance where your provider backs up the database.

- **Now:** `kubectl -n <namespace> exec deploy/<release>-server -c backup -- sh /etc/nightmill/backup.sh now`.
- **Restore:** `helm upgrade <release> <chart> --reuse-values --set backup.restore=nightmill-<time>.dump`.
  The server restarts, and before it starts the backup is restored, once: the
  database is backed up first, as `before-restore-<time>.dump`, and replaced
  only if the backup restores in full. Then set `backup.restore` back to `""`.
- **Elsewhere:** the backups share a volume with the server. nightmill copies
  them to S3-compatible storage once that is set up under Setup, or in
  `config.backups.copies` with the key in `serverSecret`; see
  [Copies elsewhere](deployment.md#copies-elsewhere). To restore a copy, decrypt
  it with `kubectl exec -i deploy/<release>-server -c server -- nightmill backup decrypt <name>.enc < <name>.enc > <name>`,
  then `kubectl cp` it into the `backup` container's `/backups/` and restore
  it as above.

## Keeping it

Copy elsewhere the volume `<release>-data` (the backups, git mirrors, logs) and
`<release>-egress` (the proxy's sealing key and the credentials sealed for
it), and the Secret `<release>-internal`: its `secrets_key` encrypts the
secrets stored in nightmill, and a backup is of no use without it.
`helm uninstall` keeps the volumes and that Secret; delete them yourself when
you mean to.

To update, set the new images and run `helm upgrade` with the same values.
