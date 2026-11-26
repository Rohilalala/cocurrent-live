# Purpose
Design, plan and evidence for the company dashboard: companies, teams, projects, context collections on the approved-specification engine, human approval, conversations and collaboration views, with every capability also reachable from native Claude Code and Codex sessions.

# Ownership
Aditya. Read the root AGENTS.md, docs/PRODUCT-RULES.md and docs/SECURITY.md before editing.

# Run / test
From the repository root: `git diff --check`. Implementation gates are listed per slice in PLAN.md and recorded in STATE.md.

# Debug
SPEC.md is the agreed design (decisions D1-D16 are the human's answers of 2026-09-23). STATE.md records what was built, the exact commands and exits, and what is still open. A claim in STATE.md without a command and an exit is a bug.

# Landmines
- Never let an agent or a device approve, or change members, roles, the approver or settings (D2, D10). Every such route requires a signed-in human, and approval additionally a password re-check.
- The dashboard reuses the approved-specification engine (`apps/server/src/collab/spec.ts`); never add a second approval path or a second store of authoritative context (D1, D7).
- The Cocurrent operator (`is_product_admin`) sees no company content (D4, D13). An isolation test fails if it can.
- Passing tests are not M8 acceptance and not production readiness. Nothing here is deployed or merged.

# Last updated
2026-09-23
