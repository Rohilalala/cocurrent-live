# Compatibility

What was actually checked while writing this onboarding package, and what was
not. Nothing here is inferred from documentation alone unless the cell says so.

Levels:

- **documentation verified** — the behaviour is stated by current official
  documentation for that client, and nothing was run.
- **CLI verified** — a command was run against the installed client on this
  machine and its output observed.
- **connector smoke verified** — `cocurrent-pilot smoke` was run against a real
  server for that combination and printed `RESULT: PASS`.
- **native-client context retrieval verified** — a person drove a real session in
  that client and saw authorized Cocurrent context.
- **not tested** — nobody ran it.

## Onboarding package, as checked on 2026-09-08

Host: macOS, Darwin 25.6.0, arm64. Repository base commit
`cac15abccaea2f9a7922d7b7d76d63f3a04aa1cb`.

| Client / platform | Version | Manifest + install | Connector smoke | Native context retrieval |
|---|---|---|---|---|
| Claude Code, macOS | 2.1.263 | **CLI verified** — `claude plugin validate` (default and `--strict`) passes on both manifests; marketplace added both from a local path and from the pushed remote branch (`Rohilalala/cocurrent-live@codex/agent-onboarding-marketplace`), and the plugin installed into an isolated `CLAUDE_CONFIG_DIR` in both cases; `claude plugin details` reports 2 skills, 0 hooks, 0 MCP servers, 0 agents | not tested | not tested |
| Codex CLI, macOS | codex-cli 0.153.0 | **CLI verified** — `codex mcp add` writes `[mcp_servers.*]` into `~/.codex/config.toml` and reports "Added global MCP server"; a project `.codex/config.toml` appears in `codex mcp list` when `[projects."<path>"] trust_level = "trusted"` is present and is ignored when it is not (both directions observed in an isolated `CODEX_HOME`) | not tested | not tested |
| OpenCode, macOS | 1.18.27 | **CLI verified** — a project-level `opencode.json` `mcp` entry appears in `opencode mcp list` run from that directory, merged with the global ones | not tested | not tested |
| Claude Code / Codex / OpenCode, Linux | — | documentation verified | not tested | not tested |
| Claude Code, Windows-native | — | documentation verified | not tested | not tested |
| Claude Code, WSL | — | documentation verified | not tested | not tested |

The connector was **not** built and no server was contacted while producing this
package: no pairing was performed, no live server was touched, and no paid model
session was started to fill a cell. Every "not tested" above is literal.

## Server hosting

| Path | Status |
|---|---|
| Windows + Docker Desktop, PowerShell | documentation verified here; the repository's `docs/demo-platform/WINDOWS-DOCKER-RUNBOOK.md` records a verified deployment dated 2026-09-07, including the `exec`-bypasses-ENTRYPOINT and secret-file findings |
| macOS/Linux + Docker, same Compose stack | documentation verified — the Compose file, Dockerfile and entrypoint are platform-neutral; the shell equivalents in `HOST-SERVER-PROMPT.md` were not executed |
| macOS/Linux native (no Docker) | documentation verified — `docs/demo-platform/RUNBOOK.md` |

## Connector capability, from the repository's own evidence

`docs/demo-platform/CLIENT-INTEGRATION-EVIDENCE.md` records an integration run on
2026-09-07 against the pilot server at `1f8f823`, on Node 24.20.0: pairing,
credential storage, `install`, `smoke`, `identity`, note publication and byte
fidelity, uploads, sharing, graph import and conflict handling all **PASS**;
hook-level delivery, blocking and role change **PASS as hook executable** —
produced by invoking the hook binary with simulated stdin, not by a running
Claude session. That file also states that **human-Claude verification was not
done**. Blocking was removed on 2026-12-29: no hook stops a prompt now. This package does not change that, and does not claim otherwise.

Two findings in that file are stale against the current base commit and were
re-checked here: the pilot now has a supported entry point
(`apps/server/dist/pilot-serve-cli.js`), and the proposal routes exist
(`apps/server/src/pilot/proposal-routes.ts`, registered from
`project-routes.ts`).

## Capability separation, per client

| # | Capability | Claude Code | Codex CLI | OpenCode |
|---|---|---|---|---|
| 1 | MCP server configured | yes — written by the connector's `install`, workspace-scoped | yes — project `.codex/config.toml` (trusted project) or global `codex mcp add` | yes — project `opencode.json` |
| 2 | Authenticated Cocurrent tools available | yes | yes | yes |
| 3 | Authorized context fetched on request | yes — `/co-current context` or the MCP tool | yes — `cocurrent_pilot_context` | yes — `cocurrent_pilot_context` |
| 4 | Automatic per-prompt context delivery | yes — `SessionStart` / `UserPromptSubmit` / `PreToolUse` hooks | **qualified only from a standalone clone** — project `.codex/hooks.json` (`SessionStart` / `UserPromptSubmit` / `PreToolUse`), after the operator trusts the folder and each hook | **no** |
| 5 | Session activity reporting | yes — same hooks | the same three hooks, under the same qualification (no `SessionEnd` hook is installed) | **no** |

*Superseded 2026-10-06 (CC-007):* this table first said Codex had no hook delivery.
`install --client codex` now writes project hooks. Retained evidence
(`docs/mcp-collaboration/STATE.md`, "M8 A44 diagnosis" and rehearsal 3) for **Codex CLI
0.155.1 only**: started in a linked `git worktree add` worktree, Codex reads project hooks
from the MAIN worktree's `.codex/hooks.json` and ignores the linked worktree's, while it
still loads the linked worktree's `.codex/config.toml`; from a standalone clone, with the
folder and all three hooks trusted, a PreToolUse delivery was observed (coordinator-driven,
trusted half only). Folder trust is not hook trust. Any other Codex version is
unqualified. Claude Code delivery was observed at 2.1.280 (A41). `cocurrent-pilot doctor`
reports these states separately and never reports delivery as proven. Explicit
retrieval remains the supported baseline for OpenCode, and for Codex anywhere the
hook path is not qualified. A standing "fetch
context before starting a task" instruction in a project's `AGENTS.md` is an
instruction to the model, not a gate either client enforces.

## Known gaps

- No client path was proven end to end by this package: connector build, pairing
  and a live session all remain unverified here.
- Windows-native and WSL are separate environments. A binding created in one is
  invisible to a client running in the other.
- The connector accepts only a literal loopback origin, so every remote server
  requires a local forward. There is no supported direct-to-host configuration.
- Codex's project-scoped MCP config requires marking the project trusted, which
  also enables that project's other `.codex/` layers. The global alternative
  would point every project at one workspace's credential.
