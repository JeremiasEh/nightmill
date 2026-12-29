# Security

nightmill runs coding agents on your servers, with your code and your model keys. Its security
matters more than any feature, and reports of weaknesses are welcome.

## Reporting a vulnerability

Please report it privately, not in a public issue, pull request or discussion: open the
repository's **Security** tab and choose
[**Report a vulnerability**](https://github.com/JeremiasEh/nightmill/security/advisories/new).
Only the maintainers see the report.

Say what is affected (version, component, configuration), how to reproduce it, and what an
attacker gains. A proof of concept helps, but don't test against installations that aren't
yours, and don't access other people's data.

What happens next:

1. We confirm that the report arrived, and say whether we can reproduce it.
2. We fix it in private, in a
   [security advisory](https://docs.github.com/en/code-security/security-advisories) with its
   own temporary fork, and ask for a CVE where it fits.
3. A release brings the fix. The advisory is published with it, naming what is affected, what to
   do, and you, unless you prefer not to be named.

We ask you to keep the vulnerability to yourself until the release is out, or for 90 days,
whichever comes first. If it is being exploited, we publish sooner.

## Supported versions

nightmill is before 1.0. Security fixes go into the next release of the newest minor version.
Older versions don't get fixes: update to the newest release ([Upgrading](docs/upgrading.md) says
what changes between versions).

## What counts

These are vulnerabilities, and the kinds of report we most want:

- A run reaches what it should not: the network beyond its allowlist, the host, other runs,
  credentials (model keys, code host tokens, secrets), or the Docker or Kubernetes API.
- An agent or a repository's content (a ticket, `factory.yaml`, code, test output) gets past a gate,
  approves or merges its own work, changes protected paths or tests unseen, or widens what runs
  may do.
- Someone acts beyond their role: a viewer or token doing what needs another role, one project or
  organization seeing another's data, or getting around login, single sign-on, SCIM or the audit
  log.
- Secrets leak into logs, errors, run bundles, pull requests, notifications, metrics or backups.
- Web weaknesses in the API or web interface: XSS, CSRF, injection, open redirects, and so on.
- A release artifact, image or the install script can be tampered with unnoticed.

These are not vulnerabilities in nightmill:

- What an administrator configures on purpose, such as an allowlist that opens the network, a
  network profile, an MCP server, or auto-merge for risky projects. Report it anyway if the
  documentation makes it look safer than it is.
- Weaknesses of a model or an agent (Claude Code, Codex, Gemini CLI, OpenCode) that stay inside the sandbox
  and the gates; tell their makers. What nightmill should then still catch is in scope.
- Missing hardening without a way to exploit it, reports from automated scanners alone, and
  denial of service by an administrator.

## How nightmill is built to be safe

- **Runs are sandboxed:** each run gets its own container (gVisor, or a RuntimeClass on
  Kubernetes), without privileges, with a read-only system and resource limits. See
  [Runner](docs/runner.md) and [Kubernetes runner](docs/kubernetes-runner.md).
- **One way out:** runs reach the network only through the [egress proxy](docs/egress.md), which
  allows what is listed and adds credentials itself. A run never holds a model key or a code host
  token.
- **People decide what matters:** gates, minimum gates no project can drop, protected acceptance
  tests, and risk ratings decide what is merged without a person ([Quality](docs/quality.md)).
- **Roles and accounts:** login with single sign-on, roles per project, SCIM, and tokens limited to
  what they are for ([Login](docs/login.md), [API](docs/api.md)).
- **A record nobody can rewrite unseen:** the audit log is a hash chain that can be verified and
  sent to a SIEM ([Deployment](docs/deployment.md#tamper-evident-audit-log)).
- **Secrets** are files that only the service needing them reads, or encrypted in the database,
  and kept out of logs and messages
  ([Deployment](docs/deployment.md#secrets-stored-in-nightmill)).
- **Releases can be checked:** images carry an SBOM and build provenance, and the release archive,
  the install script and the Mac app have GitHub build attestations
  (`gh attestation verify <file> --repo JeremiasEh/nightmill`).

[Compatibility](docs/compatibility.md) says what stays stable between versions.
