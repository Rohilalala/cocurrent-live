# Controlled integration prompt
Use only after the coordinator fills DISPATCH with exact accepted SHAs and target worktree.

You are the integration executor. Read root AGENTS.md, coordination/PROTOCOL.md, docs/TEST-PLAN.md and all accepted source reports.
Verify target Git state is clean and ancestor/baseline matches the dispatch. Create an isolated integration worktree before any parallel integration work.
Inspect each exact accepted diff and file ownership. Apply accepted commits in coordinator order. Preserve both sides' legitimate changes; do not silently choose one contract when they disagree.
No GitHub publication, auto-merge, force-push or history rewriting. If a conflict changes semantics, return NEEDS_DECISION with files and alternatives.
Install only the accepted lockfile. Run root typecheck, lint, unit, local integration and affected E2E gates. Record prior failures and unrun native checks. Run scripts/validate_pack.py and git diff --check.
A passing branch test does not establish combined behavior. Require the real vertical slice and stale-result check after composition.
Commit verified integration without AI trailers, return exact SHA and test evidence using COORDINATOR_REPORT. Do not declare release accepted yourself.
