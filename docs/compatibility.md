# Compatibility

What stays stable when you update nightmill, and how changes that break something are made. [Upgrading](upgrading.md) lists, per release, what actually changed. How to report a weakness is in [SECURITY.md](https://github.com/JeremiasEh/nightmill/blob/main/SECURITY.md).

## Versions

nightmill follows [Semantic Versioning](https://semver.org): `MAJOR.MINOR.PATCH`.

- **Patch releases** (0.8.1) fix bugs and weaknesses. They change nothing you rely on, and need nothing from you but the update.
- **Minor releases** (0.9.0) add features. Before 1.0, a minor release may also change something you rely on. Each such change is in [Upgrading](upgrading.md), with what to do.
- **From 1.0 on**, only a major release (2.0) breaks what is promised below.

Only the newest minor version gets fixes, security fixes included ([SECURITY.md](https://github.com/JeremiasEh/nightmill/blob/main/SECURITY.md#supported-versions)).

## What is promised

| What                                                         | Stable                                                                                                                                                                                                                                                |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The [API](api.md) under `/api/v1`                            | Routes, their roles, and the fields they take and return. New routes, new optional fields in requests and new fields in answers are not breaking: clients should ignore fields they don't know. [`openapi.json`](openapi.json) describes each version |
| `nightmill.yaml` ([Deployment](deployment.md#nightmillyaml)) | Settings and what they mean, and their defaults where a changed default would change what runs may do or what needs a person                                                                                                                          |
| `factory.yaml` ([reference](factory-yaml.md))                | Its keys, checked by the [JSON Schema](https://github.com/JeremiasEh/nightmill/blob/main/schemas/factory.schema.json); a repository's file keeps working in newer versions                                                                            |
| The command lines ([CLI](cli.md))                            | Commands, options and exit codes, and output meant for scripts (`--json`, CSV). Text meant for people may change                                                                                                                                      |
| Plugin contracts ([Plugins](plugins.md))                     | The interfaces in `@nightmill/sdk`. A breaking change raises `SDK_VERSION`, and nightmill refuses plugins built for another one with a message                                                                                                        |
| Metrics ([Observability](observability.md))                  | Names and labels of metrics; dashboards and alerts built on them keep working                                                                                                                                                                         |
| Data                                                         | An update keeps every ticket, run, setting, secret and audit entry. The database changes by itself at the first start                                                                                                                                 |

Not promised: the database schema (use the API, not the tables), the contents of run bundles and images, the web interface's layout, log lines (except the fields named in [Observability](observability.md)), and anything a page calls experimental.

## How a breaking change is made

1. **Said ahead:** where it can be, the old form keeps working for at least one more minor release and at least 30 days, whichever is longer, and `nightmill check` and the server log warn where it is used, saying what to use instead.
2. **Listed:** [Upgrading](upgrading.md) names it under "What you have to do" or "What behaves differently", with the release it came in.
3. **Safe by default:** a change that touches security, such as a role, what a token reaches, or what runs may access, never opens anything by itself. If in doubt, the new version is stricter, and Upgrading says how to open it again.
4. **In the release notes:** the pull request's title says what changed for users.

## Going back

Updates go forward only: the database is changed at the first start, and an older version may not run on it. To go back, restore the backup taken before the update ([Backups](deployment.md#backups)). Take one before each update: `docker compose run --rm backup now`.

## The Mac app

[The Mac app](macos-app.md) speaks to nightmill only through the API, so what is promised for the API holds for it. A newer app may use routes that an older server lacks: keep the app and the server at the same minor version.
