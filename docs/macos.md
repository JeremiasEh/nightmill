# macOS

gVisor, the sandbox of runs, needs a Linux kernel. On a Mac, nightmill therefore runs in a small Linux VM with its own Docker and gVisor: a [Colima](https://github.com/abiosoft/colima) profile named `nightmill`. `setup.sh` creates and starts it; nothing else changes. The runs are isolated exactly as on Linux, and the services behave the same.

You need macOS 13 or later (Apple silicon or Intel) and [Homebrew](https://brew.sh):

```sh
brew install colima docker docker-compose
```

Docker Desktop may stay installed; nightmill does not use it. Then install nightmill as in [Deployment](deployment.md#installing-it). `setup.sh` starts the VM, installs gVisor in it (a pinned version, checked against its checksum), and says how to start nightmill:

```sh
docker --context colima-nightmill compose up -d
```

The web interface is at `http://localhost:7080`, as on Linux: the VM forwards the port. The [Mac app](macos-app.md) connects to it there, and to any other nightmill.

## The VM

| Setting      | Default | Set before the first `setup.sh` with |
| ------------ | ------- | ------------------------------------ |
| CPUs         | 4       | `NIGHTMILL_VM_CPUS`                  |
| Memory (GiB) | 8       | `NIGHTMILL_VM_MEMORY_GB`             |
| Disk (GiB)   | 60      | `NIGHTMILL_VM_DISK_GB`               |

Each run takes the CPUs and memory its stage allows, so the VM bounds how many runs fit at once. To change CPUs or memory later, edit `~/.colima/nightmill/colima.yaml` and run `colima restart --profile nightmill`.

The VM sees only the deployment's directory, under the same path, and nothing else of your Mac. If you move the deployment, change `mounts` in the same file, and restart the VM.

The VM does not start by itself after a restart of the Mac: `colima start --profile nightmill`, and nightmill's services come back up with it. The data lives on the VM's disk; `colima delete --profile nightmill` removes it for good.

## How it is tested

GitHub's macOS runners cannot start VMs, so CI runs the same Colima VM on Linux, sets nightmill up in it with `NIGHTMILL_VM=colima`, and starts a sandbox with gVisor there. The Mac-specific part, the VM's type (`vz`) and file sharing (`virtiofs`), is Colima's.
