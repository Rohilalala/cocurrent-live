# Start here: current six-session launch

Repository: https://github.com/Rohilalala/cocurrent-live

This is a serious implementation foundation for two required outcomes: correct approved context given to an agent when its session starts and when it changes, without ever holding up its work ([the vision](CLAUDE.md#the-vision)), and live checks of combined saved source before PR submission. Read [docs/PRD.md](docs/PRD.md), [docs/PRODUCT-RULES.md](docs/PRODUCT-RULES.md), [docs/SYSTEM-DESIGN.md](docs/SYSTEM-DESIGN.md) and [docs/COMMANDS.md](docs/COMMANDS.md). No runtime implementation is claimed by this handoff.

*Historical (corrected 2026-10-06):* the sentence above described this launch handoff. A runtime now exists — the server (`apps/server`), the companion (`apps/companion`), the client adapters (`packages/adapters`) and the company dashboard (`apps/dashboard`). For what runs today and how to set it up, read [README.md](README.md) and [onboarding/README.md](onboarding/README.md). A customer guide is pending review on PR #22 and is not on this branch.

## Choose the right complete prompt

Use [prompts/INDEX.md](prompts/INDEX.md) for the six current W0 prompts. Each includes the role, source setup, reading, first milestone, tests, memory and return format. Paste only the correct complete first prompt; do not combine obsolete budget updates or start W1/W2 without review.

Aditya owns server/shared contracts/infra. Aditya Jee owns the companion. Aditya 2 owns apps/runner and RUN-01..03. Satyam owns native adapters. Priyanshu now owns packages/analysis and ANA-01..03, including findings and verification cases; older instructions giving him apps/runner are superseded. Aayush owns graph/context and acceptance fixtures. [docs/REPOSITORY-MAP.md](docs/REPOSITORY-MAP.md) governs exact paths.

## Source baselines and machines

Aditya and Aditya Jee's already-prepared worktrees retain `460da9252808ad564384b509b48eef2218b08c5c` (planning-v0.2.0) unless a later reviewed integration advances them. They may have started work; never reset or rebase them silently. Their current supplied prompt overrides stale launch scheduling at that source baseline.

New sessions use immutable tag `launch-v0.2.1` and record the SHA from `git rev-parse launch-v0.2.1^{commit}` before editing. The tag includes six-session coordination/report identity and ownership updates and descends from the same runtime foundation. Its newer documentation does not change existing source behind an agent's back.

Aditya, Aditya Jee and Aditya 2 share one laptop through separate worktrees, branches, private indexes and ignored local state. The coordinator prepares Aditya 2's local worktree and supplies its exact path. Satyam, Priyanshu and Aayush each clone on their own laptop and follow the worktree commands in their prompt. Never copy another person's native credentials or share writable node_modules, .env, SQLite/cache/socket state. Setup details are in [coordination/WORKTREES.md](coordination/WORKTREES.md).

## Working and reporting

Read root AGENTS.md and the directory AGENTS.md before code. Only Aditya owns shared schemas, root manifests/lockfile and migrations. Other owners send exact contract/dependency requests, then continue independent proofs within their paths. No automatic ownership takeover when another session is unavailable.

Maintain your own coordination/agents/<id>/MEMORY.md, STATUS.json and JOURNAL.md. At a useful milestone and before interruption, record actual branch/head/base, commands/exits, decisions, uncommitted state and next action. Re-read and verify these facts after a session restart. Memory is not proof if actual Git state differs.

Return the standard readable report and JSON conforming to specs/agent-report.schema.json. A partial milestone can be ready for review while the complete ticket still has remaining gates; say so explicitly. The human pastes each named report into the coordinator chat. Work from other laptops needs Git bundle/source transport as described in [docs/GITHUB-HANDOFF.md](docs/GITHUB-HANDOFF.md). A pasted success summary or SHA alone does not transfer source objects.

The coordinator reviews exact source/evidence and issues the next accepted baseline and bounded dispatch. No external agents are automatically launched by this repository, and no implementation result has been inferred merely from prepared prompts. The 48-hour target follows the existing kickoff; it is not restarted by this documentation revision.

## Checks and truth

Run `python3 scripts/validate_pack.py`, `python3 scripts/simulate_graph.py` and `git diff --check` from repository root. Full schema validation uses a worktree-local Python environment with requirements-planning.txt. Native client tests and Docker tests require explicit real prerequisites and must be marked not_run if unavailable. Product scripts are created by FND-01; an absent command is not a pass.

Read [evidence/STATUS.md](evidence/STATUS.md). Planning validation, graph reference tests and synthetic Git proofs do not establish a working native integration or production service. Performance figures are targets. A clean Git merge is not semantic correctness; stale or missing candidate evidence never becomes current green.
