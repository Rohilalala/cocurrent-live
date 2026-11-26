# Onboarding

Cocurrent gives a human-operated coding agent approved shared context before it
edits, and reports session activity back to the project. Reasoning stays in your
existing Claude Code, Codex or OpenCode session; the Cocurrent server never calls
a model.

## Join an existing project

Copy one prompt into your coding agent. It inspects your machine, installs what
is missing, connects, pairs your workspace, registers the MCP server and
verifies the result.

| Your client | Prompt |
|---|---|
| Any of them / not sure | [START-HERE-PROMPT.md](START-HERE-PROMPT.md) |
| Claude Code | [CLAUDE-CODE-PROMPT.md](CLAUDE-CODE-PROMPT.md) |
| Codex CLI | [CODEX-PROMPT.md](CODEX-PROMPT.md) |
| OpenCode | [OPENCODE-PROMPT.md](OPENCODE-PROMPT.md) |

Claude Code can instead install the onboarding plugin:

```
/plugin marketplace add Rohilalala/cocurrent-live
/plugin install cocurrent-onboarding@cocurrent
/cocurrent-onboarding:setup
```

Then `/cocurrent-onboarding:doctor` when something stops working. Installing the
plugin adds two skills and nothing else — it does not authenticate, pair or run
anything on its own. See
[MARKETPLACE-PUBLISHING.md](MARKETPLACE-PUBLISHING.md).

## Host a new server

Setting up the project server itself is a separate path:
[HOST-SERVER-PROMPT.md](HOST-SERVER-PROMPT.md).

## What the project operator must give you

Setup cannot start without these, and no agent may invent them:

1. **The project UUID.**
2. **How to reach the server** — either a loopback origin on your own machine
   (`http://127.0.0.1:4325`), or the SSH/Tailscale host, user and port to forward
   from. The connector only accepts a literal loopback origin, so a remote server
   is always reached through a local forward.
3. **Who approves your device**, and how to reach them. Pairing shows a short
   code that a signed-in project member approves with their browser session
   (`POST /pilot/v1/device-pairings/approve`; the dashboard has no pairing page).
   The device acts as whoever approves it, so approve your own device while
   signed in as yourself; a device someone else approves carries their identity.
4. **Your account**, if the dashboard is part of your workflow — a project admin
   creates users, memberships, authority and task role. None of that is
   self-service.

## Also here

- [TROUBLESHOOTING.md](TROUBLESHOOTING.md) — symptom → cause → fix.
- [COMPATIBILITY.md](COMPATIBILITY.md) — what is verified on which client and
  platform, and what is not.
- [VALIDATION.md](VALIDATION.md) — how this package was checked, and what was
  not checked.
