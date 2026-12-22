#!/bin/sh
# Installs nightmill on this computer, or updates it, and prints the link that
# sets it up:
#
#   curl -fsSL https://github.com/JeremiasEh/nightmill/releases/latest/download/install.sh | sh
#
# It checks Docker and the sandbox, downloads this release and checks it
# against the checksum below, runs deploy/setup.sh and starts nightmill. The
# same steps by hand are in docs/deployment.md.
#
#   NIGHTMILL_HOME   where nightmill goes (default: ~/nightmill)
#   NIGHTMILL_PORT   the port of the web interface (default: 7080)
#
# With the answers of "Install nightmill" on nightmill's website:
#
#   curl -fsSL .../install.sh | sh -s -- --url https://nightmill.example.com --plan size:team,models:claude
#
#   --url <address>   the address people open it at: http.publicUrl in
#                     config/nightmill.yaml; for localhost, its port
#   --plan <answers>  carried by the setup link, so that nightmill's guided
#                     setup starts with them; nothing else reads them
#
# The release workflow fills in the version and the checksum of its archive.
set -eu

version=@VERSION@
archive_sha256=@ARCHIVE_SHA256@
release_url=${NIGHTMILL_RELEASE_URL:-https://github.com/JeremiasEh/nightmill/releases/download/v$version/nightmill.tar.gz}

say() { printf '%s\n' "$*"; }
step() { printf '\n==> %s\n' "$*"; }
fail() { printf 'nightmill: %s\n' "$*" >&2; exit 1; }

# Asks on the terminal, also when this script comes through a pipe.
confirm() {
  [ -r /dev/tty ] || return 1
  printf '%s [Y/n] ' "$1" > /dev/tty
  read -r answer < /dev/tty || return 1
  case $answer in "" | y | Y | yes) return 0 ;; *) return 1 ;; esac
}

sha256() {
  if command -v sha256sum >/dev/null; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

check_linux() {
  command -v docker >/dev/null || fail "Docker is required: https://docs.docker.com/engine/install/"
  docker info >/dev/null 2>&1 || fail "Docker is not running, or your user may not use it (the group \`docker\`)"
  docker compose version >/dev/null 2>&1 || fail "the Docker Compose plugin is required: https://docs.docker.com/compose/install/linux/"
  if docker info --format '{{range $name, $_ := .Runtimes}}{{println $name}}{{end}}' | grep -x runsc >/dev/null; then
    return
  fi
  say "Every run of nightmill is sandboxed with gVisor, which Docker does not know yet."
  if command -v apt-get >/dev/null && command -v sudo >/dev/null && confirm "Install gVisor from its signed repository now (needs sudo)?"; then
    install_gvisor
  else
    fail "install gVisor, then run this again: https://gvisor.dev/docs/user_guide/install/"
  fi
}

install_gvisor() {
  keyring=/usr/share/keyrings/gvisor-archive-keyring.gpg
  curl -fsSL https://gvisor.dev/archive.key | sudo gpg --batch --yes --dearmor -o "$keyring"
  echo "deb [arch=$(dpkg --print-architecture) signed-by=$keyring] https://storage.googleapis.com/gvisor/releases release main" |
    sudo tee /etc/apt/sources.list.d/gvisor.list >/dev/null
  sudo apt-get update -q >/dev/null
  sudo apt-get install -y -q runsc >/dev/null
  sudo runsc install
  sudo systemctl reload docker # running containers keep running
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    if docker info --format '{{range $name, $_ := .Runtimes}}{{println $name}}{{end}}' | grep -x runsc >/dev/null; then return; fi
    sleep 1
  done
  fail "Docker did not pick up gVisor; see https://gvisor.dev/docs/user_guide/install/"
}

check_macos() {
  missing=""
  for tool in colima docker; do command -v "$tool" >/dev/null || missing="$missing $tool"; done
  docker compose version >/dev/null 2>&1 || missing="$missing docker-compose"
  [ -z "$missing" ] && return
  say "On a Mac, nightmill runs in a small Linux VM (Colima), with its own Docker and gVisor."
  if command -v brew >/dev/null && confirm "Install$missing with Homebrew now?"; then
    brew install $missing
    # Homebrew's Compose is a plugin that Docker must be told about.
    mkdir -p "$HOME/.docker"
    if [ ! -e "$HOME/.docker/config.json" ]; then
      printf '{ "cliPluginsExtraDirs": ["%s/lib/docker/cli-plugins"] }\n' "$(brew --prefix)" > "$HOME/.docker/config.json"
    fi
    docker compose version >/dev/null 2>&1 ||
      fail "Docker does not find Compose; add \"cliPluginsExtraDirs\": [\"$(brew --prefix)/lib/docker/cli-plugins\"] to ~/.docker/config.json"
  else
    fail "install them, then run this again: brew install colima docker docker-compose"
  fi
}

# --url and --plan: checked here, as they go into a file and a link.
url=${NIGHTMILL_URL:-} plan=${NIGHTMILL_PLAN:-}
options() {
  while [ $# -gt 0 ]; do
    case $1 in
      --url) [ $# -ge 2 ] || fail "--url needs an address"; url=$2; shift 2 ;;
      --url=*) url=${1#--url=}; shift ;;
      --plan) [ $# -ge 2 ] || fail "--plan needs the answers"; plan=$2; shift 2 ;;
      --plan=*) plan=${1#--plan=}; shift ;;
      *) fail "unknown option $1: see the top of install.sh" ;;
    esac
  done
  url=${url%/}
  if [ -n "$url" ]; then
    case $url in http://* | https://*) ;; *) fail "--url: an address with http:// or https://" ;; esac
    case $url in *[!A-Za-z0-9.:/_-]*) fail "--url: only the address, such as https://nightmill.example.com" ;; esac
    case ${url#*://} in */*) fail "--url: leave out the path" ;; "") fail "--url: the address has no host" ;; esac
  fi
  case $plan in *[!a-z0-9:,]*) fail "--plan: take the answers as the website gives them" ;; esac
  # This computer only: the port of the address is that of the web interface.
  case $url in
    http://localhost:* | http://127.0.0.1:*)
      port=${url##*:}
      case $port in '' | *[!0-9]*) fail "--url: the port is not a number" ;; esac
      NIGHTMILL_PORT=$port
      export NIGHTMILL_PORT
      ;;
  esac
}

