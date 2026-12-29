# Purpose
Builds what a person installs: per platform one archive (the pinned Node and the connector's
built files) and one `install.sh` that pins the archives' checksums. Publishes nothing.

# Run / test
- Build the workspace first (`pnpm --filter @cocurrent/contracts --filter @cocurrent/adapters build`).
- `node scripts/connector-release/build.mjs archive --node <node binary> --target linux-arm64 --out <dir>`
- `node scripts/connector-release/build.mjs installer --out <dir> [--url <release address>]`
- `node --test scripts/connector-release/release.test.mjs` (installer against a local file server,
  stand-in Node; no network).
- `sh scripts/connector-release/clean-machine.sh` (Docker: `debian:bookworm-slim` with only git
  and curl; installs, joins a TLS server, approves, asks for context).

# Debug
The installer prints the step that failed. `sh -x install.sh` shows each command.

# Landmines
- The archive keeps the repository's layout: the companion and the specs are read by relative path.
- `install.sh` does nothing until its last line, so a download cut short installs nothing.
- The first public release, its address and its name are the owner's decision. The workflow
  uploads run artifacts only.

# Last updated
2026-12-29
