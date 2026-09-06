# Aayush durable memory

## Current assignment (2026-09-06)
Reporting to **Coordinator 3** for bounded demo-diagnostic work; C1 keeps shared contracts, root integration and the demo launcher, C2 keeps companion/runner/adapters. Branch stays `agent/aayush/w0`. Latest tested commit `87127e9a8de6429dd7ef9cdc96ba19e9d6e5d37c` (unknown-field refusals report no location). Next action: stop and await review; do not start another workstream.

Status: shared-baseline ADOPTION done at ef3e086 (composite-verified against shared 8a2565a). Earlier: CTX-01 milestone 1 ACCEPTED by the coordinator (Q1-Q3 closed at 155cb5a). Milestone 2, bounded optional context, implemented at ef9f248 and corrected for finding O1 at 6c4e17d (optional records now travel with their governing rules). Milestone 2 ACCEPTED with O1 closed. Isolated revision-impact checkpoint implemented at 2ec9094, corrected for IMP1/IMP2 at 91a5092, ACCEPTED. Context-owner interface review delivered at 8b32756 and ACCEPTED as a review milestone. Graph-identity conformance vectors at 3990ec9 (fixtures/tests/docs only, nothing adopted). Full CTX-01, shared interfaces, TypeScript compilation and integration are not accepted.

## Authority
Agent ID: aayush. Ticket: CTX-01 (wave 0). Owned implementation paths: `packages/context/**`, `fixtures/**`, plus `coordination/agents/aayush/**` and `coordination/reports/aayush/**`. Dispatch narrowed W0 to: semantic graph validation + smallest mandatory context selection. Full CTX-01 (provenance/retirement, inverse impact, update identity, task-order prerequisites, executable TS acceptance fixture with Priyanshu) remains open.

## Verified repository state (2026-09-06)
- Base: `c525557a59b91c36652052776110afe033afdf37` = tag `launch-v0.2.1` (verified with `git rev-parse launch-v0.2.1^{commit}`).
- Branch `agent/aayush/w0`, own laptop, worktree `cocurrent-aayush` created from the primary clone `cocurrent-live`. No other worktrees existed on this machine; nothing belonging to another agent was touched.
- Implementation commit: see coordination/reports/aayush/CTX-01-001.json (`headCommit`). Branch `agent/aayush/w0` is pushed to `origin` (Rohilalala/cocurrent-live) under the updated repository instruction; reuse this same branch for corrections. No PR, no push to main, no force-push.
- Local-only, untracked and ignored: `.venv-planning/` (planning Python dependencies). Not shared with any other worktree.

## FIX-01 corrections (2026-09-06), tested at `155cb5aa24aeeffd556b08dd55da27ef409a5536`
- Q1 fixed: no prepared source manifest now yields `SOURCE_MANIFEST_REQUIRED` and `approvable: false`. `valid` keeps the narrower meaning of structural/graph correctness, and that code sits in the approval-only set with BLOCKING_QUESTION and EMPTY_GRAPH.
- Q2 fixed: `requirementIds`/`contractIds` are checked per field against the node's approved kind (`INTENT_ID_WRONG_KIND`), before the closure check; `plannedPaths` reuse `isSafePath`, so backslash, `C:/`, NUL, absolute and `..` are rejected, never rewritten.
- Q3 fixed: a `## CHECKS` block renders each selected check's title, description, profile and covered acceptance IDs once; rendering version is now `ctx-render-0.2.0`, so a description-only change moves `bundleHash`.
- Suite is 36 tests, passing on Node v24.6.0 (`/opt/homebrew/bin/node`) and v22.20.0. Node 24.20.0 is NOT installed here.
- Coordinator handoff files (`aayush-CTX-01-001-REVIEW.md`, `aayush-CTX-01-001-diagnostic.mjs`) were never supplied to this laptop; the five failures were reproduced from the prompt instead.
- Coordinator replies recorded: C4 confirmed; C1 stays provisional and local (blocked:false is NOT canStart; proposal baseRevision is NOT the approved revision); C2/C3 wait for an approved FND integration step, so the shape guard stays and is marked provisional.

