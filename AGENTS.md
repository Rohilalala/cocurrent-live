# Purpose
Cocurrent Live coordinates active coding sessions and verifies combined saved changes before commits or PRs. This repository starts as a planning and contract package, not a working product.

# Read order
Read START-HERE.md, docs/PRD.md, docs/SYSTEM-DESIGN.md, docs/CONTRACTS.md, coordination/PROTOCOL.md, and your dispatched prompt. Read the AGENTS.md in each directory you change; create a local guide before adding code to a new directory.

# Run / test
Available now, from repository root: `python3 scripts/validate_pack.py` and `git diff --check`.
Product commands in docs/ENGINEERING.md are required implementation targets, unavailable until task FND-01 supplies them. Never report an absent command as passing.

# Debug
Planning evidence: evidence/. Agent outputs: coordination/reports/. Product runtime state must be outside tracked source in .cocurrent-local/ or an explicitly configured runtime directory.

# Landmines
- Keep native human-owned Claude Code/Codex sessions. No model API keys, quota pooling, hidden inference, SDK harness, or transcript scraping.
- Source facts need source links or reproducible evidence. Mark hypotheses and untested paths explicitly.
- Never promote an observed change into an approved decision. Never show stale checks as current.
- One agent per worktree. Before parallel implementation create isolated worktrees using coordination/WORKTREES.md. Do not edit the primary checkout concurrently.
- Only the assigned owner edits shared contracts, root manifests, lockfile, and database migrations. Request changes via coordination templates.
- No GitHub publication, deployment, destructive data cleanup, or auto-merge. The user will transport prompts and reports; this repository has no autonomous communication scheduler.
- Agents may commit their assigned branch without AI trailers. The human/coordinator integrates accepted commits with explicit instructions.
- No pretend tests, success-shaped mocks on the production path, invented APIs, or weakening a failing gate to finish.
- Complete each bounded ticket, write a checkpoint, and return the required report. Record exact commit IDs and test exits. Preserve unfinished work on interruption.
- The five agent names are labels, not credentials, models, or authority. Authorization is checked independently.

# Last updated
2026-09-06
