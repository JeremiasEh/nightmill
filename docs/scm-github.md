# GitHub and the control plane's git

Two packages connect nightmill to where code lives:

- `@nightmill/scm-github` talks to GitHub through a GitHub App: installation tokens, pull requests and reviews.
- `@nightmill/git` is the control plane's git. It keeps a bare mirror of each repository, makes bundles for runs, and checks and pushes their results.

Both run in the control plane only. No run sandbox ever sees a GitHub credential: a run gets a bundle and returns one.

## The GitHub App

### With one click

In the web interface, an administrator opens **Setup** and clicks **Create GitHub App** (for an organization, enter its name; GitHub Enterprise Server works too). GitHub shows the app with the permissions below and lets you change its name; after you confirm, nightmill stores the app's id in its [settings](deployment.md#settings-stored-in-nightmill) and its private key, encrypted, as a [secret](deployment.md#secrets-stored-in-nightmill). Then GitHub asks which repositories to install it on, and nightmill restarts to use it.

The app gets every permission below that a feature of nightmill may need, including Issues and Commit statuses; the tokens still ask only for what each request needs. If GitHub can reach nightmill's `publicUrl`, the app sends [webhooks](#webhooks), and nightmill keeps their secret, encrypted, as `github_webhook_secret`. This needs `secrets/server/secrets_key` (made by `setup.sh`), and neither `scm` in `nightmill.yaml` nor the file `github_private_key`: those would win.

### By hand

Create a GitHub App (on your account or organization) with these **repository permissions**, and nothing else:

| Permission    | Access       | What for                       |
| ------------- | ------------ | ------------------------------ |
| Contents      | Read & write | Fetching, pushing run branches |
| Pull requests | Read & write | Opening PRs, reading reviews   |
| Metadata      | Read         | Required by GitHub             |

Only if a [task](tasks.md#pull-requests) starts on `checks-failed`, or nightmill should [merge by itself](factory-yaml.md#merging), also **Checks: read** and **Commit statuses: read**. If a [command](tasks.md#commands) should report its result on GitHub, **Commit statuses: read & write**. For [issues as tickets](tracker-github.md), **Issues: read & write**. To deploy or release with your workflows ([`pipeline`](factory-yaml.md#deploying-with-your-cicd)), **Actions: read & write**: nightmill then only starts and reads workflow runs, with tokens that have only that permission. After you change the permissions of an app, its installations have to accept them.

Leave **Workflows** off. The tokens nightmill makes never ask for it, so GitHub refuses any push from a run that changes `.github/workflows`: an agent cannot change your CI. If the app has more permissions, the tokens still have only these.

Install the app on the repositories nightmill should work on. Then generate a private key and store it as the plugin secret `private_key`: the file `github_private_key` in the [deployment](deployment.md).

```yaml
scm:
  github:
    appId: "123456" # or the app's client id
    # apiUrl: https://ghe.example.com/api/v3   # GitHub Enterprise Server
    # host: ghe.example.com
```

### Tokens

Each request is made with an installation token, and each token is created:

- for a single repository;
- with exactly the permissions above, where those for checks, statuses and issues are in tokens of their own, made only when needed;
- for at most an hour, and reused until five minutes before it expires.

The app's own JWT is valid for ten minutes and is used only to create tokens.

API errors carry GitHub's message but never a token. Pagination links are followed only within the configured API, so a token cannot be sent elsewhere.

### Webhooks

Without webhooks, nightmill asks GitHub every minute what changed. With them, GitHub tells it: nightmill looks at the project a few seconds later, and asks on its own only every ten minutes, in case a delivery was lost. Tasks that are due still start every minute.

They need an address that GitHub can reach: `http.publicUrl` with https and a public name. An app made [with one click](#with-one-click) gets them by itself when the address is such; an instance only in your own network goes on asking every minute.

For an app made by hand, or one made before nightmill could take webhooks:

1. In the app's settings on GitHub, under **Webhook**, turn on **Active**, set the URL to `https://<publicUrl>/api/v1/hooks/github`, and enter a secret: a long random value, such as from `openssl rand -hex 32`.
2. Store the same secret as the file `github_webhook_secret` in the [deployment](deployment.md).
3. Under **Permissions & events**, subscribe to: Issues, Issue comment, Pull request, Pull request review, Pull request review comment, Check suite, Status and Push.

nightmill checks each delivery's `X-Hub-Signature-256` against the secret, and refuses deliveries without a valid one (401). A delivery only makes nightmill look sooner; what it does next, it reads from GitHub itself. Deliveries over 1 MB are refused and left to the next look.

### Reviews

`listReviews` returns submitted reviews with their verdicts (`approved`, `changes_requested`, `commented`), oldest first, each with its inline comments.

- Pending and dismissed reviews are skipped.
- `canWrite` says whether the author may push to the repository, as GitHub reports it. On a public repository anyone can review.
- A comment on a line that has since changed keeps its original line number.

The orchestrator uses these reviews for rework, per [the rework loop](orchestrator.md).

## The git mirror

`GitMirror` keeps one bare repository per repository at `<root>/<host>/<owner>/<name>.git`.

```
sync ──▶ bundle(at, branch) ──▶ run ──▶ importResult(bundle, base) ──▶ push
```

- **sync** fetches every branch from the host and prunes deleted ones. SHA-1 and SHA-256 repositories both work.
- **bundle** makes a run's input: the branch at a commit, with its history. A throwaway repository borrows the mirror's objects for this, so the mirror's own branches are never touched.
- **importResult** takes a run's result in. The result comes from a sandbox, so it is checked first:
  - it must contain exactly the run's branch;
  - its objects are verified (`transfer.fsckObjects`);
  - its commit must build on the commit the run started from, so a run cannot rewrite history.

  It is then kept under `refs/nightmill/results/<run id>` until it is pushed.
- **push** is never forced. If someone pushed to the branch meanwhile, GitHub refuses the push and nothing is lost; the publication fails and the ticket says so.

Git runs hardened:

- It reads no user, system or repository configuration and runs no hooks.
- It may use only the configured transports (`https`).
- It follows no redirects, since that would carry credentials elsewhere.
- Credentials travel in git's environment (`GIT_CONFIG_*`), never on its command line or in URLs. A remote URL with a password in it is refused.