## CTX-01 milestone 2 (2026-09-06), tested at `ef9f248bd3b547503d61f1cff0e5387cc778aad3`
- Optional context implemented in `packages/context/src/optional.ts`; policy documented in `packages/context/README.md` BEFORE coding, as the dispatch required.
- Candidate kinds: requirement, constraint, decision, acceptance, check. Never task, component or contract — that exclusion is what preserves counterpart isolation. Distance 1-2, undirected, from any mandatory record.
- Score = 2 x sharedTags + 3 if path-related + (4 - distance); order is score desc, distance asc, ID asc. Path relatedness = equality, directory containment, trailing `/**` only; other glob syntax gives no positive evidence.
- Budget: mandatory first (blocked + untruncated on overflow, no optional at all); then complete optional units in rank order; first non-fitting record and all below become deferredIds; if hints alone do not fit, hints are dropped and deferredIds still reports them. Optional omission never blocks.
- `RENDERING_VERSION` is now `ctx-render-0.3.0`; hash covers includedIds and deferredIds too.
- Fixture `fixtures/graphs/valid-optional-context.json`: distance-1 tag+path match, three tied distance-2 records, multibyte prose, a three-hop record, a disconnected billing island.
- Suite is 47 tests; the 36 earlier assertions are unchanged in meaning.
- This dispatch superseded my earlier local comment that all optional ranking was CTX-02 work.

## O1 correction (2026-09-06), tested at `6c4e17dbf361190b1d307cd4ef3ab2505a3a682c`
- Defect: an optional record could render while its `governed_by` rule was deferred, giving a complete node with incomplete guidance. Reproduced with the coordinator's script against `8b62375` sources (assertion FAIL) and re-run against the fix (PASS).
- Fix: candidate + its `governed_by` records = one indivisible unit, budgeted together; the candidate defers when the unit does not fit. `governingIds` come from approved edges and are NOT filtered by the distance limit, so a rule three hops out still travels with its record.
- A rule already mandatory or already rendered by an earlier unit renders once; dependents still print `governed by: <ids>`. Supporting rules never enter mandatoryIds and never become seeds/prerequisites.
- Unit that does not fit defers only itself; the next unit in rank order is still tried (no optimizer). includedIds now includes supporting rules; includedIds and deferredIds are disjoint.
- `RENDERING_VERSION` is `ctx-render-0.4.0`; README gained a "Required supporting context" section.
- Suite is 52 tests. Three earlier expectations changed only because dec.a11y/dec.forms now render inside req.email.audit's unit; nothing was weakened.

## Isolated revision-impact checkpoint (2026-09-06), tested at `2ec9094fa3ee61e2cfb2fcbd36a93a89f9a76b7f`
- `packages/context/src/impact.ts`: `diffGraphs` + `computeImpact(previous, next)`; policy documented in README before coding. Authorized as an isolated advance on the CTX-02 revision-impact portion only — NOT the W1 wave.
- Preconditions: both graphs shape-valid and same `projectId`, else `ImpactInputError` (`INVALID_INPUT` / `PROJECT_MISMATCH`). Semantically invalid but structurally sound proposals are still analysable.
- Node compare fields: kind, title, description, priority, verification, paths, tags, sourceRefs, all three details fields. `paths`/`tags`/`sourceRefs` compare as SETS (schema uniqueItems); everything else verbatim. Canonical JSON, so array/key order never manufactures a change.
- Edge identity = (from,type,to); rationale/sourceRefs changes are modified edges. `changedIds` = changed nodes + BOTH endpoints of changed edges (including endpoints gone from next). Traversal = reverse over UNION of old+new edges, visited set. Affected components = reached components + affects targets of affected tasks (reporting step, not traversed).
- Conservative whole-graph fallback: global-constraint change (incl. adding/dropping the `global` tag) and graph-wide metadata (`sources`, `retiredIds`, `openQuestions`, `assumptions`). `baseRevision` alone = no impact.
- `computeImpact` exported; `contextService` now implements the full local `ContextService`. `diffGraphs`/`GraphDiff`/`EdgeKey`/`ImpactInputError` stay local, no wire operation.
- `UNIMPLEMENTED_UPDATE_VALIDATION` guard deliberately KEPT and asserted: a diff is not retirement/provenance validation.
- Fixtures `impact-base.json` / `impact-next-contract-text.json` with a disconnected control island (`task.iso`/`req.iso`/`cmp.iso`). Suite is 66 tests.
- Watch out: a changed backend record reaches `task.ui` through the approved `task.ui depends_on task.api` edge; that is correct, not overreach.

