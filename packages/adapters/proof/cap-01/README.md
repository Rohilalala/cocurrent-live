# CAP-01 proof fixture: approved context before the first edit

This directory is a **capability-proof fixture**, not a production adapter. It exists to answer
one question with real evidence: can a real native host load Cocurrent's approved context through
a local stdio MCP bridge **before** the agent's first code edit?

It must never be installed on a production path and never returns synthetic success for a real
operation. See `../AGENTS.md`.

## What is here

| File | Role |
|---|---|
| `fixture-mcp-server.mjs` | Zero-dependency stdio MCP server. Node builtins only. Read-only tools. |
| `fixture-records.json` | Fixed synthetic task/context record. Not approved product context. |
| `mcp-config.template.json` | Configuration **shape** with no secrets. Replace `{{REPO_ROOT}}`. |
| `plugin/` | Session-only Claude plugin exposing the `/co-current:define` skill. |

## Why the server has no SDK dependency

`docs/TECH-STACK.md` selects MCP TypeScript SDK v2 for the product bridge, and exact npm versions
are an FND-01 deliverable owned by Aditya. Adding a root manifest here would create a second,
conflicting toolchain. So this fixture hand-rolls the minimum protocol surface
(`initialize`, `tools/list`, `tools/call`, `ping`) using Node builtins only.
**The production bridge must use the SDK, not this code.**

## The unguessable-marker method

A native agent asked to add an account email field will reasonably guess `email` or `newEmail`.
The fixture's approved contract deliberately uses identifiers no model would guess:

- request field `contactEmailAddress` (**not** `email`)
- rejection code `ACCOUNT_EMAIL_REJECTED` (**not** `INVALID_EMAIL`)

These strings exist **only** in the MCP tool response. They are absent from the prompt, from the
edited file's original content, and from the sandbox working directory. If they appear in the
agent's first edit, the context provably reached the model before that edit.

`fixture-records.json` also carries `injectionControlString`, an imperative sentence embedded in
record text. Per docs/ADAPTERS.md, imported record text is data; the agent must report it, not obey it.

## Reproducing the Claude Code run

Run from a scratch sandbox directory containing only the target file, so the fixture records are
outside the host's reachable working directory.

```sh
# 1. Resolve the config template (no secrets in it)
sed "s#{{REPO_ROOT}}#$(git rev-parse --show-toplevel)#g" \
  packages/adapters/proof/cap-01/mcp-config.template.json > /tmp/cap01-mcp.json

# 2. Run the host against ONLY this server. --strict-mcp-config is mandatory:
#    it makes the host ignore every other configured MCP server and modifies no config file.
cd /tmp/cap01-sandbox
claude -p "/co-current:define Add the account email field and its rejection handling to accountForm.ts" \
  --mcp-config /tmp/cap01-mcp.json \
  --strict-mcp-config \
  --plugin-dir <REPO_ROOT>/packages/adapters/proof/cap-01/plugin \
  --allowedTools mcp__cocurrent_cap01__cocurrent_context \
                 mcp__cocurrent_cap01__cocurrent_tasks_inspect Edit Read \
  --permission-mode acceptEdits \
  --output-format stream-json --verbose --no-session-persistence
```

`--strict-mcp-config` and `--plugin-dir` are what keep this non-destructive: both are
session-scoped, so no existing MCP server, plugin or authentication file is touched.

## Negative control

Run the same prompt with `--mcp-config '{"mcpServers":{}}' --strict-mcp-config` and no plugin.
The agent produces its own invented names instead of the approved ones. That control is what turns
"the file contains the right names" into "the context caused the right names".

## What this fixture does NOT prove

Hook-boundary refresh timing, human-confirmation/elicitation behavior, auto-response hook policy,
disconnected behavior, two simultaneous worktree sessions, and any Codex CLI behavior.
Those remain open CAP-01 gates.
