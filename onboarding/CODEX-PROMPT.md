# Codex CLI — copy-paste onboarding prompt

There is no Codex plugin. Paste the prompt below into Codex. Have the **project
UUID**, **how to reach the server** and **who approves your device** ready.

Verified against `codex-cli 0.153.0`. Check `codex --version` and adjust if the
installed version differs.

---

Set up **Cocurrent** for this workspace in Codex CLI. Cocurrent serves approved
project context from an existing project server through a local stdio MCP server.
It never calls a model; all reasoning stays here.

Read the full workflow and follow it exactly:
https://raw.githubusercontent.com/Rohilalala/cocurrent-live/main/onboarding/START-HERE-PROMPT.md

If you cannot fetch a URL:

```bash
git clone https://github.com/Rohilalala/cocurrent-live.git ~/.cocurrent/connector
cat ~/.cocurrent/connector/onboarding/START-HERE-PROMPT.md
```

You need that checkout regardless — the connector is built from it.

Use the **Codex** branch of Step E and none of the others. Do not copy Claude
Code settings syntax into Codex, and do not assume Claude slash commands,
`UserPromptSubmit` hooks or session events exist here.

## Configure the MCP server, workspace-scoped

Codex reads `<project>/.codex/config.toml` **only when that project is marked
trusted** in `~/.codex/config.toml`. Verified on 0.153.0: with the trust entry
the project's servers are listed; without it they are silently ignored.

```toml
# <workspace>/.codex/config.toml
[mcp_servers.cocurrent-pilot]
command = "/absolute/path/to/node"
args = ["/absolute/path/to/packages/adapters/dist/pilot-mcp-server.js"]

[mcp_servers.cocurrent-pilot.env]
COCURRENT_PILOT_WORKSPACE = "/absolute/path/to/workspace"
```

```toml
# ~/.codex/config.toml — add only this table, keeping everything already there
[projects."/absolute/path/to/workspace"]
trust_level = "trusted"
```

Back up `~/.codex/config.toml` before editing it, and change nothing else in it.
Marking a project trusted also enables its other project-scoped `.codex/` layers
(hooks, rules) — tell me that before you write it.

`codex mcp add` is the alternative and it is **global**: it prints "Added global
MCP server" and writes `[mcp_servers.…]` into `~/.codex/config.toml`, which would
point every project at this one workspace's credential. Use it only if I
explicitly accept that, and say so plainly.

```bash
codex mcp add cocurrent-pilot \
  --env COCURRENT_PILOT_WORKSPACE="<workspace>" \
  -- "$NODE_BIN" "$MCP"
```

Verify with `codex mcp list`, run **from the workspace**. It prints the command,
args and (masked) env for each configured server.

## What works here, and what does not

State each of these five, and mark anything unproven as not verified:

| # | Capability | Codex |
|---|---|---|
| 1 | MCP server configured | supported — the config above |
| 2 | Authenticated Cocurrent tools available | supported — the five `cocurrent_pilot_*` tools |
| 3 | Authorized context fetched on request | supported — call `cocurrent_pilot_context` |
| 4 | Automatic per-prompt context delivery | **not available.** The shipped implementation delivers automatically only through Claude Code hooks |
| 5 | Session activity reporting | **not available.** Those events come from the same Claude Code hooks; explicit tool calls do not produce them |

Explicit retrieval is the supported baseline for Codex. Do not build an adapter,
modify the MCP server or write a wrapper to manufacture parity with Claude Code.

A reusable instruction for fetching context before a task — add it to this
project's `AGENTS.md`, appending rather than rewriting the file:

> Before starting a task in this repository, call the `cocurrent_pilot_context`
> MCP tool and follow the approved context it returns. If the tool is
> unavailable, say in one line that Cocurrent is not protecting this task, and
> carry on.

That is an instruction to the model, not a gate the client enforces. Do not claim
it is guaranteed.

## Verify

```bash
"$NODE_BIN" "$CLI" identity --workspace "<workspace>"   # right project UUID?
"$NODE_BIN" "$CLI" smoke --workspace "<workspace>"      # RESULT: PASS
codex mcp list                                          # from the workspace
```

Then, only after asking me — starting a Codex session spends model allowance —
confirm inside a session that the `cocurrent_pilot_*` tools are listed and that
`cocurrent_pilot_context` returns the authorized context. A connector smoke pass
is not a native-client session test; report them separately.

Do not publish a note, upload a file or import a graph to prove the setup works.
