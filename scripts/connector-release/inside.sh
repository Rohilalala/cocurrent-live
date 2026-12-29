#!/bin/sh
# Runs as root in a fresh debian:bookworm-slim: adds git and curl, trusts the test CA, and does
# the rest as an ordinary user. `inside.sh user` is that user's part.
set -eu

if [ "${1:-}" != user ]; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq >/dev/null
  apt-get install -qq -y --no-install-recommends git curl ca-certificates >/dev/null
  update-ca-certificates >/dev/null 2>&1
  command -v node && { echo "this machine already has Node"; exit 1; }
  useradd -m dev
  exec su dev -c "SERVER='$SERVER' PROJECT='$PROJECT' sh /release/inside.sh user"
fi

step() { printf '\n== %s\n' "$1"; }
cd "$HOME"
mkdir .claude
printf '{\n  "model": "opus"\n}\n' >.claude/settings.json
cp .claude/settings.json settings.before
git init -q repo
cd repo
printf '{"version":1,"server":"%s","project":"%s"}\n' "$SERVER" "$PROJECT" >.cocurrent.json
git add -A
git -c user.email=dev@test -c user.name=dev commit -qm one

step "one command: install, which asks to join"
# `script` gives the installer a terminal; the server's name is typed into it.
{
  sleep 2
  echo cocurrent.test
  while [ ! -f /tmp/joined ]; do sleep 1; done
} | script -qec "sh /release/install.sh; echo \$? >/tmp/joined" /dev/null
[ "$(cat /tmp/joined)" = 0 ]

node="$HOME/.cocurrent/current/node"
step "a session starts: the hook written into the user's settings"
command="$("$node" -e 'const s=require(process.env.HOME+"/.claude/settings.json");process.stdout.write(s.hooks.SessionStart[0].hooks[0].command)')"
out="$(printf '{"session_id":"clean","cwd":"%s"}' "$PWD" | sh -c "$command")"
printf '%s\n' "$out" | head -c 600
printf '%s' "$out" | grep -q "Cocurrent approved project context"

step "the tools are offered"
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | "$HOME/.cocurrent/bin/cocurrent" mcp |
  grep -q cocurrent_project_join

step "status"
"$HOME/.cocurrent/bin/cocurrent" status

step "uninstall gives the settings back"
"$HOME/.cocurrent/bin/cocurrent" uninstall
cmp "$HOME/.claude/settings.json" "$HOME/settings.before"
[ ! -e "$HOME/.claude.json" ]
[ ! -e "$HOME/.cocurrent" ]
printf '\nCLEAN MACHINE: PASS\n'
