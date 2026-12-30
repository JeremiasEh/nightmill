# Linear issues as tickets

With the `linear` tracker (package `@nightmill/tracker-linear`), an issue of a Linear team becomes a ticket when you give it a label.

In the web interface, choose **Linear issues** where tickets come from, when you add a project (Settings → Setup checklist → Add a project) or change one (Projects → Change): the form takes the team, the label, the state and the key. On the command line or as code:

```yaml
# settings: nightmill config apply, or nightmill.yaml as code
projects:
  - slug: shop
    repository: github.com/acme/shop
    tracker:
      plugin: linear
      with:
        team: ENG # the team's key, as in ENG-12
        # label: nightmill   # the default
        # progressState: In Progress # into work once nightmill starts
        # doneState: Done    # move the issue to this state when nightmill is done
```

1. Make a Linear account for nightmill, or use your own, that is a member of the team.
2. Create a **personal API key** for it (Settings → Security & access → Personal API keys), with access to read, to create comments and to write issues (or set `progressState` to `false` and leave out `doneState`); limit it to the team if you like.
3. Store the key as the plugin secret `api_key`: in the form, or the file `linear_api_key` in the [deployment](deployment.md). One key serves every project on Linear.
4. Create the label in the team (or workspace), and set it on an issue. Within a minute, nightmill starts working.

| Setting         | Default                 | Meaning                                                                      |
| --------------- | ----------------------- | ---------------------------------------------------------------------------- |
| `team`          | required                | The team's key, such as `ENG`                                                |
| `label`         | `nightmill`             | Open issues of the team with it are tickets; upper and lower case are alike  |
| `progressState` | the first started state | The workflow state, by name, once nightmill starts; `false`: none            |
| `doneState`     | none                    | The workflow state, by name, that marks an issue done once nightmill is done |

nightmill uses Linear's GraphQL API, from the server, which needs to reach `api.linear.app`. An OAuth access token works in place of the API key.

## What happens

- The ticket is called like the issue, such as `ENG-12`, and its branch `nightmill/eng-12`.
- The agent gets the issue's title and description, in Markdown. It does not get the comments; add what matters to the description.
- nightmill keeps **one comment** on the issue up to date: working on it, waiting for you, done, with a link to the ticket in nightmill (from `http.publicUrl`). It recognizes its own comment by its account and how it starts.
- Once nightmill starts, it moves the issue into work: to `progressState`, or else the team's first state of the type _started_, such as In Progress. Only from triage, backlog or a state not yet started, never back.
- The pull request says `Closes ENG-12`: with Linear's GitHub or GitLab integration, merging it closes the issue. With `doneState`, nightmill moves the issue there itself when it is done.
- Removing the label, or completing or cancelling the issue, keeps the next run from starting, but stops no run that is going on. For that, cancel the ticket in nightmill.

## Whose issues count

An issue's description tells an agent what to do. So nightmill takes an issue only if:

- **a person set the label**, not an integration or app, such as Slack or an automation. A label set when the issue was created counts as set by whoever created it; an issue an integration created has nobody who set it.
- **nobody else has changed the title or description since.** If someone has, nightmill waits until someone sets the label again, having read the new text. This is checked again right before each run.

Who may set labels at all is up to the team's members in Linear: anyone in the team can give an issue to nightmill. So **read the whole issue before you set the label**: with it, you make its text an instruction.

If an issue is not taken, the server's log says why.
