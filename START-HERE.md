# Start here: clone-ready foundation v0.2

## What the team is building

Read [docs/PRD.md](docs/PRD.md), [docs/PRODUCT-RULES.md](docs/PRODUCT-RULES.md), [docs/SYSTEM-DESIGN.md](docs/SYSTEM-DESIGN.md), and [docs/COMMANDS.md](docs/COMMANDS.md), in that order. Then read your initial prompt from [prompts/INDEX.md](prompts/INDEX.md). These files are the shared foundation; no agent needs this chat history.

The two required demonstrations are: an agent receives the right approved task context before editing; and two active sessions receive useful results about their combined saved code before opening a PR. A watcher alone or a post-PR review bot does not meet this definition.

## First launch

1. The human publishes this local foundation to a repository they choose and supplies its URL and exact foundation commit to all participants. Nothing in this package creates that remote.
2. Aditya and Aditya Jee share one laptop. Create one primary clone there, then TWO separate worktrees/branches as documented in [coordination/WORKTREES.md](coordination/WORKTREES.md). Each has its own agent session, dependencies, environment, logs, ports and local state. Do not launch either agent in the shared primary checkout.
3. Satyam, Priyanshu and Aayush use separate laptop clones and their own implementation worktree. All five start from the same exact commit, not whatever happens to be the latest branch tip.
4. Paste only that agent's W0 prompt. The prompt can perform orientation and its bounded W0 ticket once the clone/base are verified. It cannot start W1 by assumption. Fill a dispatch for later tickets using [coordination/templates/DISPATCH.md](coordination/templates/DISPATCH.md).
5. Each agent returns a report and exact source commit. The human pastes the report here with the agent name and transports source through the authorized branch or Git bundle. Text reports alone cannot transfer code across laptops.
6. The coordinator reviews evidence and integrates accepted commits into a new shared baseline. Every dependent dispatch names that baseline. No agent autonomously merges another agent's work or invents missing APIs.

## Reading and memory

Root AGENTS.md is the shared behavioral contract; CLAUDE.md points Claude to it. Your own `coordination/agents/<id>/MEMORY.md` and STATUS.json preserve decisions and next steps. They are not a substitute for inspecting source and current dispatch. On a new session read them, verify their HEAD/base claims, and resolve discrepancies before editing.

Start with [docs/REPOSITORY-MAP.md](docs/REPOSITORY-MAP.md) for file ownership. Read directory AGENTS.md before code. Use [skills/build-workflow/SKILL.md](skills/build-workflow/SKILL.md) for execution, [skills/contract-change/SKILL.md](skills/contract-change/SKILL.md) for interfaces, and [skills/handoff/SKILL.md](skills/handoff/SKILL.md) when pausing.

## Scope and truth

Five agent labels are aditya, aditya-jee, satyam, priyanshu and aayush; the repeated Satyam mention is one person. T0 is unset until the human starts the 48-hour clock. Existing native AI limits are consumed by context and reasoning; Cocurrent adds no separate model API bill. Product-lead authority is an authenticated role, unrelated to an implementation agent's name.

Current planning checks are documented in [docs/ENGINEERING.md](docs/ENGINEERING.md). Runtime commands and native adapter support remain implementation acceptance gates. Do not present sample hashes, simulated events, target timings or planning validation as production evidence.
