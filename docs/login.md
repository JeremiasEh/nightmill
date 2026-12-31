# Accounts and login

People sign in to the [web interface](web.md) with an account on this nightmill, through your organization's sign-in service, or both.

## Roles

Everyone has one or more roles, named as in a company. Each role gives an **access** level and decides some **kinds of gates**:

| Role            | Access     | Decides gates of the kinds | Answers agents | For                                                    |
| --------------- | ---------- | -------------------------- | -------------- | ------------------------------------------------------ |
| `stakeholder`   | `viewer`   | none                       | no             | following the work and its costs                       |
| `product-owner` | `reviewer` | requirements, verification | yes            | stories and acceptance; never code or a merge          |
| `developer`     | `reviewer` | code                       | yes            | reviewing and approving code, which merges it          |
| `architect`     | `reviewer` | architecture, code         | yes            | changes to the architecture model and decision records |
| `operations`    | `reviewer` | deploy                     | no             | deployments                                            |
| `admin`         | `admin`    | all                        | yes            | everything, also people, settings and setup            |

These are the defaults. **People → Roles** renames them, changes what they decide, and adds others (or `roles` in `nightmill.yaml`, below). `viewer`, `reviewer` and `admin` are built in and never change: `viewer` looks, `reviewer` decides every gate, `admin` changes everything. Accounts from before company roles keep them, and [API tokens](api.md#api-tokens) have only these.

| Access     | May                                                                                                           |
| ---------- | ------------------------------------------------------------------------------------------------------------- |
| `viewer`   | See the projects one is a [member](#roles-in-a-project) of (administrators: all): tickets, run logs, costs    |
| `reviewer` | Also decide the gates of its roles' kinds and answer agents                                                   |
| `admin`    | Also retry and cancel tickets, start [tasks](tasks.md), [repeat runs](quality.md), change people and settings |

**Kinds of gates** follow from what the stage does (see [`gateKind`](factory-yaml.md#gate-kinds)):

- `requirements`: a stage that `delivers` only documents, such as stories: files under `docs/` or `architecture/`, or text files.
- `architecture`: one that delivers into `architecture/` or a folder of decision records (`adr/`).
- `code`: every stage that may change code, also one that delivers other files, and manual stages. Its gate merges, so only roles with `code` can approve it.
- `verification`: a stage that `verifies`, and test stages a person runs.
- `deploy`: each environment of a deploy stage.

Someone with several roles may do what any of them may. People → Roles cannot leave nightmill without an administrator. If a gate in `factory.yaml` names `approvers`, only they may decide it, whatever their roles, as long as their access is `reviewer` or more. Name people by their e-mail address: as `user:you@example.com`, or behind a `role:` in `nightmill.yaml`.

### Your own roles

```yaml
roles:
  product-owner:
    title: Product owner
    access: reviewer
    gates: [requirements, verification]
    answers: true
  qa:
    title: Quality assurance
    description: Checks every change before it is released.
    access: reviewer
    gates: [verification]
```

`roles` replaces the defaults as a whole: list every role you want. A role that people still have cannot be removed in the web interface; give them another first. A role removed from `nightmill.yaml` gives nothing any more, also to those who had it. Changes count after the restart that settings need.

### Roles in a project

A project's roles say who its **members** are, and what they may do there. Only its members and the administrators see a project at all: its tickets, runs, logs, costs, tasks and figures, on Home and in the reports too. Anyone else gets "no such project" or "no such ticket". A role that gives nothing more than one's own, such as `stakeholder` or `viewer`, makes someone a member who only looks; `viewer: [everyone]` opens the project to all. A project with no roles is seen by administrators only.

They can also give more in the project than elsewhere: who reviews or administers one project need not do so everywhere.

```yaml
projects:
  - slug: shop
    repository: github.com/acme/shop
    roles:
      developer: ["group:shop-developers"]
      admin: ["user:lead@example.com"]
```

- Rules are written as under `login.oidc.roles`: `group:<name>` (the identity provider's groups, as they were at login), `user:<e-mail address>` or `everyone`.
- They name roles as above, the built-in ones or your own, and **only give more**: an account keeps its own roles everywhere, and has those of the project there too. So everyone needs a role of their own, such as `stakeholder: [everyone]` for the provider.
- They count for what is done with a project's tickets and tasks: deciding gates and answering agents, retrying and cancelling tickets, starting tasks and repeating runs (`admin`). Settings, people and setup stay with administrators of nightmill.
- Gates that name `approvers` still decide alone who may decide them. To decide in the web interface, an approver has to be a member too.
- The organization's [API tokens](api.md#api-tokens) see every project; a personal token sees what its person sees.
- [API tokens](api.md#api-tokens) have only their own role.

Roles are about the web interface and its [API](api.md). Who may review on GitHub is decided there, and whoever may use Docker on the host may use the whole command line.

## The first administrator

As long as nobody is `admin`, the web interface asks for the first one instead of a login. Only who has the **setup code** can create it: the server makes a new one at each start and writes a link with it to its log.

```sh
docker compose logs server | grep setup
```

Open the link; the code is in its `#` part, which the browser sends to no server. Choose name, e-mail address and a password of at least 15 characters. After that, the code is used up and the page is gone. The code cannot be guessed, so wrong ones are only answered and logged; the right one always works. On the command line, `nightmill user add` works as well, and ends the setup too.

## Accounts with a password

There is no sign-up and no default password. Administrators create accounts under [People](web.md#people) in the web interface, or on the command line:

```sh
docker compose exec server nightmill user add you@example.com --name "Your Name" --role developer
```

nightmill picks the password and shows it once. `--role` takes a [role](#roles) by name; without it, the account is an `admin`. `user role` changes the role at once, `user password` sets a new password and logs the account out, `user remove` takes away all access.

## Login through OpenID Connect

nightmill works with providers that speak OpenID Connect, such as Keycloak, Entra ID, Okta or Google.

**In the web interface:** under Settings → Setup checklist → Sign-in, an administrator enters the provider, the client and the groups. nightmill checks that the provider answers, keeps the client secret encrypted in its [secret store](deployment.md#secrets-stored-in-nightmill), stores the rest in its [settings](deployment.md#settings-stored-in-nightmill) and restarts. This works unless `nightmill.yaml` sets `login` as [configuration as code](deployment.md#configuration-as-code). **By hand:**

1. At the provider, create a client (also called application) for the authorization code flow. Its redirect address is your [`http.publicUrl`](api.md#reaching-it) followed by `/api/v1/login/oidc/callback`, such as `https://nightmill.example.com/api/v1/login/oidc/callback`. Let the provider put the person's groups into the ID token or the userinfo answer.
2. Store the client's secret as `secrets/server/oidc_client_secret`.
3. Add this to the [settings](deployment.md#settings-stored-in-nightmill): `nightmill config export > s.yaml`, add it, and `nightmill config apply s.yaml`; with [configuration as code](deployment.md#configuration-as-code), to `nightmill.yaml`:

   ```yaml
   login:
     oidc:
       name: Keycloak # on the login button
       issuer: https://login.example.com/realms/acme
       clientId: nightmill
       roles:
         admin: ["group:nightmill-admins"]
         developer: ["group:developers"]
         product-owner: ["group:product"]
         stakeholder: [everyone]
   ```

4. Restart the server: `docker compose restart server`. The login page now has a button.

| Setting under `login.oidc` | Default                    | Meaning                                                                                                |
| -------------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------ |
| `issuer`                   | required                   | The provider's address; `<issuer>/.well-known/openid-configuration` must exist                         |
| `clientId`                 | required                   | The client's id at the provider                                                                        |
| `roles.<role>`             | required                   | Who gets the role: `group:<name>`, `user:<e-mail address>` or `everyone`. Each one that matches counts |
| `name`                     | `single sign-on`           | What the button says                                                                                   |
| `scopes`                   | `[openid, email, profile]` | What to ask for. Some providers need `groups` here                                                     |
| `groupsClaim`              | `groups`                   | Where the groups are, such as `roles` for app roles in Entra ID                                        |
| `trustEmail`               | `false`                    | Accepts addresses the provider does not call verified; see below                                       |
| `publicClient`             | `false`                    | The client has no secret                                                                               |

- **`everyone` is everyone the provider lets in.** With a public one such as Google, that can be anybody with an account there, unless you limit the application to your organization.
- **Nobody gets in without a role.** The server then logs the groups the provider sent, which helps to set this up. Keycloak, for one, may send `/developers` instead of `developers`, and Entra ID sends ids instead of names.
- **The provider decides about the roles** on every login. A session lasts one day, so someone who leaves a group loses the role after a day at the latest. `nightmill user remove` ends a session at once, but the person can sign in again as long as the provider says so.
- **E-mail addresses** decide who is an approver, so the provider has to call them verified. Entra ID does not say. Set `trustEmail: true` there, but only if people cannot change their address themselves.
- **If there is an account with a password** for the same address, both lead to the same account, and it keeps the role it got on the command line. An address that moves on to another person does not give them the old account: remove that one first.
- **Keep an account with a password** for the day the provider is down.
- **Signing out** ends the session in nightmill, not at the provider.

## Provisioning with SCIM

With SCIM, the identity provider keeps nightmill's accounts itself: Entra ID, Okta and others create them, change them, and take them away. Someone who leaves loses access at once, not at their next login; and the ID token need not carry groups.

It needs [login through OpenID Connect](#login-through-openid-connect): SCIM says who has an account and in which groups, the login who is at the keyboard.

1. Make a long random token (at least 32 characters), such as `openssl rand -hex 32`, and store it as `secrets/server/scim_token` (or as the stored secret `scim_token`, under Settings → Secrets). It counts at once.
2. At the provider, set up provisioning with the tenant URL `<publicUrl>/scim/v2`, such as `https://nightmill.example.com/scim/v2`, and the token as its secret token (bearer).
3. Assign the people and groups. The groups are what `login.oidc.roles` names as `group:<name>`: SCIM's group names, as the provider sends them.

- **Roles come from the SCIM groups** through `login.oidc.roles`, and change as soon as the provider changes a group or its members. `user:` and `everyone` rules count too. For such an account the login only says who it is; the groups in its ID token give no role.
- **Deactivating** (`active: false`) or deleting a user takes away all access at once and ends their sessions. The user stays in the history of tickets.
- **Accounts with a password** are left to the command line: SCIM may find them by address, but it changes neither their role, name nor address, and never takes them away. So the account for the day the provider is down stays.
- The groups also count for [roles in a project](#roles-in-a-project).
- nightmill supports `Users` and `Groups` with `GET`, `POST`, `PUT`, `PATCH` and `DELETE`, and filters with `eq` on `userName`, `externalId`, `emails` and `id` (users) or `displayName`, `externalId` and `id` (groups). It keeps a user's e-mail address, name and whether they are active; other attributes are accepted and not kept.
- What SCIM changes is in the audit log, by `SCIM`.
- **Whoever has the token can make administrators**, as the provider can: keep it like an administrator's password, and replace it if it may have leaked. It is compared in constant time; without it, every SCIM request is refused.

## Security

- The login uses PKCE, `state` and `nonce`, and nightmill checks the ID token's signature. Tokens of the provider are not kept.
- Passwords, sessions and other websites: see [API](api.md#security).
