# Jira issues as tickets

With the `jira` tracker (package `@nightmill/tracker-jira`), an issue of a Jira project becomes a ticket when you give it a label. It works with Jira Cloud and Jira Data Center.

In the web interface, choose **Jira issues** where tickets come from, when you add a project (Settings → Setup checklist → Add a project) or change one (Projects → Change): the form takes the settings below and the token. On the command line or as code:

```yaml
# settings: nightmill config apply, or nightmill.yaml as code
projects:
  - slug: shop
    repository: github.com/acme/shop
    tracker:
      plugin: jira
      with:
        url: https://acme.atlassian.net
        project: SHOP
        email: nightmill@acme.com # Jira Cloud: whose API token it is
        # label: nightmill         # the default
        # progressTransition: In Progress # into work once nightmill starts
        # doneTransition: Done     # move the issue on when nightmill is done
```

1. Make an account for nightmill, or use your own, that may browse the project, comment and transition issues (or set both transitions to `false`).
2. **Jira Cloud:** create an [API token](https://id.atlassian.com/manage-profile/security/api-tokens) for it. **Data Center:** set `api: data-center` and create a personal access token; `email` is not needed.
3. Store the token as the plugin secret `api_token`: in the form, or the file `jira_api_token` in the [deployment](deployment.md). One token serves every project on Jira.
4. Set the label on an issue. Within a minute, nightmill starts working.

| Setting              | Default      | Meaning                                                                                 |
| -------------------- | ------------ | --------------------------------------------------------------------------------------- |
| `url`                | required     | The site, or Data Center's base URL; https                                              |
| `api`                | `cloud`      | `cloud` (email and API token) or `data-center` (personal access token)                  |
| `project`            | required     | The project key, such as `SHOP`                                                         |
| `label`              | `nightmill`  | Open issues with it are tickets                                                         |
| `email`              | none         | For Jira Cloud: the account's email                                                     |
| `progressTransition` | the only one | The transition, by name, into work once nightmill starts; `false`: none                 |
| `doneTransition`     | the only one | The transition, by name, that marks an issue done once nightmill is done; `false`: none |

nightmill uses Jira's REST API v2, from the server. The server needs to reach the Jira site.

## What happens

- The ticket is called like the issue, such as `SHOP-12`, and its branch `nightmill/shop-12`.
- The agent gets the issue's summary and description, in Jira's wiki markup. It does not get the comments; add what matters to the description.
- nightmill keeps **one comment** on the issue up to date: working on it, waiting for you, done, with a link to the ticket in nightmill (from `http.publicUrl`). It recognizes its own comment by its account and a comment property, not by its text.
- **The issue's status follows:** once nightmill starts, it moves the issue into work, but only from a status that has not started yet (To Do), never back from In Review or Done. When nightmill is done, it moves the issue to done. Without a name in the settings, it takes the only transition the issue offers to a status of that category; of several into work, the one with "progress" in its name. If that does not settle it, nothing moves, and the server's log says which transitions the issue offers: name one in `progressTransition` or `doneTransition`. `false` leaves the status alone. In the web interface, **Leave the status in Jira as it is** sets both to `false`.
- Removing the label or resolving the issue keeps the next run from starting, but stops no run that is going on. For that, cancel the ticket in nightmill.

## Whose issues count

An issue's description tells an agent what to do. So nightmill takes an issue only if:

- **a person set the label**, not an app such as Jira Automation. A label set when the issue was created counts as set by whoever created it.
- **nobody else has changed the summary or description since.** If someone has, nightmill waits until someone sets the label again, having read the new text. This is checked again right before each run.

Who may set labels at all is up to the project's permissions in Jira: anyone who may edit issues there can give one to nightmill. So **read the whole issue before you set the label**: with it, you make its text an instruction.

If an issue is not taken, the server's log says why.