## IMP1/IMP2 correction (2026-09-06), tested at `91a5092cf8f2c04cbb888e9f81e48dab4aff1859`
- IMP1: inverse reachability alone missed delivered context. Editing `req.email.audit` / `dec.forms` / `ac.audit` changed task.ui's bundle but reported no affected task. Fix: alongside reverse traversal, each task's delivered set is recomputed WITH `buildContext` (unlimited budget) and a task whose delivered set meets `changedIds` is affected. Delivered set = mandatory closure + optional candidates + supporting rules + prerequisite tasks; contract counterparts excluded (only IDs render).
- Unlimited budget is deliberate and documented: no intent/budget/bundle cache exists here, so it cannot prove what a live session received. Optional records never become seeds/prerequisites; `buildContext` untouched; disconnected controls still precise.
- IMP2: first-occurrence map precedence let duplicates flip impact with array order. Now duplicate node IDs and duplicate (from,type,to) triples are REFUSED on either input with `ImpactInputError` code `AMBIGUOUS_IDENTITY` (identical duplicates too). Other semantic defects (dangling edge) still analysable.
- Same-ID kind replacement keeps BOTH classifications (task/component identity never dropped). Local impact rule only; no retirement authority.
- Suite is 74 tests. `UNIMPLEMENTED_UPDATE_VALIDATION` still stands; Aditya's interface milestone not consumed.

## Context-owner interface review (2026-09-06), checkpoint `8b3275696142029fe004b2958d486c99f9b3ed18`
- Reviewed peer source READ-ONLY: Aditya implementation `ce4a4a14e6a828b18eaa2b67a48015514763fb37`, report head `a61579b48c3d75385a3254800d8ec158731d83c9`, fetched into `refs/remotes/origin/*` with `git fetch` + `git show`. No checkout/merge. Review note: `coordination/reports/aayush/CTX-01-007-interface-review.md`.
- Verdicts: ApprovedSpecRef/approvedRefProblems, DomainContextBundle/ContractBoundarySummary/DomainBlockedReason, ServerResolvedSession, decideCanStart = ACCEPTABLE_AS_PROPOSED. toWireContextBundle, buildContext signature, shared canonicalJson = ACCEPTABLE_WITH_LISTED_CHANGES. **graphHash pre-image = BLOCKED_ON_NAMED_DECISION** (format-checked only, no pre-image rule anywhere at ce4a4a1).
- Approved signature: `buildContext(graph, approvedRef, intent, limits)` IF it refuses PROJECT_MISMATCH + GRAPH_HASH_MISMATCH as blocked reasons, takes `bundle.revision` only from `approved.specRevision` (into the hash input, one deliberate hash change), and treats a valid-looking ApprovedSpecRef as authoritative input, never proof of approval.
- Proposed graphHash pre-image + vector: `impact-base.json`, 7331 bytes, `ad12f39c8a53b7cadacdb9b47f77d78efd794d3b5fd8832abd878dd5a77ccbdd`, `baseRevision` excluded, order-invariant. Asserted by test.
- My bundle already satisfies DomainContextBundle structurally (mutable arrays fit readonly); server facts (projectId/sessionId/intentRevision/eventCursor/canStart) correctly absent. Intent/ContextLimits stay local.
- Adoption (NOT done, needs dispatch): own package.json + tsconfig with `workspace:*` + project reference, ask Aditya for the ROOT tsconfig reference, rewrite `./x.ts` to `./x.js`, move tests to Vitest, then retire local `canonical.ts` and re-pin every bundleHash in the same commit. Watch `readonly` arrays and `exactOptionalPropertyTypes`.
- Fixture `fixtures/graphs/interface-compat.json` (indexed): executable rows asserted literally; pending rows name owner + expected refusal and are NEVER asserted as passing.
- Correction: the IMP1 half of my CTX-01-006 README edit had silently not applied (no assert on that `str.replace`). Traversal section is now fixed. LESSON: assert every scripted string replacement.

