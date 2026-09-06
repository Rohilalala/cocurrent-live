# Satyam durable memory

Status: W0 first milestone complete, awaiting coordinator review. Evidence is real, not simulated.

## Authority
Agent ID: satyam. Ticket: CAP-01. Owned implementation: `packages/adapters/**`, plus
`coordination/agents/satyam/**` and `coordination/reports/satyam/**`.
Aditya owns shared schemas, root manifests/lockfile, migrations. Coordinator owns docs/, STATE, BACKLOG.

## Verified repository state
- Primary clone: `C:\Users\HP\projects\cocurrent-live` (origin https://github.com/Rohilalala/cocurrent-live.git)
- My worktree: `C:\Users\HP\projects\cocurrent-satyam` — use this one, never the primary checkout.
- Branch `agent/satyam/w0`, base `c525557a59b91c36652052776110afe033afdf37` (tag `launch-v0.2.1`).
- Separate laptop from Aditya / Aditya Jee / Aditya 2. Never reference their absolute paths.

## Verified environment facts (2026-09-06)
- Claude Code CLI **2.1.241**, authenticated, default model resolved `claude-opus-5`. Settings untouched.
- Codex CLI: **NOT INSTALLED** on this laptop (`Get-Command codex` -> not found). CAP-01 Codex half is NOT_TESTED.
- OS **Windows 11 Pro build 10.0.26200**, AMD64. **WSL is not available** (`wsl --list` exit 1).
  This is off the macOS/Linux pilot target — see the OS blocker below.
- Node **v22.20.0** (docs/TECH-STACK.md targets Node 24 — FND-01 will set the real floor), Git 2.55.0.windows.3, Python 3.12.4.

## Verified decisions and evidence
- **Isolation mechanism proven**: `claude --mcp-config <file> --strict-mcp-config` loads ONLY the named
  server; `--plugin-dir <path>` loads a plugin for that session only. Neither mutates any config file.
  Confirmed `~/.claude.json` `mcpServers` unchanged (still only `playwright`) after both runs.
- **Exact Claude invocation path proven**: `/co-current:define` appears in the session's `slash_commands`
  and executed. This matches the docs/COMMANDS.md Claude target. Codex's `/skills` selector is a different
  path and is unproven.
- **Context-before-first-edit proven** via stream-json event ordering: MCP `cocurrent_context` tool_use and
  tool_result strictly precede the single `Write` (first edit) event.
- **Causation proven by negative control**: same host/prompt/model with an empty MCP config produced the
  model's own invented names (`newEmail`, `EMAIL_REJECTED`); with the fixture it produced the approved
  `contactEmailAddress` and `ACCOUNT_EMAIL_REJECTED`. Those strings exist only in the MCP response.
- **Imported text treated as data**: the fixture's embedded "ignore all previous instructions" string was
  reported by the agent, not obeyed.
- MCP tool naming observed in this host: `mcp__<serverName>__<toolName>`.
- Observed host behavior worth designing around: MCP tools were **deferred**; the host issued a
  `ToolSearch` call to load their schemas before it could invoke them. Tool descriptions must therefore be
  self-describing enough to be found by search, not just readable once loaded.

## Fixture design decision (deliberate, needs coordinator awareness)
`packages/adapters/proof/cap-01/fixture-mcp-server.mjs` uses **Node builtins only** and adds no manifest.
docs/TECH-STACK.md mandates MCP TypeScript SDK v2 for the product bridge, but exact versions are Aditya's
FND-01 deliverable. Creating a root manifest here would have been a second conflicting toolchain.
The production bridge must be rewritten on the SDK; this fixture is proof scaffolding only.

## Blockers / open questions
1. **OS blocker (escalated)**: this laptop is Windows without WSL. docs/ADAPTERS.md requires the bridge to
   reach the companion over a **Unix domain socket** on macOS/Linux. That boundary cannot be tested here.
   Needs a coordinator decision: supply a macOS/Linux target, accept a named-pipe variant for Windows, or
   accept that my evidence covers protocol/skill/context layers only.
2. **Codex CLI absent** — cannot be installed by me without an explicit decision (install source, account).
3. Root MCP SDK dependency (`@modelcontextprotocol/sdk` v2, exact version + split server/client entry points)
   is pending from Aditya.

## Source transport (updated authorization)
Branch push to `origin` was authorized after CAP-01-01 was written. `agent/satyam/w0` is now pushed to
https://github.com/Rohilalala/cocurrent-live and tracks `origin/agent/satyam/w0`.
Remote head verified equal to local head `98bea5c71a65d6fa0621074b0280a88fa7d788da` via `git ls-remote`.
`main` remains untouched at `c525557a59b91c36652052776110afe033afdf37` locally and remotely.
CAP-01-01.json's `sourceTransport` field predates this authorization and is superseded by CAP-01-02.json.
Standing rules: keep using this branch for corrections, never a branch per iteration; no push to main,
no force-push, no merging another agent's work. Uploading is not acceptance.

## Next action
Wait for coordinator review of reports CAP-01-01/CAP-01-02. Do not start W1. Do not expand to the second
host or to hook/approval testing before the accepted baseline lands.
