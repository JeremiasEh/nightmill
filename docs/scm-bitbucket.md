# Bitbucket

The `bitbucket` plugin (package `@nightmill/scm-bitbucket`) makes Bitbucket Cloud the SCM host of a project. nightmill fetches and pushes through it, opens pull requests, reads their approvals and comments, reads and reports build statuses, and merges when it may. Bitbucket Data Center has another API and is not supported. Bitbucket's issues are not tickets; use [Jira](tracker-jira.md) or [files in the repository](tracker-git.md).

```yaml
# settings: nightmill config apply, or nightmill.yaml as code
scm:
  bitbucket: {}

projects:
  - slug: shop
    repository: bitbucket.org/acme/shop # <workspace>/<repository>
    scm: bitbucket # needed only if there is more than one host under `scm`
```

## The token

nightmill uses one access token, stored as the plugin secret `token`: the file `bitbucket_token` in the [deployment](deployment.md), or entered under **Settings → Setup checklist → Your code → Bitbucket**, which stores it [in nightmill](deployment.md#secrets-stored-in-nightmill) and sets `scm.bitbucket` in the stored settings.

Use a **repository access token** (or a project or workspace access token, with Premium, for several repositories): its user is a bot that belongs to them only. Give it the scopes **Repositories: Write**, **Pull requests: Write** and **Pipelines: Read**; **Pipelines: Write** too to start [custom pipelines](factory-yaml.md#deploying-with-your-cicd) for deployments and releases.

- **Who may approve:** Bitbucket tells a token whether someone may write to the repository only with **Repositories: Admin**. Without that scope, nightmill counts the approvals and requested changes only of the [approvers](factory-yaml.md) a gate names, such as `approvers: ["user:alice"]`, with the Bitbucket nickname. With it, it also counts everyone who has write or admin permission on the repository itself; permissions through groups or the workspace are not seen, so name those people as approvers.
- Protect the default branch with a **branch restriction** so that nobody, nightmill included, pushes to it directly. nightmill pushes only `nightmill/…` branches anyway.

### What runs in CI

As on GitLab, a run's branch could change `bitbucket-pipelines.yml`, and its pipeline would run that. Such a change counts as [high risk](factory-yaml.md#risk), so it is never merged without a person; but its pipeline still runs. Keep deployment secrets in **deployment variables** of environments that only the default branch deploys to.

## Pull requests

- A run's pull request comes from a branch in the repository itself; pull requests from forks are never taken as nightmill's. Drafts are Bitbucket's draft pull requests.
- **Reviews:** Bitbucket has no reviews like GitHub's, so nightmill reads the pull request's participants and comments. **Approve** counts as an approval, **Request changes** as changes requested, and every comment as a review that only comments; an inline comment keeps its file and line. Each counts for the commit the pull request had when it was made, as its activity shows, so as on GitHub only those on nightmill's latest commit decide.
- **Merging:** nightmill merges only the commit it checked, with the strategy `method` names (merge commit, squash or rebase), as far as the repository's merge checks allow. If Bitbucket merges in the background, nightmill looks again.
- **Checks** are the commit's build statuses: those of Pipelines and other services. nightmill's own checks appear there too.

## Webhooks

Without webhooks, nightmill asks Bitbucket every minute what changed. With one, Bitbucket tells it, and nightmill looks at the repository a few seconds later. Bitbucket must be able to reach nightmill's `publicUrl`.

1. In the repository, **Repository settings → Webhooks → Add webhook**: the URL `https://<publicUrl>/api/v1/hooks/bitbucket`, a **secret** (a long random value, such as from `openssl rand -hex 32`), and the triggers **Repository: Push**, **Pull request: Created, Updated, Approved, Changes request created, Merged, Declined, Comment created** and **Build status: Created, Updated**.
2. Store the same secret as the file `bitbucket_webhook_secret` in the [deployment](deployment.md).

nightmill checks each delivery's signature (`X-Hub-Signature`, HMAC-SHA256 with the secret) and refuses those without a valid one (401). A delivery only makes nightmill look sooner; what it does next, it reads from Bitbucket itself.
