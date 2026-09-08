# Claude Code — copy-paste onboarding prompt

Two ways to do this. The plugin is the shorter one:

```
/plugin marketplace add Rohilalala/cocurrent-live
/plugin install cocurrent-onboarding@cocurrent
/cocurrent-onboarding:setup
```

Or paste the prompt below. Both drive the same workflow. Have the **project
UUID**, **how to reach the server** and **who approves your device** ready.

---

Set up **Cocurrent** for this workspace in Claude Code. Cocurrent delivers
approved project context into an ordinary `claude` session and reports session
activity to an existing project server. It never calls a model; all reasoning
stays here.

Read the full workflow and follow it exactly:
https://raw.githubusercontent.com/Rohilalala/cocurrent-live/main/onboarding/START-HERE-PROMPT.md

If you cannot fetch a URL, get it from the source instead:

```bash
git clone https://github.com/Rohilalala/cocurrent-live.git ~/.cocurrent/connector
cat ~/.cocurrent/connector/onboarding/START-HERE-PROMPT.md
```

You need that checkout regardless — the connector is built from it.

Use the **Claude Code** branch of Step E and none of the others. The facts that
matter for this client:

- **The connector installs itself.** After pairing, run
  `"$NODE_BIN" "$CLI" install --workspace "$PWD"` from the workspace. Do not
  hand-write hooks or MCP entries, and do not register a second copy of the MCP
  server.
- **Run `install` with the pinned Node 24.20.0 binary.** The installer records
  `process.execPath`, so whichever `node` runs that command is the one Claude
  Code will launch for the hooks and the MCP server. An unpinned install bakes in
  whatever the shell happened to default to.
- **Installation is workspace-scoped.** It writes only
  `<workspace>/.claude/settings.local.json` (SessionStart, UserPromptSubmit,
  SessionEnd hooks), `<workspace>/.mcp.json` (the `cocurrent-pilot` server, with
  `COCURRENT_PILOT_WORKSPACE` pinned to that workspace) and
  `<workspace>/.claude/skills/co-current/SKILL.md`. Existing entries in those
  files are preserved, Cocurrent entries are replaced by identity rather than
  duplicated, a timestamped backup is written beside each pre-existing file, and
  my global configuration is never rewritten.
- **`/co-current` is the product command** and belongs to the connector. If the
  onboarding plugin is installed, its skills are namespaced
  `/cocurrent-onboarding:setup` and `/cocurrent-onboarding:doctor`. Never rename,
  replace or shadow `/co-current`.
- **Claude Code started outside the bound workspace loads none of this** — no
  hooks, no MCP server, no `/co-current`. That is the intended isolation, and it
  is the most common "nothing happens".

Verification for this client, after `identity` and `smoke` pass — ask me before
starting a session that spends model allowance:

- `/mcp` lists `cocurrent-pilot` with `cocurrent_pilot_identity`,
  `cocurrent_pilot_context`, `cocurrent_pilot_files`, `cocurrent_pilot_file`,
  `cocurrent_pilot_publish_note`.
- `/co-current context` prints the authorized items.
- The Cocurrent block appears before the first answer, with no extra flags on
  `claude`.

Do not publish a note, upload a file or import a graph to prove the setup works —
those change project context for every member.

Claude Code is the only client where automatic per-prompt context delivery and
session activity reporting exist, and they come from the connector's hooks. The
hooks refresh **before a new prompt**; they cannot interrupt a response already
running.
