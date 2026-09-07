# Cocurrent Live

Cocurrent gives human-operated coding agents approved shared context before execution and verifies their combined saved work during execution. Reasoning stays in the user's existing Claude Code or Codex CLI session; the coordination service does not call a model.

**This repository is the reviewed implementation foundation, not a completed product.** It contains the PRD, architecture, typed graph/API contracts, reference checks and source fixtures.

A concrete product trace is in [docs/WALKTHROUGH.md](docs/WALKTHROUGH.md). Read [evidence/STATUS.md](evidence/STATUS.md) for verified planning scope and remaining runtime gates.

Available planning checks: `python3 scripts/validate_pack.py`, `python3 scripts/simulate_graph.py` and `git diff --check`. Full schema checks require requirements-planning.txt installed for the executing Python interpreter. Runtime product commands are not yet claimed to exist.

No open-source license has been selected by the owner.
