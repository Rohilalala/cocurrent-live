# Journal

## 2026-09-09 — context session start, both gaps reproduced

Read the dispatch, PLAN.md, root AGENTS.md/CLAUDE.md/START-HERE.md, docs/PRODUCT-RULES.md,
docs/CONTRACTS.md and the actual pilot source before writing anything. Reconciled the worktree against
the dispatch: branch `codex/live-context-sync`, HEAD `a31d8bb`, clean, matching the prepared base.

Installed dependencies in this worktree and stood up an isolated PostgreSQL (Compose project
`cc-context-sync`, port 55432, verified free first). Ran every required gate before touching source and
recorded the results; only `validate_pack` fails, on the pre-existing missing website guide.

Traced what `/pilot/v1` actually has. The context builder is pure and deterministic; the pilot has no
intent, claim or lease of any kind; `decideCanStart` in `@cocurrent/contracts` already expects the scope
facts nothing produces.

Reproduced both gaps deterministically before designing anything. The publish/read interleaving was
forced through the real routes by wrapping the pool so the revision read parks until a publication has
committed — the delivered bundle carried revision 2's note under a revision 1 receipt and a revision 1
provenance row. The connector race was reproduced end to end with two real hook processes against the
loopback fake server; the delayed one rolled the session's delivered revision from 4 back to 3.

Wrote CHECKPOINT-01.md with the observed output, the chosen minimal mechanism and the exact file list.
No commit, no push, no PR, no native two-session evidence yet.
