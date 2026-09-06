# Cocurrent Live

Cocurrent gives human-operated coding agents approved shared context before execution and verifies their combined saved work during execution. It uses the user's existing Claude Code or Codex CLI session for reasoning. The coordination service does not call a model.

**This is the v0.2 planning foundation, not an implemented or verified product.** Start at [START-HERE.md](START-HERE.md). The earlier planning baseline is superseded by this version wherever requirements differ. No GitHub repository is created or updated by this handoff.

The first pilot is a command-driven plugin/skills + MCP setup, a local file-watching companion, and a shared coordination/verification service. There is no required dashboard. Shared context and early integration are equally necessary for the pilot.

Available now: detailed PRD, system design, requirements import schema and sample, command/API contracts, reference graph simulation, acceptance plan, deployment design, five role-specific initial prompts, later-wave prompts, ownership and durable memory templates. Runtime packages are intentionally scaffolds until the implementation dispatch.

Run `python3 scripts/validate_pack.py` and `python3 scripts/simulate_graph.py` from this directory. See [evidence/STATUS.md](evidence/STATUS.md) for exactly what has and has not been verified.

For a concrete example of the complete product loop, read [docs/WALKTHROUGH.md](docs/WALKTHROUGH.md). Secure setup and verification configuration are specified in [docs/BOOTSTRAP.md](docs/BOOTSTRAP.md).
