# Cocurrent Live

Live coordination and combined verification for people using their own Claude Code and Codex sessions.

**Status: planning baseline. Product implementation has not started.** No GitHub repository or remote has been created. This directory is a local Git repository containing the build specification, contracts, work allocation and agent prompts.

Start with [START-HERE](START-HERE.md). The user transports prompts and final reports between the five agents and the coordinating conversation.

## The product
When one teammate changes a shared interface, affected teammates see it while their agents are still coding. Their agents receive relevant context at supported checkpoints. An isolated runner assembles their saved changes and checks the combination without waiting for a commit or PR.

## Build target
A 48-hour supervised pilot, starting at a user-declared T0. Five unique agent labels: aditya, aditya jee, satyam, priyanshu, aayush. The second mention of satyam is treated as a duplicate, not a sixth agent.

## Reading map
- [PRD](docs/PRD.md): outcomes, scope and acceptance requirements.
- [System design](docs/SYSTEM-DESIGN.md): architecture and invariants.
- [Contracts](docs/CONTRACTS.md): canonical API, events and internal interfaces.
- [Delivery plan](docs/DELIVERY-48H.md): gates and dependencies.
- [Source audit](docs/SOURCE-AUDIT.md): verified facts, corrections and open proofs.
- [Coordination protocol](coordination/PROTOCOL.md): dispatch, reports and quota interruptions.
- [Evidence status](evidence/STATUS.md): what has actually been checked.

## Available now
Run python3 scripts/validate_pack.py from this directory.
Run python3 scripts/probe_git.py to reproduce the bounded local Git proof.
Product commands in [Engineering](docs/ENGINEERING.md) are implementation targets until FND-01 completes.

Independent schema validation: install jsonschema==4.26.0 and rfc3339-validator==0.1.4 into a temporary environment, then run python3 scripts/validate_schemas.py. An optional --dependency-dir points to a task-local installation. No network is used while checks execute. See evidence/schema-validation.json for the preparation result.

## Publication
No remote is configured. Do not upload source or create GitHub resources yet. A later public release needs an explicit publication instruction and the [publication checklist](docs/OPERATIONS.md).

## License
No open-source license is selected yet. Do not claim this is open source merely because a future repository may be public.