## Graph content identity, version 1 (2026-09-06), checkpoint `3990ec93c9dd97b17513fcc8bc83ef77c23e6710`
- Coordinator 1 DECIDED the graphHash rule (my BLOCKED_ON_NAMED_DECISION is resolved). Policy decided, implementation pending on BOTH sides. Other conditional verdicts from CTX-01-007 stand as issued; nothing is frozen or adopted.
- Rule: lowercase SHA-256 over UTF-8 canonical JSON of normalized content; no wrapper/prefix/newline; exclude ONLY top-level `baseRevision`; sort sources/nodes/questions/assumptions by id and edges by (from,type,to); sort node paths/tags/sourceRefs, edge sourceRefs, retiredIds, affectedIds as sets; code-point ordering; REFUSE duplicate ids/triples/set items and malformed surrogates (never deduplicate); copy, never mutate; no trimming/case folding/Unicode normalization.
- Vectors (CURRENT, after H1): `impact-base.json` = 7331 bytes / `ad12f39c8a53b7cadacdb9b47f77d78efd794d3b5fd8832abd878dd5a77ccbdd` (unchanged). `hash-vector-populated.json` = **6771 bytes / `103a4a3e429149ad5b9cf868abf22da59c929a5ebe66b329dc42d2c48093e93b`**; its wrong-ordering control (per-node tags sorted by UTF-16) = `1d1c3543e61387aa5f5a6f8f99f11e9ed4a97ab7ed7d78618fde83376a64443f`. Superseded pre-H1 value was 6765 / `3ad96ab5…`. Both current vectors reproduced by an independent Python normalizer.
- H1 lesson: U+FFFD and U+1F600 must sit in the SAME set array (`req.export.tags`), else a broken UTF-16 comparator yields the identical golden digest and the test proves nothing. Coverage defect, not a comparator defect.
- Reference implementation: `packages/context/test/graph-hash-reference.ts` — TEST ONLY, self-contained. Production helper is Aditya's; recommended `graphContentPreImage` / `graphContentHash` in @cocurrent/contracts.
- Fixed a real test defect: the old order-independence assertion reused the original pre-image's edges, so edge normalization was never exercised. Now a full re-normalization of an independently modified graph.
- Boundary refinement from the coordinator: a MALFORMED approved reference is a typed input error (server maps to INVALID_INPUT), NOT a bundle with an invented revision; valid-reference PROJECT_MISMATCH / GRAPH_HASH_MISMATCH stay blocked bundles.
- Do NOT re-pin bundle hashes mechanically; the approved-revision + serializer migration is one later atomic adoption with real tsc/Vitest.
- Suite is 85 tests.

## Approved-reference integration (2026-09-06), tested at `ef3e086f2e6b57cc12333acba64b18aaf8471fef`
- Composite identity: shared `8a2565aa25f4a8b9c8113a7747af6c4707df55d4` + context `ef3e086f2e6b57cc12333acba64b18aaf8471fef`. Verified in a DETACHED worktree at the shared SHA with only my package + owned graph fixtures overlaid. No peer merge, no peer edit, no root commit on my branch.
- Public API is now `buildContext(graph, approvedRef, intent, limits)`; private `selectContext(graph, intent, limits, revision|null)` serves both it and computeImpact (preview passes null and hashes `preview:unapproved`). One selector only.
- Refusals: malformed/missing/negative/non-integer/unsafe/proposal-shaped ref → `ContextInputError` INVALID_APPROVED_REF (never a bundle); unhashable graph → INVALID_GRAPH. Valid ref + wrong project/hash → blocked PROJECT_MISMATCH / GRAPH_HASH_MISMATCH with EMPTY renderedContext.
- SHARED GAP (reported, guarded, not patched in his package): `approvedRefProblems` uses `Number.isInteger`, so `specRevision: 1e21` passes. My guard adds `UNSAFE_SPEC_REVISION`.
- `bundle.revision` and the hash pre-image now use `approvedRef.specRevision`; rendering version `ctx-render-0.5.0`. Bundle hashes moved BY DESIGN (tested, not repinned). Graph-content hash policy and both vectors unchanged.
- Adopted: shared `canonicalJson` (local canonical.ts is now a re-export; non-integer now throws CanonicalJsonError not TypeError), `DomainContextBundle`/`ContractBoundarySummary`/`DomainBlockedReason`, `ApprovedSpecRef`, `graphContentHash`. KEPT local: graph types (shared ones type kind/priority/verification as plain string), Intent, ContextLimits, ImpactResult, GraphDiff, EdgeKey, errors.
- Tooling: package.json (@cocurrent/context, dep @cocurrent/contracts workspace:*), tsconfig (composite + reference), tsconfig.test.json (typechecks the SUITE), vitest.config.ts. `node --test` no longer runs the suite — needs the workspace.
- Runtime: Node 24.20.0 installed side-by-side in the session scratch dir (system 22.20.0 and Homebrew 24.6.0 untouched); pnpm 10.11.0 via corepack.
- Root adjustments (root tsconfig reference + 6 lockfile lines) exist ONLY in the composite worktree; exact diff proposed in `coordination/reports/aayush/CTX-01-010-root-adjustments.md`.
- oxlint `--deny-warnings` forced `toSorted`/`toReversed` and hoisted helpers across my files.

