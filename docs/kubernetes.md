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
  Managed clusters often offer it: GKE Sandbox, for one. Instead of gVisor, a
  RuntimeClass that runs each pod in a small VM (Kata Containers, such as AKS
  Pod Sandboxing) works too: set `runs.isolation: microvm`. See
  [On your cloud](#on-your-cloud).
- **A network plugin that enforces network policies**, such as Calico or
  Cilium. Many accept policies and ignore them, so the runner checks: at
  start, a pod like a run's tries to reach the Kubernetes API, and if it can,
  the runner refuses to start. Some, such as kind's own, leave out traffic
  to the pod's own node, where the API server of a one-node cluster listens.
- **A registry** for the agent's image, and a default StorageClass.

## Setting it up

Build the agent's image and push it to your registry: it contains Claude Code,
which only Anthropic may distribute. It is built on the release's agent base
image, which `deploy/release.env` names as `NIGHTMILL_AGENT_BASE_IMAGE`:

```sh
. deploy/release.env
docker build -t registry.example.com/nightmill/agent-claude-code:1 \
  --build-arg BASE_IMAGE="$NIGHTMILL_AGENT_BASE_IMAGE" images/agent-claude-code
docker push registry.example.com/nightmill/agent-claude-code:1
```

Build it anew with each release: the server and the agent images keep to the
same [agent contract](custom-agents.md). A [custom agent](custom-agents.md)'s
image from a private registry needs only a login under Agents → Registries;
`imagePullSecrets` in the values still work for every run.

nightmill's own images are those of a [release](https://github.com/JeremiasEh/nightmill/releases):
`deploy/release.env` in its archive names them by digest. Then write your values:

```yaml
images:
  nightmill: ghcr.io/jeremiaseh/nightmill@sha256:...
  gitHelper: ghcr.io/jeremiaseh/nightmill-git-helper@sha256:...
  agentClaudeCode: registry.example.com/nightmill/agent-claude-code@sha256:...
  # For models Claude Code cannot run, such as OpenAI's: published with the release.
  agentOpenCode: ghcr.io/jeremiaseh/nightmill-agent-opencode@sha256:...
  # Only for agents with `plugin: codex`: published with the release.
  agentCodex: ghcr.io/jeremiaseh/nightmill-agent-codex@sha256:...
  # Only for agents with `plugin: gemini-cli`: published with the release.
  agentGeminiCli: ghcr.io/jeremiaseh/nightmill-agent-gemini-cli@sha256:...
  # nightmill's checks (`uses: secret-scan`, `uses: licence-check`): published with the release.
  checkSecrets: ghcr.io/jeremiaseh/nightmill-check-secrets@sha256:...
  checkLicences: ghcr.io/jeremiaseh/nightmill-check-licences@sha256:...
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

| Value                              | Default            | Meaning                                                                                                                                                                                                                                    |
| ---------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `config`                           | none               | More of [`nightmill.yaml`](deployment.md#nightmillyaml); the chart sets database, runner and `http`. Settings here are stored in nightmill once, unless `settings.fromFile` ([configuration as code](deployment.md#configuration-as-code)) |
| `egress.config`                    | Anthropic, API key | More of the proxy's [config](egress.md)                                                                                                                                                                                                    |
| `egress.policies`                  | none               | [Cedar policies](egress.md): what no run may do                                                                                                                                                                                            |
| `egress.replicas`                  | 1                  | Proxy pods; above 1 needs `egress.storage.accessMode: ReadWriteMany` ([Several servers](#several-servers))                                                                                                                                 |
| `egress.storage.accessMode`        | ReadWriteOnce      | `ReadWriteMany` for `egress.replicas` above 1                                                                                                                                                                                              |
| `runs.namespace`                   | `<namespace>-runs` | The namespace of run pods, created by the chart                                                                                                                                                                                            |
| `runs.isolation`                   | `gvisor`           | `gvisor`, or `microvm` for a VM per run                                                                                                                                                                                                    |
| `runs.runtimeClass`                | `gvisor`           | The RuntimeClass that gives it                                                                                                                                                                                                             |
| `runs.nodeSelector`                | none               | Where run pods may go                                                                                                                                                                                                                      |
| `runs.quota`                       | 16 pods, 32 CPUs   | Limits of all runs together                                                                                                                                                                                                                |
| `runner.maxConcurrentRuns`         | `4`                | Runs at the same time                                                                                                                                                                                                                      |
| `database.builtin`                 | `true`             | A PostgreSQL in the cluster; for production, your own (`host`, `existingSecret`)                                                                                                                                                           |
| `server.serviceAccountAnnotations` | none               | For a cloud's workload identity, such as to reach a [key service](deployment.md#keys-from-a-key-service)                                                                                                                                   |
| `server.identityTokenAudience`     | none               | A service account token for another audience, such as `vault` for [Vault](deployment.md#secrets-from-vault); never the Kubernetes API's                                                                                                    |
| `backup.at`, `backup.keep`         | `03:00`, `7`       | When the database is backed up, and how many backups are kept; see [Backups](#backups)                                                                                                                                                     |
| `networkPolicies`                  | `true`             | Turn off only if you enforce the same otherwise                                                                                                                                                                                            |
| `checkNetworkPolicies`             | `true`             | Turn off only to try nightmill where policies are ignored: runs then reach the cluster                                                                                                                                                     |

## On your cloud

What differs between clusters is how runs get their own kernel and who enforces network policies. The rest of this page is the same everywhere. Whatever you choose, the runner checks at start that a run cannot reach the Kubernetes API, and refuses to start if it can: a cluster that ignores network policies is found out before the first run.

### Google Kubernetes Engine (GKE)

GKE has gVisor built in: [GKE Sandbox](https://cloud.google.com/kubernetes-engine/docs/how-to/sandbox-pods).

- **Autopilot:** nothing to prepare. Sandboxed pods are supported, the RuntimeClass `gvisor` is there, and Dataplane V2 enforces network policies.
- **Standard:** add a node pool with `--sandbox type=gvisor` next to a normal one (GKE's own pods need it), and create the cluster with `--enable-dataplane-v2` so that network policies are enforced. GKE creates the RuntimeClass `gvisor`, and steers sandboxed pods to the sandbox nodes itself.

The chart's defaults fit: `runs.isolation: gvisor`, `runs.runtimeClass: gvisor`.

### Amazon EKS

EKS has no gVisor of its own, so the nodes for runs need it:

- **Nodes:** a managed or self-managed node group whose launch template installs `runsc` and `containerd-shim-runsc-v1` and adds the runtime to containerd, as in [gVisor's containerd guide](https://gvisor.dev/docs/user_guide/containerd/quick_start/). Label the nodes, such as `sandbox: gvisor`, and set `runs.nodeSelector` to that label. Fargate cannot run gVisor.
- **RuntimeClass:** `gvisor` with the handler `runsc`, as above.
- **Network policies:** turn them on in the Amazon VPC CNI add-on ([network policies for EKS](https://docs.aws.amazon.com/eks/latest/userguide/cni-network-policy.html)), or install Calico or Cilium.

### Azure Kubernetes Service (AKS)

AKS isolates pods in small VMs with [Pod Sandboxing](https://learn.microsoft.com/azure/aks/use-pod-sandboxing) (Kata Containers), not with gVisor. Each run still gets a kernel of its own.

- **Nodes:** a node pool with Pod Sandboxing, as Microsoft's guide describes: Azure Linux, and a VM size that allows nested virtualization.
- **Values:** `runs.isolation: microvm` and `runs.runtimeClass` set to the RuntimeClass AKS created, such as `kata-vm-isolation`; `kubectl get runtimeclass` shows its name.
- **Network policies:** create the cluster with Azure CNI powered by Cilium, or with Calico.

### Your own infrastructure

On clusters you run yourself (kubeadm, k3s, RKE2, Talos and others):

- **gVisor** on the nodes for runs, from [gVisor's containerd guide](https://gvisor.dev/docs/user_guide/containerd/quick_start/). k3s and RKE2 keep containerd's settings in a template of their own (`config.toml.tmpl`): add the runtime there, or it is lost at the next restart. Or Kata Containers, with `runs.isolation: microvm`.
- **Network policies:** Calico or Cilium. k3s enforces them with its embedded controller, as long as it is not turned off.
- **A registry** your nodes can pull from, and a default StorageClass, or your own PostgreSQL (`database.builtin: false`).

To try all of it on one machine first, see below.

## Several servers

With `server.replicas` above 1, several server pods share the work, and one
may fail without stopping the factory:

```yaml
server:
  replicas: 2
  storage:
    accessMode: ReadWriteMany # EFS, Azure Files, Filestore, NFS...
database:
  builtin: false # a highly available PostgreSQL of your own
  host: postgres.example.internal
  existingSecret: nightmill-postgres
```

- **What they share:** the database, with the job queue, sessions, settings and
  the command line's sign-ins in the browser, and a volume for the git mirrors,
  bundles and run logs. The chart refuses replicas above 1 without
  `ReadWriteMany` storage or shared storage (below), or with the built-in
  PostgreSQL, which is a single pod.
- **Without a `ReadWriteMany` volume:** the servers share object storage
  instead (S3-compatible, Azure Blob Storage or WebDAV), and each has a volume
  of its own, made with its pod and gone with it:

  ```yaml
  server:
    replicas: 2 # storage.accessMode stays ReadWriteOnce
  config:
    sharedStorage:
      s3:
        endpoint: https://s3.eu-central-1.amazonaws.com
        region: eu-central-1
        bucket: acme-nightmill
        prefix: shared/
    backups:
      copies: # needed: the backups on a server's own volume go with it
        s3: { endpoint: https://s3.eu-central-1.amazonaws.com, region: eu-central-1, bucket: acme-nightmill, prefix: backups/ }
  ```

  The secrets go into `serverSecret`: `shared_s3_access_key_id` and
  `shared_s3_secret_access_key`, `shared_azure_sas_token`, or
  `shared_webdav_password`. Without them a server does not start.
  - Each server keeps git copies of its own. A run's result also goes to the
    storage until it is pushed or dropped; a server that needs it, such as for
    the ticket's changes, takes it from there.
  - The output of a run reaches the other servers in parts every 5 seconds,
    and whole once the run ended. The server that follows the run shows it at
    once.
  - Recordings go there too, unless `recordings` has storage of its own.
  - Restoring a backup needs one server: `backup.restore` is refused here.
  - Give the bucket a lifecycle rule only for what nightmill does not delete
    itself: nothing, by default. Run logs go after `logs.keepDays`.
- **A server that fails:** its jobs go to the others after 90 seconds. Runs it
  had started go on: their pods keep running, and the server that takes the
  job over follows them with its runner, from its agent's output of that
  moment on, collects the result and reports the tokens of the whole run. A
  run whose agent had not started yet is started again from its stage, as
  its input went with the failed pod; its old pod, and its way out, are
  removed within about 3 minutes. A server that starts leaves the other
  servers' runs alone.
- **Updates** replace one pod at a time, and a PodDisruptionBudget keeps one
  running while nodes are drained.
- **Runs at once:** `runner.maxConcurrentRuns` is for all servers together.
  Each pod's runner takes the runs its server starts.
- **Code hosts and trackers** are looked at as often as with one server, and a
  host that asks to wait is left alone by all of them.
- **The egress proxy:** one pod by default. When it restarts, runs lose their
  connections for that time, and the runner registers them with it again once
  it is back, also those it follows for a server that failed. With `egress.replicas` above 1, runs keep their way out when one
  pod fails:

  ```yaml
  egress:
    replicas: 2
    storage:
      accessMode: ReadWriteMany # the replicas share the sealing key and the credentials
  ```

  - The runner registers each run with every replica (the headless Service
    `<release>-egress-replicas`), and again with one that starts later.
  - A run's connections go to one replica while it lives (`sessionAffinity:
    ClientIP`), and to another if that one fails. Open connections and MCP
    sessions on the failed replica end; agents connect again.
  - What a run used is added up from all replicas at its end. A replica that
    fails takes along the tokens it counted for the runs it served, so their
    costs show too low.
  - Credentials and providers entered on the Setup page reach every replica
    within 5 seconds.
  - The volume's access mode cannot be changed on an existing volume: to go from
    `ReadWriteOnce` to `ReadWriteMany`, copy the volume `<release>-egress` to a
    new one first, or enter the credentials again.

Behind an Ingress, any pod answers any request; sessions need no sticky routing.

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
- **Secrets:** a backup is of no use without `secrets_key` in the Secret
  `<release>-internal`. Keep a copy of that Secret elsewhere, or download the
  secrets under Settings → Setup checklist → Backups, as in
  [Downloading the secrets](deployment.md#downloading-the-secrets). On a new
  cluster, after `helm install`, decrypt the download and put `secrets_key`
  back; the other files go into your `serverSecret`:

  ```sh
  read -rs NIGHTMILL_PASSPHRASE && export NIGHTMILL_PASSPHRASE
  mkdir restored && docker run --rm -i -e NIGHTMILL_PASSPHRASE ghcr.io/jeremiaseh/nightmill \
    nightmill secret decrypt < nightmill-secrets-<time>.json | tar -x -C restored
  kubectl -n <namespace> patch secret <release>-internal \
    -p "{\"data\":{\"secrets_key\":\"$(base64 < restored/secrets_key | tr -d '\n')\"}}"
  kubectl -n <namespace> rollout restart deploy/<release>-server
  ```

  Helm keeps the Secret on later upgrades. Delete `restored/` afterwards.

## Keeping it

Copy elsewhere the volume `<release>-data` (the backups, git mirrors, logs) and
`<release>-egress` (the proxy's sealing key and the credentials sealed for
it), and the Secret `<release>-internal`: its `secrets_key` encrypts the
secrets stored in nightmill, and a backup is of no use without it.
`helm uninstall` keeps the volumes and that Secret; delete them yourself when
you mean to.

To update, set the new images and run `helm upgrade` with the same values.
