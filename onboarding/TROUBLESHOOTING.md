# Troubleshooting

Diagnose before repairing. Every check here is read-only. In Claude Code,
`/cocurrent-onboarding:doctor` walks the same ground.

Where a message is quoted, it is the connector's own text.

## First, one read-only command

```bash
CLI="$HOME/.cocurrent/connector/packages/adapters/dist/pilot-cli.js"

node "$CLI" doctor --workspace "<workspace>"          # or --client claude|codex
```

`doctor` reports pairing, credential, server, room, room setup, companion presence,
Docker and each client's install shape and trust as `OK`, `MISSING` or `UNKNOWN`,
with one next step per missing item. It writes nothing, starts nothing and creates
nothing; it exits non-zero when something is missing. It cannot tell you whether the
server's rooms, joins or approvals are production policy, and it says so.

Per client it keeps four facts apart (CR-07), because each can hold without the next:

| Row | `OK` means | Never `OK` from |
|---|---|---|
| `<client> install` | this build's hook and MCP entries are in the workspace files | — |
| `<client> client` | `<client> --version` is an exact version with retained native evidence (Codex 0.155.1, Claude Code 2.1.280); any other version reads `UNKNOWN … unqualified` | a newer version |
| `codex hooks discovery` | a standalone clone (its own main worktree) on a qualified Codex. A linked `git worktree add` worktree is `MISSING`: Codex 0.155.1 reads project hooks from the main worktree there | file presence |
| `codex trust` | `~/.codex/config.toml` records this folder as trusted (read, never written) | — |
| `<client> hooks active` | never: per-hook review is invisible to `doctor`, so it is `UNKNOWN — unverified, needs operator confirmation` (`/hooks` in a session), or `MISSING` when an earlier row rules it out | folder trust |
| `session delivery` | never: `doctor` reads no session receipt, so it is always `UNKNOWN` | any of the above |

Exit status: `0` when no row is `MISSING`, `1` otherwise. `UNKNOWN` rows never change the
exit status, so a `0` is not a statement that delivery works. There is no `--json`; the row
names above are stable.

## The same ground, by hand

```bash
CLI="$HOME/.cocurrent/connector/packages/adapters/dist/pilot-cli.js"

cat ~/.config/cocurrent/pilot/bindings.json 2>/dev/null   # no secrets in this file
node "$CLI" status --workspace "<workspace>"
cat "<workspace>/.mcp.json" "<workspace>/.claude/settings.local.json" 2>/dev/null
curl -sS -o /dev/null -w '%{http_code}\n' <origin>/healthz
node --version
```

The binding that governs a directory is the entry whose `workspaceRoot` is that
directory or an ancestor of it; the longest match wins.

## Nothing happens at all

| Symptom | Cause | Fix |
|---|---|---|
| No Cocurrent block, no `/co-current`, no `cocurrent-pilot` in `/mcp` | Claude Code was started **outside** the bound workspace | `cd` to the bound `workspaceRoot` and start it there. Nothing is broken; this is the intended isolation |
| Same, and `pwd` is correct | the session started before `install` wrote `.mcp.json` | start a new session in that workspace |
| Same, on Windows | the client runs Windows-natively but the connector was built and paired inside WSL (or the reverse) | they are separate environments with separate home directories — build, pair and run on one side |
| Hooks appear in `settings.local.json` but do nothing | the `node` recorded in the hook command no longer exists, or was upgraded past the supported range | pin Node 24.20.0 and re-run `install` with that binary; it replaces the entries by identity |

## The connector refuses

| Message | Cause | Fix |
|---|---|---|
| `this workspace is not bound to a Cocurrent project` | no binding covers this directory | pair it — see the setup prompt. This is not a repair |
| `no device credential is stored for this workspace` | pairing never completed, or `logout` ran | pair again; a member must approve |
| `refusing a group- or world-readable credential file; run chmod 600 on it` | permissions widened | `chmod 600` that one file |
| `refusing a credential path that passes through a symbolic link` | a component of `~/.config/cocurrent/pilot` was replaced by a symlink | restore a real directory; do not relax the check |
| `the server origin must be a literal loopback address (127.0.0.1 or ::1)` | a hostname or LAN address was used — `localhost` included | use `127.0.0.1`, and reach a remote server through an SSH local forward |
| `the server origin must not embed credentials` / `must not carry a path or query` | the origin has userinfo, a path or a query | pass a bare `scheme://host:port` |
| `UNREACHABLE` or `TIMEOUT` | the forward is down, or the server is not running | restart the forward; check the server. **Do not re-pair** — the binding is fine |
| `This workspace is already bound to project <id>` on `pair` | a valid binding exists | reuse it. `logout` deletes the credential and forces a fresh human approval — last resort only |
| `This pairing was already claimed by another connector` | the credential was issued once, to someone else's poll | request a fresh pairing |
| `CONFLICT` on a knowledge import | `expectedKnowledgeRevision` is stale | re-read `/knowledge/full` and rebuild the import |

