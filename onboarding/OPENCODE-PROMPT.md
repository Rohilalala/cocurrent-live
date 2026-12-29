# OpenCode — copy-paste onboarding prompt

There is no OpenCode plugin. Paste the prompt below into OpenCode. Have the
**project UUID**, **how to reach the server** and **who approves your device**
ready.

Verified against `opencode 1.18.27`. Check `opencode --version` and adjust if the
installed version differs.

---

Set up **Cocurrent** for this workspace in OpenCode. Cocurrent serves approved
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

Use the **OpenCode** branch of Step E and none of the others. Do not copy Claude
Code settings syntax or Codex TOML into OpenCode, and do not assume Claude slash
commands, `UserPromptSubmit` hooks or session events exist here.

## Configure the MCP server, workspace-scoped

OpenCode reads `opencode.json` (or `opencode.jsonc`) from the project directory
and merges it with the global config. No trust step is needed. Verified on
1.18.27: a project-level entry appears in `opencode mcp list` run from that
directory, alongside the global ones.

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "cocurrent-pilot": {
      "type": "local",
      "command": [
        "/absolute/path/to/node",
        "/absolute/path/to/packages/adapters/dist/pilot-mcp-server.js"
      ],
      "environment": {
        "COCURRENT_PILOT_WORKSPACE": "/absolute/path/to/workspace"
      },
      "enabled": true
    }
  }
}
```

If `opencode.json` already exists in the workspace, **merge into it** — add the
`cocurrent-pilot` key under `mcp` and leave every other key alone — and keep a
timestamped backup of the original. Do not write this into the global
`~/.config/opencode/opencode.json`: that would point every project at this one
workspace's credential.

`command` must be an array of absolute paths. `environment` (not `env`) carries
the workspace pin.

Verify with `opencode mcp list`, run **from the workspace**. It shows each server
as enabled, disabled or failed, with the command it would run.

## What works here, and what does not

State each of these five, and mark anything unproven as not verified:

| # | Capability | OpenCode |
|---|---|---|
| 1 | MCP server configured | supported — the config above |
| 2 | Authenticated Cocurrent tools available | supported — the five `cocurrent_pilot_*` tools |
| 3 | Authorized context fetched on request | supported — call `cocurrent_pilot_context` |
| 4 | Automatic per-prompt context delivery | **not available.** The shipped implementation delivers automatically only through Claude Code hooks |
| 5 | Session activity reporting | **not available.** Those events come from the same Claude Code hooks; explicit tool calls do not produce them |

Explicit retrieval is the supported baseline for OpenCode. Do not build an
adapter, modify the MCP server or write a wrapper to manufacture parity with
Claude Code.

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
opencode mcp list                                       # from the workspace
```

Then, only after asking me — starting an OpenCode session spends model allowance
— confirm inside a session that the `cocurrent_pilot_*` tools are listed and that
`cocurrent_pilot_context` returns the authorized context. A connector smoke pass
is not a native-client session test; report them separately.

Do not publish a note, upload a file or import a graph to prove the setup works.
