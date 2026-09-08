# cocurrent-onboarding

The onboarding entry point for Cocurrent in Claude Code. Two skills, no hooks, no
MCP servers, no executables, no dependencies.

```
/plugin marketplace add Rohilalala/cocurrent-live
/plugin install cocurrent-onboarding@cocurrent
/cocurrent-onboarding:setup
```

| Skill | What it does |
|---|---|
| `/cocurrent-onboarding:setup` | Inspects the machine, builds the connector from a stable checkout, reaches the project server, pairs the workspace, registers the existing MCP server and verifies the result. |
| `/cocurrent-onboarding:doctor` | Read-only diagnosis of reachability, binding, credential, runtime, MCP loading and workspace mismatch — then repairs only the identified fault. |

## What this plugin is not

- **It does not authenticate or pair anything by being installed.** Installing it
  adds two markdown skills. Pairing needs a project UUID, a reachable server and
  a human approval in the dashboard.
- **It runs nothing on load.** No hooks, no MCP server, no post-install script,
  no privileged shell activity. The skills only run commands when you invoke one
  and approve what it proposes.
- **It does not replace `/co-current`.** That bare command is the product
  command, installed into a workspace by the connector
  (`.claude/skills/co-current/SKILL.md`) once the workspace is paired. This
  plugin's skills are namespaced `/cocurrent-onboarding:*` and are only about
  getting set up. Plugin skills are always namespaced by their plugin, which is
  precisely why the product command is a workspace skill and not a plugin skill.
- **It does not register a second MCP server or a second set of hooks.** The
  connector's own `install` owns `.mcp.json` and
  `.claude/settings.local.json` for a workspace. Duplicating them would give the
  session two copies of the same server.

## Self-containment

Everything the skills need is in this directory. They do not read marketplace
files, sibling repository paths or `../../apps` — the plugin cache is the only
thing guaranteed to exist after installation. Product sources are obtained by
cloning the repository into a stable connector checkout (`~/.cocurrent/connector`
by default), which the setup skill does explicitly and records the commit of.

## Where the rest lives

Copy-paste onboarding prompts for Claude Code, Codex and OpenCode, the
new-server runbook, troubleshooting and the compatibility matrix are in
[`onboarding/`](https://github.com/Rohilalala/cocurrent-live/tree/main/onboarding)
in the repository.
