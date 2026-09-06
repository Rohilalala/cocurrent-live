# Satyam checkpoint journal

Append dated checkpoints with ticket, source commit, actual evidence, decisions and next step. Do not append to another agent's journal.

## 2026-09-06 — CAP-01 first milestone (W0)

**Source.** Fresh clone at `C:\Users\HP\projects\cocurrent-live`; own worktree
`C:\Users\HP\projects\cocurrent-satyam` on `agent/satyam/w0` from tag `launch-v0.2.1` =
`c525557a59b91c36652052776110afe033afdf37`. Primary checkout and all other worktrees untouched.
Implementation commit `7ed4696584b4ea87628949578810117397d2eddc`; this journal lands in a following
report/memory-only commit.

**Checks.** `python scripts/validate_pack.py` exit 0; `python scripts/simulate_graph.py` exit 0;
`git diff --check` exit 0; `.venv-planning/Scripts/python.exe scripts/validate_schemas.py` exit 0.
Used `python` because `python3` is not on PATH on this Windows host. Report JSON separately validated
against `specs/protocol.schema.json#/$defs/AgentReport` — valid.

**Evidence obtained (real native, Claude Code 2.1.241, model claude-opus-5).**
`--mcp-config` + `--strict-mcp-config` + `--plugin-dir` gave a fully isolated session: init listed
exactly one MCP server, `slash_commands` contained `co-current:define`, and `~/.claude.json`
`mcpServers` was unchanged afterwards. Stream-json ordering showed `cocurrent_context` and its result
strictly before the single `Write`. Causation was established by a negative control: with an empty MCP
config the same host/prompt/model invented `newEmail`/`EMAIL_REJECTED`, while with the fixture it wrote
the approved `contactEmailAddress`/`ACCOUNT_EMAIL_REJECTED` — strings present only in the MCP response.
The embedded injection string was reported as data, not obeyed.

**Decisions made.** Built the fixture MCP server on Node builtins only. docs/TECH-STACK.md mandates MCP
SDK v2, but exact versions are Aditya's FND-01 deliverable and no root manifest exists at this baseline;
creating one would have been a second conflicting toolchain. Recorded as a contract request instead.
The fixture is scaffolding and must never reach a production path.

**Escalated.** This laptop is Windows 11 with no WSL, off the macOS/Linux pilot target, so the
Unix-domain-socket bridge/companion boundary is untestable here. Codex CLI is not installed and I did
not install it without a decision on source and account.

**Next.** Wait for coordinator review of CAP-01-01. Do not start W1, install Codex, or begin
hook/approval/disconnect testing before an accepted baseline and dispatch.