## Demo context bridge (2026-09-06), tested at `0154a1d66bc77d250c32d73dcee1d14d19442d31`
- `resolveDemoContext({graph, approvedRef, taskId})` exported from packages/context; fixed demo tasks `task.api` / `task.ui` (`DEMO_TASK_IDS`). Builds only `{taskIds:[taskId]}` and returns the REAL bundle from `buildContext`; a test asserts deep equality with calling the boundary directly (bridge adds no policy).
- Refusals: `INVALID_TASK` (NOT_A_DEMO_TASK / UNKNOWN_TASK_ID / NOT_A_TASK), `INVALID_APPROVED_REF` (no bundle), `INVALID_GRAPH`, `CONTEXT_BLOCKED` (PROJECT_MISMATCH / GRAPH_HASH_MISMATCH with empty renderedContext).
- CLI `packages/context/src/cli.ts` (only filesystem module): `node packages/context/dist/cli.js <graph.json> <approved-ref.json> <taskId>`; stdout JSON, stderr diagnostics, exit 0/1/2.
- Bootstrap pair: `fixtures/graphs/impact-base.json` + `fixtures/graphs/demo-approved-ref.json` (specRevision 1, graphHash ad12f39c…, deliberately != baseRevision 0).
- Suite is 99 tests. C1 owns HTTP/native glue and root tsconfig/lockfile integration; branch stays `agent/aayush/w0`.

## Demo bridge boundary fix (2026-09-06), tested at `b805e26d088458aa841cd9bb4f23b82c0c5bdf12`
- Defect at `0154a1d`: `resolveDemoContext` read `graph.nodes` (via `taskProblem`) BEFORE any validation, so null/{}/nodes-null/nodes-non-array/null-entry/string threw TypeError. All six reproduced.
- Fix: `parseProposal` (existing structural validator, no new one) runs first → typed `INVALID_GRAPH` with diagnostics capped at 10. Precedence: bad graph beats bad ref; well-shaped graph keeps NOT_A_DEMO_TASK / UNKNOWN_TASK_ID / NOT_A_TASK. Malformed-document text never enters reasons (injection test).
- CLI wraps the call: unexpected throw → bounded JSON + stderr line + exit 1. Bad invocation / unreadable file = exit 2.
- Export shapes unchanged: `{ok:true,taskId,bundle}` / `{ok:false,code,reasons,bundle?}`. No canStart in this package.
- Coordinator demo graph committed as `fixtures/graphs/demo-pilot.json` + `demo-pilot-approved-ref.json` (TEST-ONLY authority, hash `af5c0639…` reproduced independently). Both tasks: mandatory = ac.email, ac.manual, check.email, con.lead, ctr.email, req.email + own task/component; no counterpart; prerequisites and deferred empty; ac.manual manual with `verified by: NONE`; paths src/producer.ts and src/consumer.ts.
- Suite is 101 tests.

## Bounded demo diagnostics (2026-09-06), tested at `fca076713a0ba88a2e820f4109de0b37bf57da2b`
- Defect at `b805e26`: refusals were count-bounded but not byte-bounded, and `parseProposal` diagnostics reflected document text (unknown key name in message+path; rejected `schemaVersion` value). Reproduced on Node 24.20.0: 189 / 197 bytes with marker present, 100161 / 200141 bytes for 100k inputs, CLI stdout 200192 bytes.
- Fix (demo/CLI boundary only, no new validator): local renderer keeps the real code, uses FIXED message text per code, and renders only schema field names / indices in the location — an unknown key becomes `<parent>/<unknown-field>`; path capped 120 chars; reasons capped 10; serialized refusal trimmed to <= `MAX_REFUSAL_BYTES` (8192).
- After: 146 / 147 / 146 / 147 bytes, marker absent, no long-value echo; ten-diagnostic case 1127 bytes; CLI stdout 198 / 197 bytes, stderr 45 / 46 bytes, exit 1.
- CLI: unreadable/unparseable file → ONE fixed line, exit 2, no stdout, no parser message, no stack; missing args exit 2; unexpected throw uses fixed text (never `error.message`); every stderr line <= 1024 bytes.
- Successful bundles are NEVER truncated by the ceiling (asserted equal to `buildContext`).
- Suite 104 tests, including offline CLI subprocess tests in a private temp dir (skipped if `dist` is absent — build before test).

