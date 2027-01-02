# todo: a check of your own

A complete check by nightmill's [check contract](../../../docs/custom-agents.md#the-check-contract),
in a few lines of shell: [`check.sh`](check.sh) reads the task, looks at the
files the change adds or modifies, and reports each `TODO` in them as a finding.

```sh
docker build -t registry.example.com/checks/todo:1 .
docker push registry.example.com/checks/todo:1
docker buildx imagetools inspect registry.example.com/checks/todo:1   # its digest
```

Then add it to the organization's library of stages, under **Policies →
Guardrails → Library of stages** or `policies.stages` in `nightmill.yaml`:

```yaml
todo:
  kind: check
  image: registry.example.com/checks/todo@sha256:…
  failOn: medium
  with: { severity: medium }
```

A project takes it with `todo: { uses: org://todo }` in its `factory.yaml`.