# The address, into config/nightmill.yaml; an `http` section there stays as it is.
set_address() {
  [ -n "$url" ] || return 0
  if grep -q '^http:' config/nightmill.yaml; then
    grep -q "publicUrl: $url\$" config/nightmill.yaml ||
      say "config/nightmill.yaml has its own http section: its address stays, not $url"
    return 0
  fi
  printf '\n# The address people open nightmill at (install.sh --url).\nhttp:\n  publicUrl: %s\n' "$url" >> config/nightmill.yaml
  restart=yes
}

# A Claude subscription, if the plan has one: only with the operator's yes.
allow_subscription() {
  case ,$plan, in *,models:claude,*) ;; *) return 0 ;; esac
  grep -q allowSubscription config/egress.json && return 0
  say "Your plan uses a Claude subscription. Whether it may do automated work is up to its terms: you decide."
  if confirm "Allow nightmill to use a Claude subscription?"; then
    printf '{\n  "allowSubscription": true,\n  "models": {\n    "anthropic": { "credential": "oauth" }\n  }\n}\n' > config/egress.json
    if grep -Eq '^[^#]*credential: api-key' config/nightmill.yaml; then
      sed '/^[[:space:]]*#/!s/credential: api-key/credential: oauth/' config/nightmill.yaml > config/nightmill.yaml.new
      mv config/nightmill.yaml.new config/nightmill.yaml
    elif [ -n "$fresh" ] && ! grep -q '^agents:' config/nightmill.yaml; then
      # nightmill stores it at its first start; then it goes from the file again.
      printf '%s\n' "# install.sh: the first agent, signed in with the subscription" \
        "agents:" "  developer:" "    plugin: claude-code" \
        "    with: { credential: oauth, maxBudgetUsd: 5 }" \
        "    otherModels: { plugin: opencode }" "# install.sh: end" >> config/nightmill.yaml
      first_agent=yes
    else
      say "Choose the subscription as the agents' sign-in under Admin → Agents."
    fi
    say "Allowed: enter the subscription's token (claude setup-token) in nightmill's guided setup."
    restart=yes
  else
    say "Not allowed; see docs/deployment.md#using-a-claude-subscription to allow it later."
  fi
}

