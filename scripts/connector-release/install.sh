#!/bin/sh
# Installs Cocurrent for the person running it, under ~/.cocurrent. Never needs sudo.
# Works piped from curl or saved and run. Nothing happens before the last line, so a download
# that was cut short installs nothing.
set -eu

VERSION='@VERSION@'
SUMS='@SUMS@'

fail() {
  printf 'cocurrent install: %s\n' "$1" >&2
  exit 1
}

main() {
  # The one place the release address comes from.
  base="${COCURRENT_RELEASE_URL:-@URL@}"
  [ -n "$base" ] || fail "set COCURRENT_RELEASE_URL to the address of the release files"
  case "$base" in
    https://* | file://* | http://127.0.0.1:*) ;;
    *) fail "the release address must be https:// (or a file or this computer)" ;;
  esac
  case "$(uname -s)" in
    Darwin) os=darwin ;;
    Linux) os=linux ;;
    *) fail "only macOS and Linux are supported so far" ;;
  esac
  case "$(uname -m)" in
    arm64 | aarch64) arch=arm64 ;;
    x86_64 | amd64) arch=x64 ;;
    *) fail "no build for this processor: $(uname -m)" ;;
  esac
  for need in git curl tar; do
    command -v "$need" >/dev/null 2>&1 || fail "$need is needed and was not found"
  done

  file="cocurrent-$os-$arch.tar.gz"
  want="$(printf '%s\n' "$SUMS" | awk -v f="$file" '$2 == f { print $1 }')"
  [ -n "$want" ] || fail "this release has no build for $os-$arch"

  root="$HOME/.cocurrent"
  work="$(mktemp -d)"
  trap 'rm -rf "$work"' EXIT
  printf 'Downloading Cocurrent %s (%s-%s)...\n' "$VERSION" "$os" "$arch"
  curl -fsSL "$base/$file" -o "$work/$file" || fail "could not download $base/$file"
  if command -v sha256sum >/dev/null 2>&1; then
    got="$(sha256sum "$work/$file" | awk '{ print $1 }')"
  else
    got="$(shasum -a 256 "$work/$file" | awk '{ print $1 }')"
  fi
  [ "$got" = "$want" ] || fail "the download does not match its checksum, so none of it was used"

  # Unpacked and tried beside the old version; the switch is one rename of a link.
  mkdir -p "$root/versions" "$root/bin"
  new="$root/versions/$VERSION"
  rm -rf "$new.new"
  mkdir "$new.new"
  tar -xzf "$work/$file" -C "$new.new"
  "$new.new/node" --version >/dev/null 2>&1 || fail "this system cannot run the bundled Node (Linux needs glibc)"
  rm -rf "$new"
  mv "$new.new" "$new"
  rm -f "$root/current"
  ln -s "versions/$VERSION" "$root/current"

  cat >"$root/bin/cocurrent" <<'LAUNCHER'
#!/bin/sh
# Written by the Cocurrent installer. Hooks name this file, so an update changes none of them.
COCURRENT_LAUNCHER="$HOME/.cocurrent/bin/cocurrent"
export COCURRENT_LAUNCHER
exec "$HOME/.cocurrent/current/node" --use-system-ca --disable-warning=ExperimentalWarning \
  "$HOME/.cocurrent/current/app/packages/adapters/dist/pilot-cli.js" "$@"
LAUNCHER
  chmod 755 "$root/bin/cocurrent"
  # `cocurrent-pilot` is the name the product's messages use.
  ln -sf cocurrent "$root/bin/cocurrent-pilot"

  run="$root/bin/cocurrent"
  linked=no
  case ":$PATH:" in
    *":$HOME/.local/bin:"*)
      mkdir -p "$HOME/.local/bin"
      for name in cocurrent cocurrent-pilot; do
        [ -e "$HOME/.local/bin/$name" ] && [ ! -L "$HOME/.local/bin/$name" ] ||
          ln -sf "$root/bin/cocurrent" "$HOME/.local/bin/$name"
      done
      run=cocurrent
      linked=yes
      ;;
  esac
  printf 'Installed in %s\n' "$root"
  if [ "$linked" = no ]; then
    # Shell profiles are the person's own: the line is shown, not written.
    printf 'To type "cocurrent" in any terminal, add this to your shell profile:\n  export PATH="$HOME/.cocurrent/bin:$PATH"\n'
  fi
  printf '\n'

  top="$(git rev-parse --show-toplevel 2>/dev/null || true)"
  if [ -n "$top" ] && [ -f "$top/.cocurrent.json" ] && (: </dev/tty) 2>/dev/null; then
    "$root/bin/cocurrent" join </dev/null
  else
    printf 'Next, in your project folder, run:  %s join\n' "$run"
  fi
}

main "$@"
