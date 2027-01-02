# An external stage's receiver

[`receiver.mjs`](receiver.mjs) takes the calls of an
[`external` stage](../../docs/factory-yaml.md#external-stages), checks their
signature, and answers nightmill: a person approves or rejects on the command
line. A real receiver would open a record in the change management tool and
answer once it is decided.

1. Set the secret `stages_change_board` in nightmill, under Settings → Secrets.
2. Add the stage to the organization's library, under Settings → Policies →
   Library, or in `nightmill.yaml`:

   ```yaml
   policies:
     stages:
       change-board:
         kind: external
         url: https://changes.example.com/nightmill
         secret: change_board
   ```

3. Start the receiver with the same secret, behind HTTPS:
   `NIGHTMILL_STAGE_SECRET=... node receiver.mjs`.
4. **Send a test call** beside the stage in the library: the receiver prints
   that the secret matches.
5. A project uses it in its `factory.yaml`: `board: { uses: org://change-board }`.

## Approvals in the CI/CD

An external stage with a `pipeline` starts a pipeline whose job waits for an
environment's reviewers:

- [`approve.github.yml`](approve.github.yml): a GitHub Actions workflow, for
  GitHub Environments with required reviewers;
- [`approve.gitlab-ci.yml`](approve.gitlab-ci.yml): a GitLab job, for protected
  environments with approvals.
