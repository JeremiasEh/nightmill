# Command line

`nightmill` on your own computer follows the factory from the terminal. It lists tickets, shows
where one stands, prints and follows a run's log, shows the files a pull request changes, and
approves work or sends it back. It signs in as you, through the browser, and may do only what you
may do.

It is not the `nightmill` command of the server's image, which manages the instance itself
(`check`, `config`, `user`, `secret`, `backup`). That one runs on the server, as
`docker compose exec server nightmill <command>`.

## Installing it

It is one file that needs nothing else, on Linux (x64 and arm64, with glibc), macOS (Apple silicon
and Intel) and Windows (x64). Each release has it as an archive per system, a `.deb` and an `.rpm`
for both architectures, a Homebrew formula and an installer. Elsewhere, such as on FreeBSD, on Alpine
(musl) or on Linux for RISC-V, it runs on [Node.js](https://nodejs.org) 18.19 or newer, from the
archive `nightmill-cli-<version>.tar.gz`.

- **Homebrew**, on macOS and Linux:

  ```sh
  brew install jeremiaseh/nightmill/nightmill
  ```
- **Debian and Ubuntu**, from the apt repository on the website:

  ```sh
  sudo install -d /etc/apt/keyrings
  curl -fsSL https://nightmill.io/apt/nightmill.asc | sudo tee /etc/apt/keyrings/nightmill.asc >/dev/null
  echo "deb [signed-by=/etc/apt/keyrings/nightmill.asc] https://nightmill.io/apt stable main" |
    sudo tee /etc/apt/sources.list.d/nightmill.list
  sudo apt-get update && sudo apt-get install nightmill-cli
  ```

  Or only the package of a release, without updates:
  `sudo apt install ./nightmill-cli_<version>_amd64.deb` (`_arm64.deb` on arm).
- **Fedora, RHEL and openSUSE:** `sudo dnf install ./nightmill-cli-<version>-1.x86_64.rpm`
  (`.aarch64.rpm` on arm; or `zypper install`), downloaded from the release.
- **Windows:** download `nightmill-<version>-windows-x64.zip` from the release, unpack it, and put
  the folder with `nightmill.exe` on your `PATH`. In PowerShell:

  ```powershell
  $v = "<version>"
  Invoke-WebRequest "https://github.com/JeremiasEh/nightmill/releases/download/v$v/nightmill-$v-windows-x64.zip" -OutFile nightmill.zip
  Expand-Archive nightmill.zip "$env:LOCALAPPDATA\Programs" -Force
  # then add $env:LOCALAPPDATA\Programs\nightmill-$v-windows-x64 to your PATH
  ```

  It is not signed with a certificate, so SmartScreen may ask before the first start.
- **Anywhere else**, for you alone and without root, into `~/.local`:

  ```sh
  curl -fsSL https://github.com/JeremiasEh/nightmill/releases/latest/download/install-cli.sh | sh
  ```

  It takes the binary for your system, or the archive for Node.js where there is none
  (`NIGHTMILL_CLI_NODE=1` takes that one anyway). It checks the download's checksum, which is
  written into the installer for each release.

The binaries are Node.js 26 LTS with the command line inside ([single executable
applications](https://nodejs.org/api/single-executable-applications.html)), about 50 MB to download.
The macOS ones are signed ad hoc, as the Mac app is: downloaded with a browser rather than
Homebrew or the installer, macOS may refuse to open one until you run
`xattr -d com.apple.quarantine nightmill`.

`nightmill --version` says which version you have. A newer server keeps working with an older
command line. If a command needs something the server lacks, the server's error says so.

## Signing in

```sh
nightmill login nightmill.example.com
```

It prints a code and opens nightmill's page in the browser. There, signed in as yourself, you
compare the code and allow the sign-in. nightmill then gives this computer a **personal token**
(see [API: Personal tokens](api.md#personal-tokens)). The token acts as you, with your roles as
they are, and is valid for 90 days. Without a browser on this computer, pass `--no-browser` and open
the printed address anywhere else.

Allow a sign-in only if you started it yourself, just now. The page shows the computer's name and
the address the sign-in came from.

The token is kept in `~/.config/nightmill/cli.json`, which only you can read (on Windows it is in
`%APPDATA%\nightmill`, and `NIGHTMILL_CONFIG` names another file). `nightmill logout` ends the
token on the server and removes it here. **Your account** in the web interface lists the computers
signed in as you, and signs any of them out.

nightmill's address has to start with `https://`, unless it is on this computer, such as
`http://localhost:7080` through an SSH tunnel. Otherwise the token would cross the network
readable.

In CI, or anywhere without a person to sign in, set `NIGHTMILL_URL` and `NIGHTMILL_TOKEN` to an
[API token](api.md#api-tokens) of the organization. They take precedence over the sign-in.

## Commands

A ticket is named by its id in the tracker, such as `SHOP-12`. If two projects have one by that
name, use `<project>/SHOP-12`. nightmill's own id works too.

| Command                                                       | What it does                                                                                                                          |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `nightmill tickets [--project p] [--status s \| --all]`       | The open, running and waiting tickets, or those of the statuses given, such as `--status done,cancelled`.                             |
| `nightmill show <ticket>`                                     | Where the ticket stands and why, what its agent asks, its pull request and cost, and its runs.                                        |
| `nightmill logs <ticket\|run> [--stage s] [--attempt n] [-f]` | The log of the ticket's latest run, or of the stage and attempt given. `-f` follows it until the run ends.                            |
| `nightmill changes <ticket>`                                  | The files its pull request changes, the riskiest first, also in the project's other repositories.                                     |
| `nightmill open <ticket>`                                     | Opens the ticket's page in the browser.                                                                                               |
| `nightmill approve <ticket> [-m comment]`                     | Approves the work at the gate the ticket waits at.                                                                                    |
| `nightmill request-changes <ticket> -m "…"`                   | Sends it back to the agent, with what to change.                                                                                      |
| `nightmill answer <ticket> <answer>…`                         | Answers what the agent asks before it works, one answer per question in their order; `""` leaves one to the agent. `show` lists them. |
| `nightmill take <ticket>`                                     | Takes the ticket over, to work on its branch by hand (see below).                                                                     |
| `nightmill give-back <ticket> [-m "…"]`                       | Gives a ticket you took over back to the agent, with what you did and what is left.                                                   |
| `nightmill failure <ticket> -m "…"`                           | Its merged change failed after all ([more](quality.md#change-failures)); `--dismiss`: it was none.                                    |
| `nightmill autonomy [project]`                                | Whether it approves and merges by itself ([more](quality.md#earned-autonomy)); `--restore` (admins).                                  |
| `nightmill readiness <project>`                               | How ready its repository is for agents ([more](deployment.md#readiness-of-a-repository)); exits 1 unless ready; `--tickets` (admins). |
| `nightmill tasks [--project p]`                               | The projects' [tasks](tasks.md): what starts them, when they are due, and their latest ticket.                                        |
| `nightmill start <project>/<task>`                            | Starts a task now, as its schedule would. Needs an administrator of the project.                                                      |
| `nightmill follow-ups [--project p]`                          | What agents proposed and left alone ([more](tasks.md#follow-ups)); `start <id>` or `dismiss <id>` (admins).                           |
| `nightmill retry <ticket>`                                    | Runs a blocked stage again. Needs an administrator.                                                                                   |
| `nightmill cancel <ticket>`                                   | Stops work on the ticket. Needs an administrator.                                                                                     |
| `nightmill delivery [--project p \| --group g] [--weeks n]`   | How they deliver, week by week; see [Delivery](quality.md#delivery).                                                                  |
| `nightmill costs [--from day] [--to day]`                     | What finished runs cost, as CSV, by UTC day, project, stage and model; by default this month.                                         |
| `nightmill whoami`                                            | Who you are signed in as, where, and with which roles.                                                                                |

With `--json`, a command prints what nightmill answers instead of a table, for scripts. `logs`
then prints one entry per line. Colors are used only in a terminal, and never with `NO_COLOR` set.

A command exits with 0 when it worked, 1 when nightmill refused or could not be reached, and 2 when
it was used wrongly.

## Emergency stop

`nightmill stop -m "an agent pushes secrets"` stops all runs, and holds every run to come, until `nightmill resume`. With `--project shop` or `--group regulated`, only theirs. `nightmill stops` says what is stopped, why and by whom. Stopping and resuming need an administrator; see [Emergency stop](deployment.md#emergency-stop).

## Evidence for audits

`nightmill evidence SHOP-12 > SHOP-12.json` keeps the ticket's [evidence package](orchestrator.md#evidence-packages): its change, the policy, risk, acceptance criteria, reviews, decisions and runs, signed by the instance. `nightmill evidence --check SHOP-12.json` says whether it is unchanged since, and exits with 1 if not.

## Taking a ticket over

Sometimes it is quicker to fix something yourself than to explain it. `nightmill take SHOP-12`
takes the ticket over, once its agent's work is over: at the gate, blocked, or when the agent
asks. It works only in a stage in which an agent writes the code, and only for whoever may decide
that stage. nightmill then waits, with the status "Taken over", and prints how to get at the branch:

```sh
git fetch origin nightmill/shop-12
git switch nightmill/shop-12
# change, commit, and push to the same branch
nightmill give-back SHOP-12 -m "Fixed the query; the tests for it are still missing"
```

Giving it back starts the stage again, from the branch as you left it, with your message. The
agent keeps what you changed unless you say otherwise. If it finds nothing more to do, your
commits are the result. Either way the work is published, reviewed and decided at the gate like
any other: what you pushed goes through the same checks as the agent's work. Do not push to the
branch after giving it back: nightmill never force-pushes, so it could not publish its own work.
Giving it back does not count as a round of changes requested. **Give back** on the ticket's page
in the web interface does the same.

## What it may do

The command line reaches only the routes of the API that any token reaches (see
[API: API tokens](api.md#api-tokens)). So even an administrator's command line cannot
change settings, people, secrets or tokens. Decisions are checked as on the web page: who may
approve at a gate, and that the work is the one waiting there. The ticket's history names you.
