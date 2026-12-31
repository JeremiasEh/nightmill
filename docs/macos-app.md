# The Mac app

The nightmill app lives in the menu bar of your Mac. It tells you when something waits for you, and lets you deal with it right there:

- **Waiting for you:** changes at a gate that you may decide, and questions of agents that you may answer. Approve, send back with what should change, or answer, from the panel. The menu bar shows how many there are.
- **Notifications:** a desktop notification when something new waits for you, and when an emergency stop begins.
- **Take over:** one click takes a ticket over, switches your local checkout to its branch and opens it in your editor. **Give back** once you pushed, with what you did.
- **At a glance:** what runs, emergency stops (administrators stop and resume from the panel), and this month's costs.
- **The web interface** for everything else, in a window of the app or in your browser. In the app's window, the menu under your name shows the app's version below the server's.

The app connects to any nightmill, local or on a server, and to several: switch between them at the top of the panel. It needs nothing on the server beyond nightmill itself. It does what the [command line](cli.md) does with a personal token, and nothing more: it cannot change settings, people or secrets.

It is for macOS 12 or later, on Apple silicon and Intel.

## Install

Download `nightmill-macos.dmg` from [nightmill.io](https://nightmill.io/#mac-app), from the [latest release](https://github.com/JeremiasEh/nightmill/releases/latest), or in the web interface from the menu under your name (**Download the Mac app**), open it, and drag **nightmill** to **Applications**.

The app is not signed by Apple: nightmill has no paid Apple Developer account. It is signed only by its build ("ad hoc"), so macOS cannot say who made it, and asks once before it opens it. Before you allow it, check that your download is the one GitHub built.

### Check the download

Each release has the checksum of the app, and a [build attestation](https://docs.github.com/actions/security-for-github-actions/using-artifact-attestations) that says which workflow of which commit built it. In Terminal, in the folder of the download:

```sh
curl -fsSLO https://github.com/JeremiasEh/nightmill/releases/latest/download/nightmill-macos.dmg.sha256
shasum -a 256 -c nightmill-macos.dmg.sha256
```

It says `nightmill-macos.dmg: OK`. With the [GitHub command line](https://cli.github.com), the attestation also shows that the release workflow of `JeremiasEh/nightmill` built it:

```sh
gh attestation verify nightmill-macos.dmg --repo JeremiasEh/nightmill
```

### Open it the first time

**macOS 15 (Sequoia) and later:**

1. Open **nightmill** in Applications. macOS says that it was not opened, because Apple could not check it. Choose **Done**, not **Move to Trash**.
2. Open **System Settings → Privacy & Security**, and scroll down to **Security**. It says that nightmill was blocked. Choose **Open Anyway**, and confirm with your password or Touch ID.
3. Choose **Open Anyway** once more in the dialog that follows.

**macOS 12 to 14:** in Applications, Control-click **nightmill** (or click it with two fingers), choose **Open**, and **Open** again in the dialog.

macOS remembers this: from then on the app opens as any other, also at login. A new version that you download yourself is new to macOS: allow it once again in the same way. Updates the app installs itself, below, do not come from a browser download.

**From Terminal**, after checking the download as above, instead of the steps:

```sh
xattr -dr com.apple.quarantine /Applications/nightmill.app
```

This removes the mark that macOS puts on downloaded files, which is what makes it ask. Do this only with a copy whose checksum you checked.

### Allow it to use the Keychain and to notify you

- **Notifications:** the first notification asks whether nightmill may send them. If you said no: **System Settings → Notifications → nightmill**.
- **Keychain:** the app keeps its token there. After an update macOS may ask whether the new version may use it, because the app is signed ad hoc and each version has a signature of its own: choose **Always Allow** and enter your login password.

### Updates

When a newer version is out, the panel says so. Where the release is signed for the app's updater, choose **Install and restart**: the app downloads it, checks its signature against the key built into it, puts it in place of itself, and starts again. It never updates without being asked. Otherwise, or if installing fails, **Download it** opens the release, to install it as the first time.

The updater's signature is nightmill's own, not Apple's. It shows that the update was signed with the project's key, so nobody else can hand the app an update, but macOS does not know that key.

- macOS protects apps in Applications from being changed by other apps. If it says that nightmill was prevented from modifying apps, allow it under **System Settings → Privacy & Security → App Management**, or download the update instead.
- After an update, macOS may ask once whether the new version may use the Keychain; see above.

**Tell me when a newer app is out** in the settings turns this off: the app then never asks.

### Build it yourself

An app you build yourself opens without any of these steps. You need the Xcode Command Line Tools (`xcode-select --install`), [Rust](https://rustup.rs) and [pnpm](https://pnpm.io):

```sh
git clone https://github.com/JeremiasEh/nightmill
cd nightmill
pnpm install
cd packages/desktop
pnpm build
```

The app is in `src-tauri/target/release/bundle/macos/nightmill.app`; drag it to Applications.

### For companies

The app may be signed with your own Apple Developer ID and notarized, and handed out with your device management (MDM): then nobody sees a warning. Since it is only signed ad hoc, signing it again replaces that signature:

```sh
codesign --force --deep --options runtime --timestamp \
  --sign "Developer ID Application: Example Inc (TEAMID)" nightmill.app
ditto -c -k --keepParent nightmill.app nightmill.zip
xcrun notarytool submit nightmill.zip --keychain-profile <profile> --wait
xcrun stapler staple nightmill.app
```

## Sign in

The first time, the panel asks for the address of your nightmill, such as `nightmill.example.com` or `http://localhost:7080` for one on this Mac. Plain `http` is allowed only for this computer. Choose **Sign in**: the app's nightmill window opens the page with a code, the same as the panel shows. Sign in there, with your password or your company's sign-in, and confirm the code. That is the only login: the window stays signed in, so **Open nightmill** shows the web interface right away, and **Go on to nightmill** on the confirmed page does too. With **Open the web interface in the browser** set, the page opens in your browser instead, and that is where you stay signed in.

The app then holds a personal token that acts as you, with your roles. It is in the macOS Keychain, not in a file, and only the app's native side uses it: the panel's page never sees it. It is listed under **Your account** in the web interface, named after your Mac, where you can revoke it. **Sign out** in the app's settings revokes it too.

**Add a nightmill…** in the settings signs in to another one. The app shows one at a time; notifications come from the one shown.

## The panel

Click the nightmill icon (an M) in the menu bar. The number next to it is what waits for you; `stopped` means an emergency stop.

- **Waiting for you:** each ticket with its project, risk, stage and how long it has waited.
  - **Approve** asks once more before it approves.
  - **Request changes…** sends the change back with what you write, as on the review page.
  - **Answer…** shows the agent's questions with its suggestions; pick one or write your own. An empty answer leaves it to the agent.
  - **Review** opens the review page, with the files, risk, preview and recordings.
  - **Take over:** see below.
- **Taken over:** tickets that a developer works on by hand, with **Open checkout** and **Give back…**.
- **Running:** what nightmill works on now.
- At the bottom: this month's costs, against the budget for all projects if there is one; **Open nightmill**; and for administrators **Emergency stop…**, which stops every run of every project, with a reason. A stop shows at the top of the panel, with **Resume** for administrators.

The app asks nightmill every 30 seconds, and right after anything you do. The panel shows what you may decide only: tickets at a gate of a kind your roles decide, or with questions you may answer, as in the web interface's Inbox.

Right-click the icon for **Open nightmill**, **Needs you** (the decisions on Home), **Refresh**, **Settings…** and **Quit**.

## Taking over

**Take over** does what [`nightmill take`](cli.md) prints, in your own checkout:

1. The first time for a project, you choose the folder where it is checked out. The app checks that it is a checkout of the project's repository, and remembers it (change it in the settings).
2. If the checkout has changes that are not committed, it stops, before taking anything over.
3. It takes the ticket over: nightmill waits until you give it back.
4. It fetches the ticket's branch and switches to it, then opens the folder in your editor: Visual Studio Code, Cursor, Zed, Xcode, IntelliJ IDEA, Terminal, Finder, or any other app by its name.

Commit and push to that branch as usual. **Give back…** asks what you did and what is left; it refuses while commits on the branch are not pushed yet. The stage then goes on from your commits and through its gate.

The app uses the git of macOS (`/usr/bin/git`, from the Xcode Command Line Tools) with your usual credentials: the Keychain for HTTPS, your SSH agent for SSH.

## Settings

The gear in the panel:

| Setting                               | What it does                                                                                                     |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| nightmill                             | The instances you are signed in to: **Use**, **Sign out**, **Add a nightmill…**                                  |
| Notify me                             | Desktop notifications when something new waits for you, and of emergency stops; on by default                    |
| Open at login                         | Starts the app when you sign in                                                                                  |
| Open the web interface in the browser | Instead of a window of the app; the app's window keeps the instance's pages, links elsewhere open in the browser |
| Tell me when a newer app is out       | Asks the latest release once a day; the panel then offers to install it, or links to it ([Updates](#updates))    |
| Open checkouts in                     | The editor for taking over                                                                                       |
| Checkouts                             | The folder of each project, for taking over                                                                      |

The settings are in `~/Library/Application Support/io.nightmill.app/app.json`; the tokens are in the Keychain, under `io.nightmill.app`.

## Security

- The token is in the Keychain, and only the app's native side sends it, only to the address you signed in to, never after a redirect. It reaches what [API tokens](api.md#api-tokens) reach, as you.
- The panel is the app's own page. The web interface, in its own window, is the instance's page and can call nothing of the app; links to other sites open in your browser.
- Plain `http` only to this computer; otherwise HTTPS, with the certificate authorities your Mac trusts, such as your company's.
- The app sends nothing anywhere else, except the daily question for a newer version to GitHub (the latest release, and `api.github.com`), which you can turn off.
- An update is installed only when you choose it, and only if its signature matches the updater's public key built into the app.
- Taking over runs git in the folder you chose, on the branch nightmill names; branch names are checked before git sees them.

## Not yet

- Notifications have no buttons: decide in the panel.
- Touch ID before approving or stopping.
- Installing and running nightmill itself on this Mac from the app; see [macOS](macos.md) for that.
- Windows and Linux. The app is built with [Tauri](https://tauri.app), which runs there too.