## The server answers, but wrongly

| Symptom | Cause | Fix |
|---|---|---|
| `/healthz` is 200 but `/pilot/v1/...` is 404 | the pilot surface is not enabled on that server (`COCURRENT_PILOT_ENABLED=1` mounts it) | the operator's fix. Do not work around it locally |
| `401` on every device request after a role change | the membership changed or the device was revoked; both take effect on the **next** request | a project admin restores it. Re-pairing does not bypass it |
| Every browser mutation answers `FORBIDDEN` | missing or mismatched `Origin` header | let the browser send it, or set it explicitly on `curl` |
| Dashboard is blank or every fetch fails | the page is not served by the pilot server (opened from disk or another origin), or the build inlined something the CSP blocks | open it from the server's own URL; otherwise report it |
| Login succeeds but `/auth/me` is 401 | the cookie was not stored — `Secure` is set on plain loopback HTTP | leave `COCURRENT_PILOT_SECURE_COOKIES` off without HTTPS |
| Upload answers 415 | the media type is outside `text/plain`, `text/markdown`, `application/json` | only `.txt`, `.md`, `.json` are supported |

## Build and runtime

| Symptom | Cause | Fix |
|---|---|---|
| `ERR_PNPM_UNSUPPORTED_ENGINE` | the shell's default Node drifted off 24.20.0 (`engine-strict=true`) | `export PATH="$HOME/.nvm/versions/node/v24.20.0/bin:$PATH"` for the whole session, and print `node --version` first |
| `pilot-cli.js` not found after building | only one package was built | `corepack pnpm --filter @cocurrent/contracts build` then `--filter @cocurrent/adapters build` |
| A path with spaces breaks a command | unquoted expansion | quote every path; the installer itself writes JSON-escaped paths correctly |

## Server hosting

| Symptom | Cause | Fix |
|---|---|---|
| `COCURRENT_DATABASE_URL is required` from a one-off container command | `docker compose exec` bypasses ENTRYPOINT, which is what derives the URL from the secret file | name it: `exec pilot /usr/local/bin/cocurrent-entrypoint node …` |
| The bootstrap CLI shows no questions | readline in terminal mode redraws the prompt away under `TERM=xterm` | add `-e TERM=dumb` to the exec |
| `this command must be run interactively at a terminal` | the bootstrap refuses a non-TTY, deliberately, so the password cannot leak | run it interactively; never pass a password as an argument or env var |
| `exec /usr/local/bin/cocurrent-entrypoint: no such file or directory` | the entrypoint was checked out with CRLF endings on Windows | do not set `core.autocrlf=true`; re-checkout and rebuild |
| `COCURRENT_PILOT_HOST must be 127.0.0.1 (the default) or 0.0.0.0` | the bind address was overridden with something else | it is a two-value allow list on purpose |
| `Ports are not available: 127.0.0.1:4325` | something else already listens there | find it before changing anything |
| Pilot restart-loops with `the database password file is empty` | the secret file was written with zero bytes, or with a BOM/CRLF on Windows | rewrite it with `[IO.File]::WriteAllText`, no BOM, no trailing newline |
| `password authentication failed for user "cocurrent"` | the secret file no longer matches the initialised volume | change both sides in order — Windows runbook §9 |

## Pairing

- **A claimed pairing is not a pending approval.** If a credential file exists
  and `status` reports it usable, pairing already completed. Do not approve again
  and do not discard the binding.
- Two workspaces on one machine pair separately and show **different device codes
  for the same project**. That is correct.
- Nobody should ever see the `pollSecret` or the device credential — not in a
  terminal, not in the dashboard, not in a transcript. If one appears, treat it as
  compromised: revoke the device and pair again.

## Not faults

- Context does not change mid-answer. The hooks refresh **before a new prompt**;
  a role change or a revocation takes effect on the next prompt, not the current
  one.
- `recentActivity` describes when the server last received an event. It never
  claims a client process is running.
- `SessionEnd` is best effort; an abrupt termination never reaches it, so its
  absence does not mean "still online".
- Injected context proves the connector *prepared* it. It is not evidence the
  model read or followed it.
