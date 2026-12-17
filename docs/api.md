# API

`server` has an HTTP API to follow tickets and runs and to decide gates. The [web interface](web.md) is built on it. It is not stable yet.

## Accounts

Every route but the login needs an account: `viewer`, `reviewer` or `admin`. See [Accounts and login](login.md).

## Reaching it

The API listens on `http://localhost:7080`, for the host itself only. For another port, run `NIGHTMILL_PORT=8000 ./setup.sh` and set `http.publicUrl` to match.

- **From another computer**, the simplest way is an SSH tunnel: `ssh -L 7080:localhost:7080 <host>`, then open `http://localhost:7080` there.
- **For several people**, put a reverse proxy with HTTPS in front, on the same host, and set `http.publicUrl` to its address, such as `https://nightmill.example.com`. The proxy or tunnel has to pass on the `Host` header, or send `localhost`. If `http.publicUrl` is missing or wrong, logging in fails with "requests from other websites are not allowed". Without HTTPS, passwords would cross the network in the clear.

## Endpoints

All are under `/api/v1` and speak JSON. The answers' types are in [`types.ts`](../packages/server/src/api/types.ts).

| Method | Path                                | Does                                                                                                                                                                                                                                                                                           |
| ------ | ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/health`                           | Says that the server runs; needs no login                                                                                                                                                                                                                                                      |
| POST   | `/session`                          | Logs in with `email` and `password`; sets a cookie                                                                                                                                                                                                                                             |
| GET    | `/login`                            | Whether one can log in at a provider; needs no login                                                                                                                                                                                                                                           |
| GET    | `/login/oidc`                       | Sends the browser to the provider; needs no login. It comes back to `/login/oidc/callback`                                                                                                                                                                                                     |
| GET    | `/session`                          | Who is logged in, and their role                                                                                                                                                                                                                                                               |
| DELETE | `/session`                          | Logs out                                                                                                                                                                                                                                                                                       |
| POST   | `/password`                         | Changes the password: `current`, `password`. Ends the account's other sessions                                                                                                                                                                                                                 |
| GET    | `/projects`                         | Projects with their cost, number of tickets per status, and how much of each budget is used                                                                                                                                                                                                    |
| GET    | `/tasks`                            | [Tasks](tasks.md) of all projects, when they are due, and their last ticket                                                                                                                                                                                                                    |
| POST   | `/projects/:slug/tasks/:name/start` | Starts a task now (`admin`); 409 while its last ticket is open (a failed command gives way), if it needs a pull request, or if there is nothing to learn                                                                                                                                       |
| GET    | `/costs`                            | Cost, tokens and number of finished runs by project, stage and model. `period`: `day`, `month` (default) or `all`                                                                                                                                                                              |
| GET    | `/quality`                          | How the work of each stage was received, and the latest comparisons; see [Quality](quality.md)                                                                                                                                                                                                 |
| POST   | `/projects/:slug/evals`             | Repeats runs (`admin`): `stage`, `runs` (`{id}` or `{last}`), `model`, `promptRef`, `judge`                                                                                                                                                                                                    |
| GET    | `/tickets`                          | Tickets in progress, latest change first, with what there is to decide. `project`, `status` (comma-separated or `all`), `limit`                                                                                                                                                                |
| GET    | `/tickets/:id`                      | A ticket with its pull request, runs and history                                                                                                                                                                                                                                               |
| GET    | `/tickets/:id/changes`              | What the agent changed, riskiest files first. `since`: only what is new since this commit of an earlier run                                                                                                                                                                                    |
| POST   | `/tickets/:id/decision`             | Decides a gate (`reviewer`): `stage`, `attempt`, `decision` (`approved` or `rejected`), `comment`, and with `rejected` also `comments` on files: `path`, `line` (optional), `body`                                                                                                             |
| POST   | `/tickets/:id/answers`              | Answers what the agent [asks](factory-yaml.md#questions) (`reviewer`): `stage`, `attempt`, `answers` (one text per question; empty leaves it to the agent)                                                                                                                                     |
| POST   | `/tickets/:id/retry`                | Runs a blocked stage again (`admin`)                                                                                                                                                                                                                                                           |
| POST   | `/tickets/:id/cancel`               | Stops working on a ticket (`admin`)                                                                                                                                                                                                                                                            |
| GET    | `/runs/:id/log`                     | What the agent did. `after`: go on from the `next` of the last answer                                                                                                                                                                                                                          |
| GET    | `/settings`                         | The settings that count (`admin`): `settings`, where each comes from (`sources`: `file`, `store` or `default`), the `stored` ones, their `version`, and whether `nightmill.yaml` `locked` them; see [Settings stored in nightmill](deployment.md#settings-stored-in-nightmill)                 |
| PUT    | `/settings`                         | Stores settings as a new version (`admin`): `base` (the version they were made from), `settings` (replaces the stored ones as a whole), `comment`. 409 if `base` is not the latest or the file locks them, 400 if they are not valid together with the file. The server restarts to apply them |
| GET    | `/settings/versions`                | Every stored version, newest first, with author, comment and time (`admin`)                                                                                                                                                                                                                    |
| GET    | `/secrets`                          | Secrets stored in nightmill (`admin`): `name`, who set it when, and whether a `file` of that name wins over it; never the value. `available`: false without `secrets_key`                                                                                                                      |
| PUT    | `/secrets/:name`                    | Stores a secret (`admin`): `value`. 400 for an internal or badly formed name, 409 without `secrets_key`. The server restarts to use it                                                                                                                                                         |
| DELETE | `/secrets/:name`                    | Removes a stored secret (`admin`)                                                                                                                                                                                                                                                              |

Errors come as `{"error": "…"}`. A decision names the run it is about: if the ticket has moved on meanwhile, the answer is 409 and nothing happens.

Approving here does not merge the pull request, just like an approval on GitHub.

## Security

- **Closed by default.** Every route needs a login, except `/health`, the login itself and the files of the web interface, which hold no data.
- **Other websites stay out.** The session cookie is `HttpOnly` and `SameSite=Strict`. Requests must be addressed to nightmill (against DNS rebinding), and changes must not come from pages of another origin.
- **Roles** are checked on every request, so a change counts at once.
- **Sessions** end after 30 days, or 7 days without use; those from a [provider](login.md#login-through-openid-connect) after one day. The database holds only hashes of passwords and session tokens.
- **Guessing passwords** is slow: after 10 wrong ones for an address, nightmill refuses further attempts for up to a minute. The passwords it picks are random, with 125 bits; those people choose have at least 15 characters. It checks only a few at once, so that attempts do not tie up the server.
- **Run logs** can contain parts of your code. Whoever has an account can read them.
