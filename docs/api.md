# API

`server` has an HTTP API to follow tickets and runs and to decide gates. The [web interface](web.md) is built on it. It is not stable yet.

## Accounts

There is no sign-up and no default password. Create an account on the command line:

```sh
docker compose exec server nightmill user add you@example.com --name "Your Name"
```

nightmill picks the password and shows it once. Change it in the [web interface](web.md#account), where a password needs at least 15 characters. If it is lost, `user password` sets a new one and logs the account out everywhere; `user remove` takes away all access.

Every account is an admin: it sees all projects and may retry, cancel and decide. One exception: if a gate in `factory.yaml` names `approvers`, only they may decide it. Add the account's e-mail address there, as `user:you@example.com`, or behind a `role:` in `nightmill.yaml`.

## Reaching it

The API listens on `http://localhost:7080`, for the host itself only. For another port, run `NIGHTMILL_PORT=8000 ./setup.sh` and set `http.publicUrl` to match.

- **From another computer**, the simplest way is an SSH tunnel: `ssh -L 7080:localhost:7080 <host>`, then open `http://localhost:7080` there.
- **For several people**, put a reverse proxy with HTTPS in front, on the same host, and set `http.publicUrl` to its address, such as `https://nightmill.example.com`. The proxy or tunnel has to pass on the `Host` header, or send `localhost`. If `http.publicUrl` is missing or wrong, logging in fails with "requests from other websites are not allowed". Without HTTPS, passwords would cross the network in the clear.

## Endpoints

All are under `/api/v1` and speak JSON. The answers' types are in [`types.ts`](../packages/server/src/api/types.ts).

| Method | Path                                | Does                                                                                                                            |
| ------ | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/health`                           | Says that the server runs; needs no login                                                                                       |
| POST   | `/session`                          | Logs in with `email` and `password`; sets a cookie                                                                              |
| GET    | `/session`                          | Who is logged in                                                                                                                |
| DELETE | `/session`                          | Logs out                                                                                                                        |
| POST   | `/password`                         | Changes the password: `current`, `password`. Ends the account's other sessions                                                  |
| GET    | `/projects`                         | Projects with their cost, number of tickets per status, and how much of each budget is used                                     |
| GET    | `/tasks`                            | [Tasks](tasks.md) of all projects, when they are due, and their last ticket                                                     |
| POST   | `/projects/:slug/tasks/:name/start` | Starts a task now; 409 while its last ticket is open                                                                            |
| GET    | `/costs`                            | Cost, tokens and number of finished runs by project, stage and model. `period`: `day`, `month` (default) or `all`               |
| GET    | `/tickets`                          | Tickets in progress, latest change first, with what there is to decide. `project`, `status` (comma-separated or `all`), `limit` |
| GET    | `/tickets/:id`                      | A ticket with its pull request, runs and history                                                                                |
| POST   | `/tickets/:id/decision`             | Decides a gate: `stage`, `attempt`, `decision` (`approved` or `rejected`), `comment`                                            |
| POST   | `/tickets/:id/retry`                | Runs a blocked stage again                                                                                                      |
| POST   | `/tickets/:id/cancel`               | Stops working on a ticket                                                                                                       |
| GET    | `/runs/:id/log`                     | What the agent did. `after`: go on from the `next` of the last answer                                                           |

Errors come as `{"error": "…"}`. A decision names the run it is about: if the ticket has moved on meanwhile, the answer is 409 and nothing happens.

Approving here does not merge the pull request, just like an approval on GitHub.

## Security

- **Closed by default.** Every route needs a login, except `/health`, the login itself and the files of the web interface, which hold no data.
- **Other websites stay out.** The session cookie is `HttpOnly` and `SameSite=Strict`. Requests must be addressed to nightmill (against DNS rebinding), and changes must not come from pages of another origin.
- **Sessions** end after 30 days, or 7 days without use. The database holds only hashes of passwords and session tokens.
- **Guessing passwords** is slow: after 10 wrong ones for an address, nightmill refuses further attempts for up to a minute. The passwords it picks are random, with 125 bits; those people choose have at least 15 characters. It checks only a few at once, so that attempts do not tie up the server.
- **Run logs** can contain parts of your code. Whoever has an account can read them.
