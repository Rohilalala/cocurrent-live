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

## 2026-09-09 — slices A, B and C committed; the native demonstration is OBSERVED

Slice A and slice B were committed as `e786e0a` and `56b2ead`. Slice C — the checkpoint that fires
while a response is already running — was finished in this session and committed as `8be48cf`.

The claim slice C rests on was checked before anything else. The published hook reference lists only
`permissionDecision` and `permissionDecisionReason` under decision control for `PreToolUse`, which
reads as if `additionalContext` were unavailable there. The installed client's own schema accepts it,
and a throwaway probe hook under `claude -p` with an isolated settings file had the model print the
injected token back. The installed client is 2.1.266, not the 2.1.263 the plan named; the source
comment now says so and cites the probe rather than the reference.

Slice C had no test coverage when this session picked it up. Eight regressions now cover delivery
mid-turn, an unchanged poll claiming nothing, the interval holding across several tool calls in one
turn, a session with no prior delivery, revocation mid-turn, corrupt state, an unbound workspace and
the tool input never leaving the machine. They were mutation-checked, not assumed: neutering the hook
fails three, removing the interval fails the throttle case, treating unchanged as a delivery fails the
"claims nothing" case.

Requirement 5 was mostly already met by `context`, `changes`, `identity` and the web inspector, so
`changes` gained only what was missing: the state it is reporting from, the session's own revision,
role and exact hash, and the last contact as an ISO instant. Offline marks the server check NOT DONE;
unauthorized withholds the cached delta rather than printing it under a warning. Four regressions,
committed as `fe3dbad`.

The native two-session demonstration is no longer NOT_RUN. `rehearsal/two-session-checkpoint.mjs`
stands up a real pilot, pairs two real devices each approved by its own member, installs the real
connector into two real workspaces and spawns two real `claude` sessions, then publishes one note
while both turns are running. Both models reported the marker: detection at +1.6s and +2.9s, delivery
at +1.65s and +2.89s, the models saying so at +3.8s and +5.0s. The two revision-3 bundles have
different hashes, so role scoping held under the same publication.

The first run of that rehearsal approved both pairings as the admin, which silently made both devices
the admin's own and proved nothing about two members. The printed roles said `reviewer` twice, which
is what caught it. The rehearsal now logs each member in to approve its own code, and its directory
guide records the trap.

Still not claimed: nothing pushed, no PR, contracts and migration 0007 remain unapproved proposals,
and `validate_pack` still fails on the pre-existing missing website guide.

Overlap with the AWS branch, checked rather than assumed: the two branches both touch
`pilot-cli.ts`, `pilot-client.ts` and `pilot-connector.test.ts`, but in different regions — that
branch owns origin canonicalisation and the pairing tests, this one owns the hooks, session state
and the checkpoint tests. `git merge-tree` against `codex/aws-pilot-deploy@908abd7` produces a tree
with no conflicts. Pushed `codex/live-context-sync` at `2660b52`; Codex opens the PR.

Audited requirements 0–6 against actual test names rather than assuming the earlier slices covered
them. Requirement 0 (idempotency, lease expiry, pause/finish, reconnect, role-filtered progress,
identity never from the body), requirement 1, requirement 2 and requirement 6 are all pinned by
named cases. Requirement 4 had one gap: corrupt state was proven safe at the CHECKPOINT, where the
right answer is to do nothing, but never on the PROMPT path, where the requirement is a safe full
refresh. The behaviour was already correct; it is now pinned, and mutation-checked by making
`readSessionState` refuse instead of degrading, which fails the case.

apps/web is deliberately untouched. The dispatch allows it "only as needed for the acceptance
criteria", and freshness, the delta and the intent warnings are all reachable from the connector
surfaces the criteria name.