main() {
  options "$@"
  case $version in *@*) fail "this is the template of the installer; take install.sh from a release" ;; esac
  home=${NIGHTMILL_HOME:-$HOME/nightmill}
  case $(uname) in
    Linux) check_linux ;;
    Darwin) check_macos ;;
    *) fail "nightmill runs on Linux and macOS" ;;
  esac
  for tool in curl tar; do command -v "$tool" >/dev/null || fail "$tool is required"; done

  fresh=yes
  if [ -e "$home/deploy/.env" ]; then
    fresh=
    step "Updating nightmill in $home to $version"
  else
    step "Installing nightmill $version in $home"
  fi
  mkdir -p "$home"
  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT
  curl -fsSL --proto '=https,file' -o "$work/nightmill.tar.gz" "$release_url" || fail "cannot download $release_url"
  [ "$(sha256 "$work/nightmill.tar.gz")" = "$archive_sha256" ] ||
    fail "the download does not match this release's checksum; nothing was changed"
  # The archive has no configuration and no secrets: those already there stay.
  tar -xzf "$work/nightmill.tar.gz" -C "$work"
  cp -R "$work/nightmill/." "$home/"

  step "Preparing it (the first time takes a few minutes: the agent's image is built here)"
  cd "$home/deploy"
  ./setup.sh > "$work/setup.log" 2>&1 || { cat "$work/setup.log" >&2; fail "setup.sh failed"; }
  restart=
  first_agent=
  set_address
  allow_subscription
  compose="docker compose"
  if [ "$(uname)" = Darwin ]; then compose="docker --context colima-${NIGHTMILL_VM_PROFILE:-nightmill} compose"; fi

  step "Starting it"
  # A running server reads a changed configuration only when it starts.
  if [ -n "$restart" ] && [ -z "$fresh" ]; then $compose stop server > /dev/null 2>&1 || true; fi
  # The server, and everything it needs, healthy.
  $compose up -d --wait --wait-timeout 180 server > "$work/up.log" 2>&1 || {
    cat "$work/up.log" >&2
    $compose logs --tail 30 >&2 || true
    fail "nightmill did not start"
  }
  # Started, nightmill has stored the agent: changed under Admin → Agents from now on.
  if [ -n "$first_agent" ]; then
    sed '/^# install.sh: the first agent/,/^# install.sh: end$/d' config/nightmill.yaml > config/nightmill.yaml.new
    mv config/nightmill.yaml.new config/nightmill.yaml
  fi
  port=$(sed -n 's/^NIGHTMILL_PORT=//p' .env)
  link=$($compose logs --no-log-prefix server 2>/dev/null |
    sed -n 's/.*"setupCode":"\([A-Z0-9-]*\)".*/\1/p' | tail -1)

  base=${url:-http://localhost:$port}
  step "nightmill $version is running"
  if [ -n "$link" ]; then
    say "Open this link to set it up; it works once, for the first administrator:"
    say ""
    say "    $base/#setup=$link${plan:+&plan=$plan}"
  else
    say "Open $base${plan:+/#plan=$plan}"
  fi
  case $base in
    http://localhost:* | http://127.0.0.1:*) ;;
    *)
      say ""
      say "nightmill listens on 127.0.0.1:$port of this machine: put HTTPS for $base in front of it,"
      say "such as with Caddy, nginx or your load balancer (docs/deployment.md)."
      ;;
  esac
  say ""
  say "It lives in $home. To stop it: cd $home/deploy && $compose down"
  if [ -n "$fresh" ] && confirm "Update nightmill by itself every night, when a new release is out (it backs up first)?"; then
    "$home/deploy/update.sh" --nightly || say "Cannot schedule it; to update later, run $home/deploy/update.sh"
  else
    say "To update it later: $home/deploy/update.sh (or run the same command again)."
    say "To update by itself every night: $home/deploy/update.sh --nightly"
  fi
}

main "$@"
