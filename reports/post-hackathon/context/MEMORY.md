# Context session memory

Branch `codex/live-context-sync`, worktree `.cocurrent-local/live-context-sync`, base
`a31d8bbc865fdb57d34341c8b99eb11c62fa08b2`. Dependencies installed in this worktree only. Isolated
database: Compose project `cc-context-sync`, PostgreSQL on `127.0.0.1:55432`, credentials in the
gitignored `infra/.env`.

Baseline before any edit: build, typecheck, lint, test, test:contracts, test:integration and
`git diff --check` all exit 0. `python3 scripts/validate_pack.py` exits 1 on the pre-existing
`Missing top-level guide website`; that is not mine to fix.

Two gaps are REPRODUCED, not assumed. (1) `loadContextSources` reads revision, knowledge, notes and
files in four separate pool queries, so a publication committing mid-read yields a bundle whose content
is newer than the revision on its receipt and its `pilot_context_deliveries` row. (2)
`writeSessionState` has no compare-and-set, so a delayed hook response overwrites a newer one and the
session's delivered revision moves backwards. Both have a deterministic failing test on the unmodified
source; see CHECKPOINT-01.md for the exact observed output.

The pilot has no task, intent, claim or lease at all. `decideCanStart` in `@cocurrent/contracts` already
consumes `scopeEligibility` and `scopeConflicts` and nothing produces them; `SCOPE_CONFLICT` and
`STALE_CONTEXT` already exist in `apps/server/src/errors.ts`. Reuse those rather than writing a second
rule.

Chosen mechanism: one REPEATABLE READ transaction for a context read; a monotonic delivered revision
guarding `writeSessionState`; declared work intent as a lease over the existing primitives with an
append-only migration 0007. Bounded conditional polling only — no SSE, no durable event system.

Contract and migration additions are review PROPOSALS. Nothing here is human-approved, no PR exists, and
no native two-session delivery has been observed.

Next: implement slice A, keep both reproductions as regressions, then slice B (intent and conflict
warning), then slice C (freshness surfacing and a supported checkpoint, only after verifying installed
Claude Code 2.1.263 behaviour against the official hook documentation).
