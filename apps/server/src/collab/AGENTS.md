# Purpose
Durable primitives for shared work sessions ("rooms"): the room lock, the ordered event log with its page algorithm, the request ledger, and (M2) the approved-specification and check-profile stores with the designated-lead approval transaction (`spec.ts`). Pure server-side modules over PostgreSQL; no HTTP route exposes them yet (routes arrive in M3; the approval surface waits on HD-D).

# Run / test
From the repository root, with a disposable database:
`COCURRENT_TEST_DATABASE_URL=… corepack pnpm --filter @cocurrent/server exec vitest run --project integration test/collab-primitives.integration.ts test/collab-spec.integration.ts`
Offline guard (no database): `corepack pnpm --filter @cocurrent/server exec vitest run --project unit test/collab-authority.test.ts`

# Debug
Design and invariants: docs/mcp-collaboration/PLAN.md §7.1 (lock order), §7.2 (ledger), §7.5 (events and pages), §7.11 (approval authority). Scenarios A61 and A02 in ACCEPTANCE.md.

# Landmines
- Every room mutation runs inside `withRoomLock`. `appendEvent` outside it would still serialize on the row update, but only a transaction that holds the row until commit keeps sequences gap-free and commit-ordered.
- `readEventPage` is ONE statement on purpose: the head and the page must come from one snapshot, or an event committed between two statements is skipped when the cursor moves to the head.
- A full page sets `nextCursor` to the last returned event, never to the head; `headSequence` is display only.
- `runLedgered` must run under the room lock, and it takes its own transaction-scoped advisory lock on the ledger key (namespace `0x0c0d`, beside ownership's `0x0c0c`) right after it. The room lock alone is NOT enough: the key's scope is the device, so the same key can arrive in two rooms under two room locks; without the key lock both passed the lookup and the loser leaked a raw `23505` (regression tests in `collab-primitives.integration.ts`). Do not "fix" this by adding `room_id` to the primary key. A reused key in another room is `REQUEST_ID_REUSED`; the primary key remains the backstop and its violation is mapped to the same error.
- BIGINT columns come back as strings from node-postgres; parse with `Number.isSafeInteger` checks (see `toSeq`).
- Rooms in tests are labelled fixtures: who may create, configure or join a room is HD-B.
- Spec approval is ONE transaction on ONE client (`approveSpecProposal`). Lock order: `collab_project_leads` row `FOR UPDATE` → the lead's membership `FOR SHARE` → the proposal row `FOR UPDATE` → the project's open rooms `FOR UPDATE` in ascending id, then `appendEvent` on that same client. Never call `withRoomLock` per room here: it opens and commits its own transaction, so a failure after the first room would leave a revision with half its rooms advanced (the failure-injection test in `collab-spec.integration.ts` catches this).
- Authority is the server-authenticated principal plus the stored lead row. Unknown input fields (`approved`, `role`, `leadUserId`…) are refused, never ignored. A paired device never approves. No production code writes `collab_project_leads` (HD-A); `test/collab-authority.test.ts` fails if one does, or if anything outside `src/collab` imports `spec.ts`.
- `proposalDigest` = `canonicalHash({baseRevision, graphHash, sourceManifestHash})`: `graphContentHash` excludes `baseRevision`, so it alone cannot bind the expected revision. Stored content is re-hashed on every read and approval; the triggers stop ordinary updates, the re-hash catches a change made with triggers disabled.
- Updates (base ≥ 1) are validated against their base graph AND its revision number (`validateAgainst` → `validateProposal(graph, base.graph, manifest, base.revision)`). Passing `null` as the previous graph would skip retirement, identity and provenance checks; a mutation doing exactly that fails seven tests. `*_UNDECIDED` diagnostics are open policy, not bugs to route around.
- Every approval path re-hashes the stored proposal first, and a replay also re-reads its approved revision through `readApprovedSpec` and requires the same digests; a replay reports the revision it created plus `currentRevision`, never the current revision as its own.
- `reviewSpecProposal` is the review read model: stored graph, source manifest, base, `diffGraphs`/`computeImpact` summary and diagnostics, plus `wire` in the shared `spec.review` shape (`sp.<uuid>` ids, PLAN §5). `approvable` is true only for a pending, non-stale, valid proposal.

# Last updated
2026-09-18
