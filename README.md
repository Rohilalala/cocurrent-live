# Cocurrent Live

Cocurrent gives human-operated coding agents approved shared context before execution and verifies their combined saved work during execution. Reasoning stays in the user's existing Claude Code or Codex CLI session; the coordination service does not call a model.

**This repository is the reviewed implementation foundation, not a completed product.** It contains the PRD, architecture, typed graph/API contracts, reference checks, source fixtures, operating rules and complete first prompts for six development sessions.

Start at [START-HERE.md](START-HERE.md), or open the [complete agent prompt index](prompts/INDEX.md). A concrete product trace is in [docs/WALKTHROUGH.md](docs/WALKTHROUGH.md). Read [evidence/STATUS.md](evidence/STATUS.md) for verified planning scope and remaining runtime gates.

| Session | Responsibility |
|---|---|
| Aditya | Shared contracts, server, persistence and infrastructure |
| Aditya Jee | Worktree companion, source capture and reconnect |
| Aditya 2 | Private Git integration and constrained runner |
| Satyam | Claude/Codex skills, hooks and MCP adapter |
| Priyanshu | Deterministic analysis and verification test cases |
| Aayush | Requirements graph, task context and acceptance fixtures |

Aditya, Aditya Jee and Aditya 2 use separate worktrees on one laptop. The other three use their own laptop clones/worktrees. Six development sessions do not change the product pilot's five-participant capacity target.

New sessions start from tag `launch-v0.2.1`, resolving it to an exact SHA before editing. Existing Aditya/Aditya Jee worktrees retain the original `planning-v0.2.0` baseline until reviewed integration. Do not reset existing work to receive newer documentation.

Available planning checks: `python3 scripts/validate_pack.py`, `python3 scripts/simulate_graph.py` and `git diff --check`. Full schema checks require requirements-planning.txt installed for the executing Python interpreter. Product commands are assigned implementation work, not claimed to exist yet.

Publication is explicitly authorized by the owner. No automatic agent execution, deployment or PR merge occurs by publishing. See [docs/GITHUB-HANDOFF.md](docs/GITHUB-HANDOFF.md) for clone/source transport. No open-source license has been selected by the owner.
