---
name: doctor
description: Diagnose a broken or silent Cocurrent setup — server reachability, workspace binding, credential, Node runtime, MCP loading and workspace mismatch — then repair only the fault that was identified. Use when Cocurrent context does not appear, tools are missing, or a command refuses.
argument-hint: "[workspace path]"
---

# Cocurrent doctor

Diagnose first. Every command in the diagnosis phase is **read-only**. Only after
you have named a specific fault may you change anything, and then only that.

## Never

- Never re-pair a workspace that already holds a valid credential. `logout`
  **deletes** the credential; the device then has to be approved by a human
  again. It is a last resort, not a reset button.
- Never wipe or regenerate `.claude/settings.local.json`, `.mcp.json`,
  `~/.config/cocurrent/pilot/` or a whole config directory.
- Never delete Docker volumes, restart unrelated services or stop containers you
  did not identify as the fault.
- Never print, copy or ask for a device credential, a pairing `pollSecret` or a
  password.
- Never grant a stronger role, and never switch to a different project, to make
  a symptom disappear.

Two rules that account for most misdiagnoses:

- **A claimed pairing is not a pending approval.** If a credential file exists
  and `status` reports it usable, the pairing already completed. Do not approve
  again and do not discard it.
- **A missing tunnel is not a reason to re-pair.** The binding is fine; the
  transport is down. Restart the forward.

## Phase 1 — Read-only diagnosis

```bash
# where the client and runtime actually are
claude --version; which claude
node --version; which node

# the binding for this workspace (no secrets in this file)
cat ~/.config/cocurrent/pilot/bindings.json 2>/dev/null

# what the connector itself says
CLI="$HOME/.cocurrent/connector/packages/adapters/dist/pilot-cli.js"
node "$CLI" status --workspace "<workspace>"

# what Claude Code was told to load, in this workspace only
cat "<workspace>/.mcp.json" 2>/dev/null
cat "<workspace>/.claude/settings.local.json" 2>/dev/null
ls -l "<workspace>/.claude/skills/co-current/SKILL.md" 2>/dev/null

# transport
curl -sS -o /dev/null -w '%{http_code}\n' <origin>/healthz
curl -sS <origin>/pilot/v1/auth/me
lsof -nP -iTCP:<port> -sTCP:LISTEN
```

Read `bindings.json` for the entry whose `workspaceRoot` is this directory or an
ancestor of it; the longest match wins.

## Phase 2 — Name the fault

| Symptom | Check | Fault |
|---|---|---|
| No Cocurrent block, no `/co-current`, no tools | is `pwd` inside the bound `workspaceRoot`? | Claude Code was launched **outside the configured workspace**. Nothing is broken. |
| `this workspace is not bound…` | no matching entry in `bindings.json` | Not paired yet — that is `setup`, not a repair |
| `no device credential is stored` | credential file missing | Pairing never completed, or `logout` ran |
| `refusing a group- or world-readable credential file` | `ls -l` the credential file | Permissions widened; `chmod 600` that one file |
| `the server origin must be a literal loopback address` | the origin in the binding | A hostname or LAN address was used; the connector only accepts `127.0.0.1`/`::1` |
| `UNREACHABLE` / `TIMEOUT`, `curl` fails | is the forward up? is the server up? | Transport down: restart the SSH forward, or the server is not running |
| `/pilot/v1/...` answers `404` | `/healthz` is `200` | The server is up but the pilot surface is not enabled — the operator's fix, not a local one |
| `401` after a role change | — | The membership changed or the device was revoked. Takes effect on the **next** request. A project admin restores it; do not re-pair around it |
| Hooks silently do nothing | does the `command` in `settings.local.json` point at a `node` that still exists, and is it 24.x? | The recorded interpreter moved or was upgraded past the supported range |
| `ERR_PNPM_UNSUPPORTED_ENGINE` when rebuilding | `node --version` | The shell's default Node drifted off 24.20.0 |
| `/mcp` lists no `cocurrent-pilot` | `.mcp.json` present? session started before it was written? | Restart the session in that workspace after `install` |
| Context is stale mid-answer | — | Not a fault. The hook refreshes **before a new prompt**; it cannot interrupt a running response |

An `ssh -N -L` started in the foreground of a terminal dies when that terminal
closes. That is the most common "it worked yesterday".

## Phase 3 — Repair, narrowly

Fix the one fault. Nothing else.

- **Wrong directory** → `cd` to the bound `workspaceRoot` and start `claude`
  there. Change no files.
- **Tunnel down** → check the port is free, then re-establish exactly the
  forward that was there:
  `ssh -N -L 127.0.0.1:<port>:127.0.0.1:<port> <user>@<host>`. Keep the
  `127.0.0.1:` prefix, keep host-key checking on, and do not stack a second
  tunnel on a port that already carries a working one.
- **Credential permissions** → `chmod 600` that file only.
- **Stale interpreter in the hooks** → pin the supported Node, then re-run
  `"$NODE_BIN" "$CLI" install --workspace "<workspace>"`. It replaces the
  Cocurrent entries by identity, preserves everything else and writes a
  timestamped backup. It does **not** re-pair.
- **MCP not loaded** → confirm `.mcp.json` names the server, then start a new
  session in that workspace. Do not add a second registration; the connector
  owns that entry.
- **Server side** (pilot disabled, membership changed, device revoked) → report
  it to the project operator with the exact response you saw. Do not work around
  it locally.

Re-pairing is correct only when the credential is genuinely gone or has been
revoked server-side, and the user has said so. Say what you are about to delete
before you delete it.

## Phase 4 — Confirm

```bash
node "$CLI" identity --workspace "<workspace>"   # right project UUID?
node "$CLI" smoke --workspace "<workspace>"      # RESULT: PASS
```

Report the fault you found, the single change you made, and these two outputs.
If the checks still fail, say so and stop — do not escalate to a wider reset.