## Unknown-field location omitted (2026-09-07), tested at `87127e9a8de6429dd7ef9cdc96ba19e9d6e5d37c`
- Residual leak at `fca0767`: `shape.ts` appends the document's own key to the diagnostic path, so a key with '/' split into segments that looked like schema fields. `IGNORE/PREVIOUS/INSTRUCTIONS` → 163 bytes / `/IGNORE/PREVIOUS/<unknown-field>`; on `nodes[0]` → 171 bytes; CLI stdout 214 bytes. `nodes/0/schemaVersion/Injected` produced a parent path that never existed.
- LESSON: identifier syntax does NOT make a path segment a trusted location. A field-name allowlist alone can mislabel a fake parent as trusted.
- Fix: `SHAPE_UNKNOWN_FIELD` → fixed `an unknown field is present at <location omitted>`; no path parsing. Other structural codes keep their trusted schema location (asserted, e.g. `a field has the wrong type at /nodes`).
- After: all three shapes 149 compact bytes, no leaked fragment; CLI 200 stdout / 45 stderr bytes, exit 1.
- Suite 106 tests, none skipped (build runs before test so the CLI subprocess tests execute).

## Verified facts about the toolchain
- FND-01 has NOT landed: there is no root package.json, pnpm workspace, lockfile, tsc or Vitest in this baseline. `pnpm typecheck` / `pnpm test` cannot be run and must be reported `not_run`.
- Local Node is v22.20.0 (target is Node 24 LTS). Node's built-in `--test` runner plus default TypeScript type stripping executes `packages/context/**/*.ts` with zero dependencies, so the algorithm is proven by real execution without creating a competing root manifest. Type stripping does NOT type-check; no type checker has run on this code.
- Planning checks all pass at this head: `python3 scripts/validate_pack.py` (0), `python3 scripts/simulate_graph.py` (0), `git diff --check` (0), `.venv-planning/bin/python scripts/validate_schemas.py` (0).

## Decisions taken (mine, pending coordinator review)
1. Shape validation (`src/shape.ts`) and semantic validation (`src/validate.ts`) are separate boundaries. Evidence: 7 of 8 malformed fixtures are Draft 2020-12 valid and still rejected semantically.
2. Semantic diagnostic codes reuse the vocabulary already in `scripts/simulate_graph.py` (DUPLICATE_ID, DANGLING_EDGE, EDGE_KIND, MISSING_PROVIDER, MISSING_ACCEPTANCE, MISSING_CHECK, TASK_CYCLE, UNSAFE_PATH, SOURCE_*) so coordinator and Priyanshu read one vocabulary.
3. Source hashes/anchors are verified against a caller-supplied prepared manifest, never against the proposal's own claim. Without a manifest the result reports `sourceVerification: 'skipped'` rather than implying verification.
4. Mandatory closure takes components from the seed tasks' own `affects` edges only; a requirement's `affects` edges do not widen the bundle. This keeps the frontend from receiving the backend implementation plan. ASSUMPTION: docs/CONTEXT-ENGINE.md does not state this explicitly — flagged for the coordinator.
5. `validateProposal(previous != null)` emits `UNIMPLEMENTED_UPDATE_VALIDATION` instead of silently ignoring the argument. `computeImpact` is declared on the interface but deliberately not implemented (CTX-02).
6. `specs/**` stays read-only. No shared schema, root manifest or another package was edited.

## Open contract requests to Aditya (not yet reviewed)
- Freeze `ContextService` as `validateProposal(proposal, previous, sourceManifest) -> ValidationResult`, `buildContext(approvedGraph, intent, limits) -> ContextBundle`, `computeImpact(previous, next) -> ImpactResult`; exact shapes in `packages/context/src/types.ts`.
- Generate Ajv Draft 2020-12 validators from `specs/requirements.schema.json` at FND-01 so the hand-written shape guard can be deleted.
- Node/pnpm/Vitest bootstrap with the package name and test command for `packages/context`.

## Next action
Wait for coordinator review of report CTX-01-001. Do not start W1/CTX-02 before an accepted baseline and dispatch. On resume: verify branch/HEAD/status against this file before editing.
