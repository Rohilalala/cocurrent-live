# Aditya durable memory

Status: F1-F8 closed. Evidence status/exit (af75b530) + boundary validation & coverage
authority (9b48d80, 7165fb65) done. Awaiting review. Last updated: 2026-09-06.
Coordinator 1 is now sending sequential bounded tasks directly; do NOT wait for a human.

## Authority
Agent ID: aditya. Ticket: FND-01 (wave 0), first milestone only — shared bootstrap and
server boundary. Owned implementation: apps/server/**, packages/contracts/**, infra/**,
specs/**, package.json, pnpm-lock.yaml, pnpm-workspace.yaml, tsconfig*.json, .node-version,
.npmrc, docs/ENGINEERING.md, docs/BOOTSTRAP.md, docs/OPERATIONS.md, plus
coordination/agents/aditya/** and coordination/reports/aditya/**.

Not authorised: push, remote creation, deployment, PR merge, editing coordinator STATE/
BACKLOG, editing another agent's worktree, self-dispatching W1. README.md is NOT in the
editable paths even though docs/ENGINEERING.md asks for a root README — left undone and
reported.

## Verified repository state
- Worktree: `outputs/cocurrent-aditya`, branch `agent/aditya/w0`.
- Base commit: `460da9252808ad564384b509b48eef2218b08c5c` (verified clean at session start;
  all three worktrees were at this commit).
- Implementation commits: `e4e289c3` (milestone 1), `e28398ea` (FIX-01, ACCEPTED),
  `6889480d` (milestone 2 shared interfaces). `ad7a348` is the cherry-picked coordinator
  validator fix. See STATUS.json `headCommit`.
- `origin` = https://github.com/Rohilalala/cocurrent-live.git, already configured. Own-branch
  push is authorized from this dispatch onward, superseding the earlier no-push rule.
- Sibling worktrees: `cocurrent-live` (main), `cocurrent-aditya-jee` (agent/aditya-jee/w0).
  Shared Git objects, separate indexes. Never touch either.

## Toolchain proven together (macOS arm64, Darwin 25.6.0)
Node 24.20.0 (installed via nvm this session; the machine had only 20.20.2 and 26.3.0),
pnpm 10.11.0 (homebrew, corepack absent), TypeScript 5.9.3, Vitest 5.0.0, Fastify 5.12.3,
pg 8.23.0, Ajv 8.20.0 + ajv-formats 3.0.1, oxlint 1.81.0, prettier 3.9.6,
json-schema-to-typescript 16.0.0, PostgreSQL 17.6-alpine, Docker 29.5.2.
Run commands with `PATH="$HOME/.nvm/versions/node/v24.20.0/bin:$PATH"`; the shell default
is Node 26.3.0, which violates `engines`.

## Verified facts worth keeping
- **Ajv strict mode found exactly one defect in the supplied schemas**, and only one:
  `AgentReport.allOf[0].then.properties.tests` had `minItems` with no `type`. Fixed in
  specs/protocol.schema.json; semantically inert. All other 79 definitions compile.
- **`#/$defs/Intent` has no free-text prompt field.** It is `taskIds`, `requirementIds`,
  `contractIds`, `plannedPaths`, `summary`, `expectedSpecRevision`, `expectedIntentRevision`,
  all required. Product rule R01 in practice: the native agent resolves the prompt, only
  approved IDs cross the wire.
- **ajv and ajv-formats are CommonJS.** Under `moduleResolution: nodenext` the default
  import types as the namespace. Read `.default` — correct at runtime AND in types, because
  ajv sets both `module.exports = Ajv2020` and `exports.default = Ajv2020`.
- **JS `Array.sort()` is UTF-16 code-unit order; Python sorts by code point.** They disagree
  for astral characters vs U+E000..U+FFFF. canonical.ts sorts by code point. Proven against
  python3 in packages/contracts/test/parity.test.ts.
- **RESOLVED: `scripts/validate_pack.py` node_modules complaint.** The coordinator agreed
  and supplied `34048787` on `coordination/publish-foundation`. Cherry-picked as `ad7a348`.
  It CONFLICTED, because the fix's parent (the six-session launch `c525557`) also rewrote
  the adjacent machineGroup line. Resolved by keeping THIS branch's machineGroup line and
  taking only the node_modules exclusion: my STATE.json has five agents and no `aditya-2`
  key, so the six-session variant would raise KeyError here. Re-verified with a negative
  control: an unguided source directory still fails.
- Fastify 5.12 deprecated the top-level `disableRequestLogging`; its default request log is
  method/url/status/duration/reqId and never the body, which already satisfies
  docs/SECURITY.md, so the option was dropped rather than replaced.
- `specs/openapi.json` documents no HTTP status for NOT_FOUND, CAPABILITY_MISSING,
  SETUP_REQUIRED, OFFLINE or INTERNAL. Mapping lives in apps/server/src/errors.ts and is
  raised as a contract request; openapi.json was deliberately NOT edited.

## Decisions taken (mine, within ownership)
- Schemas are read from `../../specs` at runtime by relative URL rather than copied into
  the package, so specs/ stays the single source of truth. src/ and dist/ are at equal
  depth, so one path serves both.
- Types are generated from the schema and committed; a drift test regenerates and compares.
  Verified the drift test actually fails when the file is tampered with.
- Migrations are ordered forward-only .sql files with recorded checksums, applied in one
  transaction under an advisory lock. Append-only; editing an applied file is refused.
- `format:check` covers TypeScript/JSON/YAML source only. Running prettier over the whole
  repo would have reformatted 98 foundation prose files owned by others.
- Only `0001_projects.sql` ships. The rest of docs/DATA-MODEL.md is FND-02 and must arrive
  as new files, never as edits to 0001.

## Current work / blockers
No blockers. The database gate ran for real: Docker and PostgreSQL were both available, so
migrations and readiness were verified against a dedicated empty database rather than
reported not_run.

Local dev database left running: `docker compose -p cc-aditya --env-file infra/.env
-f infra/compose.yaml`, port 127.0.0.1:5433, databases `cocurrent`, `cocurrent_test`,
`cocurrent_cli`. `infra/.env` exists locally, is gitignored, and holds a throwaway local
password. Stop with `... down` when finished.

## FIX-01 corrections (coordinator review of e4e289c3)
Four real defects, all reproduced with a failing test before the fix, all now passing under
the coordinator's own unmodified diagnostic:
- F1: the Fastify global error handler hardcoded `operation: "doctor"`, so a malformed or
  oversized body to /v1/operations/define produced an envelope that failed my OWN
  `validateOperationResult('define', ...)`. Fixed by recovering the operation from trusted
  route context (params, then the request path) - never from the unreadable body. The
  framework's 4xx status is now preserved instead of flattened to 400, so 413/415 survive.
- F2: readiness compared only the highest version, so an edited already-applied migration
  still read ready:true while `pnpm migrate` refused the same schema - two entry points
  disagreeing about whether the schema was usable. Now validates the full ordered history.
  Also, `readAppliedMigrations` ran CREATE TABLE and readiness called it, so the probe
  mutated what it inspected; ledger creation split into `ensureMigrationLedger`, and
  `migrationLedgerExists` uses to_regclass so the probe is genuinely read-only.
- F3: append-only was not enforced. Checksums were only compared for files still on disk
  and any version missing from the ledger was applied, so an emptied migrations directory
  looked like "nothing pending" and `0000_backfill.sql` ran retroactively after 0001.
  `validateHistory` now requires the ledger to be an exact PREFIX of ordered source
  migrations by version+filename+checksum. Prefix comparison is what catches all three
  corruptions at once; a version map cannot.
- F4: `Array.prototype.map` skips holes, so `canonicalJson(Array(1))` encoded as `[]` and
  hashed equal to the empty array. Holes now rejected by index.

## Snapshot contract answers (coordinator clarification 01) - I was wrong twice
- The manifest pre-image was NEVER unspecified: docs/SNAPSHOTS.md:13 already said hash the
  whole manifest with only `manifestHash` omitted. I raised it as an open question without
  finding the existing rule. Now implemented once in packages/contracts/src/snapshot.ts and
  exported with `SNAPSHOT_FIXTURE`
  (digest 67992f9cb5059ba094319a3e006cc477f73a9273bdcecf03fa06b734a83d93b2).
- I proposed rejecting every duplicate sequence with 409. That CONTRADICTS
  docs/SNAPSHOTS.md:16, which requires an identical retry to be idempotent.
- I claimed an epoch change resets the sequence. It does not: the sequence stays monotonic
  across epochs for a session's lifetime, or numbers get reused under the per-session rule.
- Sequences are strictly increasing with GAPS ALLOWED (N then N+2 is valid).
- Lesson: search the existing docs for the answer before escalating something as an open
  contract question.

## Evidence status/exit semantics (af75b530) — bounded task from Coordinator 1
Authority doc: `/Users/adityarohilla/Documents/cocurrent live/handoff/reviews/analysis-evidence-adoption-decision-01.md`.
Reported bug: `superseded` evidence earned FULL acceptanceCoverage. Probing neighbours found
SIX more divergences (cancelled/checking/incomplete observations rejected outright;
pre-execution not_run rows refused; failed+null refused outright; passed concealing an
excluded participant accepted).
ROOT CAUSE worth remembering: I had treated status as a CONSISTENCY question. A record that
merely fails to contradict itself is not ELIGIBLE evidence. Coverage now gates authority
itself instead of relying on a later caller.
Groups (derived over the wire enum, NO public enum added):
- PRE_EXECUTION queued/assembling/conflict/setup_required — not_run/null rows or empty only
- NON_AUTHORITATIVE checking/cancelled/superseded — observations retained, earn NOTHING
- COVERAGE_LIMITED incomplete — real subset observations at limited authority
- AUTHORITATIVE passed/failed — current coverage
`passed` needs actual exit 0 for every approved check AND no concealed excluded participant.
`failed`+null exit ONLY with minimal internal `termination` metadata ({kind,detail}); that is
the ONLY thing separating it from never-started not_run/null. Never invent exit 137.
Removed exports NO_EXECUTION_STATES / NON_TERMINAL_STATES (their membership contradicted policy).

## S1/S2 + exclusion follow-up (9b48d80, 7165fb65)
S1: the `termination` record I added had a TYPE and NO RUNTIME VALIDATION. null/{}/bad kind/
100KB detail/extra fields all returned []. exitCode 'oops'/1.25/-3/NaN/true accepted; result
'PASSED' accepted; a null row threw TypeError. checkOutcomeProblems now takes `unknown`:
exact result enum, exit null or NON-NEGATIVE SAFE INTEGER with no coercion, termination
{kind,detail} only with detail bounded at 1024 UTF-8 BYTES (not code units). Status rules now
return early after shape failure — never draw conclusions from rows you could not read.
LESSON: a type annotation on a serialization boundary validates nothing.
S2 (coordinator decision, my earlier argument WITHDRAWN): covered = AUTHORITATIVE only.
incomplete -> authority 'limited', covered [], real successes in observedPassedAcceptanceIds.
uncovered computed from authoritative covered so observed-only criteria are NOT hidden.
I had claimed retaining covered was needed to preserve failures — wrong, they live in
evidence.checks and were never at risk.
FOLLOW-UP: a `failed` label proves a check failed, NOT that the selection was complete.
`coverageAuthority(status)` is STATUS CLASSIFICATION ONLY; new `evidenceAuthority(evidence)`
is whole-evidence eligibility. failed + expected-participant exclusions -> 'limited'.
passed + exclusions stays INCONSISTENT. Complete failed keeps scoped coverage. Never infer
completeness beyond declared exclusions — that is a server selection/provenance prerequisite.

## RESOLVED (was an open question in report 06)
ANSWERED by Coordinator 1: covered means authoritative coverage only. incomplete -> covered []
with observedPassedAcceptanceIds separate. Implemented; no question outstanding.

## FND-01-05: the two remaining F5/F6 defects (d69a8d86)
Both reproduced with the coordinator's script before fixing. The lesson in both: I had written
a check that LOOKED like enforcement but validated a value the caller also supplied.
- F5 remaining: `executionEvidenceProblems`/`acceptanceCoverage` took an `ApprovedCheckMapping`
  and compared only its `checkProfileDigest` STRING. The caller supplied content AND string, so
  a cloned mapping with rewritten acceptanceIds and an untouched digest returned [] and covered
  'acc.never-approved'. My revision-2 claim that this was impossible was FALSE.
  Fix: the consuming APIs now take the approved `CheckProfile` and RECOMPUTE its digest, so
  altered content cannot keep the job's digest. `approvedProfileProblems` re-validates shape at
  runtime and refuses an old-style raw mapping (`NOT_AN_APPROVED_PROFILE`).
  `approvedMappingFromProfile` survives as a DERIVATION HELPER only, never authority.
  Coverage is now explicitly PROFILE-SCOPED; pass `allRequiredAcceptanceIds` for a
  project-scoped result whose `unmapped` keeps criteria the profile never maps visible.
- F6 remaining: `ExistingFailure` held the old candidateDigest but no resolved selection, and
  the decision never used it — only `excludedSessions` arrays were compared. A two-participant
  failure was cleared by a ONE-participant pass with both arrays empty. My old test only
  relabelled an exclusion; it never removed a selected participant.
  Fix: `decideFailureClearing` now requires `ResolvedFailureSelection` bound to
  `existingFailure.candidateDigest` and compares actual included session identities.
  `MISSING_FAILURE_SELECTION` / `FAILURE_SELECTION_UNBOUND` / `PARTICIPANTS_DROPPED`.
  Compare SESSION IDENTITIES, never snapshot hashes: a repaired source is EXPECTED to hash
  differently, so requiring equality would make any fix unable to clear anything. Supersets OK.

## Agreed owner boundaries (recorded, server not implemented)
- Per-session intent currency is SERVER-owned, checked when selecting each persisted snapshot
  against that session's current intent. The runner never invents one global intentRevision.
- Attempt ordinals are SERVER-assigned, monotonic per project, allocated in the
  attempt-creation transaction BEFORE dispatch; on result application the persisted attempt,
  current ordering and failure data resolve atomically so a stale read cannot clear a newer
  observation. No wall clock, no runner-supplied ordinal.
- Context `buildContext` signature stays an OWNER-REVIEW GATE with Aayush. Meanwhile do NOT
  stamp a revision on old text; `toWireContextBundle` refuses the mismatch.

## Milestone 2 correction (ce4a4a14) — F5-F8, all reproduced before fixing
- F5: coverage trusted whatever acceptance IDs a report echoed. Now derived from an
  `ApprovedCheckMapping` built FROM the approved profile (digest computed over the same
  content, so an unrelated mapping cannot accompany a matching string). Reports may narrow,
  never widen. `acceptanceCoverage(evidence, job, mapping)` validates first and returns a
  UNION, so a passed label with exit 1/null earns nothing.
- F6: `mayClearFailure` returned true for evidence its own validator rejected and for a
  different candidate. REMOVED, not commented. `evidenceCurrency` renamed
  `compareSourcePosition` and documented as a PARTIAL relation (blind to epoch/profile/
  image/policy/exclusions; cannot order two attempts of one candidate).
  `decideFailureClearing` is the real gate: validated evidence + current candidate +
  re-proven failed checks + coverage no narrower + no dropped participant + SERVER-ASSIGNED
  attempt ordinal (never a clock). Missing fact => non-clearing with a visible reason.
- F7: `toWireContextBundle` stamped the approved revision onto a stale bundle and accepted a
  cross-project session. Now returns a `WireProjection` union and refuses.
  `DomainContextBundle` regained Aayush's domain results (prerequisiteTaskIds,
  contractBoundaries, renderedBytes, budgetBytes, blockedReasons[].ids). `decideCanStart`
  gained satisfiedPrerequisiteTaskIds, ambiguousTaskIds, scopeEligibility.
- F8: `runnerJobProblems` now takes `unknown` and validates at runtime (annotations are not
  checks), enforces SAFE integers so nothing is accepted that canonical hashing later
  refuses, rejects a manifest hash shared by two sessions (Candidate.uniqueItems), and
  rejects unknown/unresolved imageIdentityKind. `snapshotAgreesWithJob` compares
  specRevision; `snapshotSelectionProblems` proves the WHOLE selection (a per-snapshot
  predicate cannot notice a MISSING snapshot).

## Two claims of mine that were WRONG and are corrected
- A revert does NOT reproduce an earlier manifest hash, and identical files in two sessions
  do NOT collide: the manifest pre-image already contains sessionId and sequence.
- A registry INDEX digest is immutable; it merely needs platform resolution. I had called it
  mutable. Pilot policy pins a resolved per-platform registry manifest. `docker image ls
  --digests` shows the repository digest separately from IMAGE ID; they differ.

## Coordinator decisions recorded this round
RunnerJob stays INTERNAL (still needs runtime validation across a queue/process boundary).
Attempts stay internal, separate from candidate identity. Public image-schema tightening
stays a coordinated migration proposal, so check-profile.schema.json and
Candidate.runnerImageDigest keep minLength:1 — the INTERNAL validator, not the public schema,
enforces immutable identity today. Preserve public Finding fields and snapshot omission policy.

## Peer facts (read-only via refs/remotes/peer-review/*, no merge)
Context accepted 89df9bad (impl 6c4e17d); Aayush's LATER impact checkpoint has separate
corrections pending, so 6c4e17d remains the accepted context. Analysis accepted c8cf2db (impl
2371c6c), earlier 9542388e also accepted, and his I1 correction is now accepted at d23fc9cf /
4c1ee857 (he is preparing isolated trusted-check fixtures). NEITHER has adopted my provisional
interfaces. his `verificationEligibility` / `evidenceProblems` / `evidenceCurrency` safeguards
are MORE complete than mine — adoption plan revision 1 wrongly told him to replace them, now
withdrawn. Aditya 3 executes the companion assignment on the EXISTING agent/aditya-jee/w0
identity; do NOT add an aditya-3 enum entry.

## Two coordinators (from the milestone 2 dispatch)
Coordinator 1 owns MY review, shared contracts, Aayush and Priyanshu. Coordinator 2 owns
Aditya Jee, Aditya 2 and Satyam. Route shared decisions through Coordinator 1. A peer's
proposal is NOT an approved contract.

## Milestone 2: shared-interface checkpoint (6889480d)
New in packages/contracts, all PROVISIONAL and all pure (no I/O, clock or database):
- `boundaries.ts` — ApprovedSpecRef vs ProposalRef (rejects baseRevision-as-approved);
  DomainContextBundle -> wire via toWireContextBundle (server supplies projectId/sessionId/
  intentRevision/eventCursor); decideCanStart (blocked===false is necessary NOT sufficient).
- `runnerjob.ts` — RunnerJob (answers aditya-2 J1-J4), candidate identity ordered by SESSION
  ID not bare hash, checkProfileDigest (commands/argv order-preserving, acceptanceIds sorted),
  image identity ^sha256:[a-f0-9]{64}$ and registry-index refused.
- `evidence.ts` — a label is not a result; state legality; attempt vs candidate identity;
  freshness by (specRevision, sequence) with `incomparable` as a real answer, never a clock.
- `fixtures.ts` — LITERAL golden vectors computed in Python first, then asserted from TS.

Key numbers to keep: candidate digest
`3fdc3774fb647eb0ecbfff056b5c65e6353f74861258c6e74860cebcdd2ab51a`; profile digest
`7e1e4caf62adb463ec78be2a7fef1105a654f0916a9f69d45eb1f26c45e57d49`; snapshot manifest digest
`67992f9cb5059ba094319a3e006cc477f73a9273bdcecf03fa06b734a83d93b2`.

Also: added launch-v0.2.1's `aditya-2` AgentReport identity (enum now matches that tag
exactly, verified by comparison), regenerated types, validated all six identities. Documented
the EXISTING errors.ts status mapping in specs/openapi.json including parser 400/413/415 —
recording behaviour, not changing statuses. apps/server/src was NOT modified.

## Aayush SHAs named in the dispatch are ABSENT from this object store
`155cb5aa24aeeffd556b08dd55da27ef409a5536` and `1654d4f22837f82f92678e88ed87bc51315f192d`
both fail `git cat-file -t`. Reconciled against `review-source/aayush-w0` at `5fc7674`
(implementation `0abedd3`) instead and said so in the report. Priyanshu's `9b40d1ed`/`fc736721`
and the runner's `5fb5a7ec`/`4ede1e39` ARE present and were read.

## Baseline drift observed at end of session (inspected read-only, changed nothing)
Main moved 460da925 -> c525557 during this session; my base is an ancestor, so it is a
fast-forward. A SIXTH agent `aditya-2` now owns apps/runner (RUN-01); Priyanshu keeps
packages/analysis and moves to ANA-01; the AgentReport agent enum gained "aditya-2".
agent/aditya-jee/w0 is at 2026da1 with two CMP-01 commits. New worktrees cocurrent-aditya-2
and cocurrent-publish exist. FND-01 ownedPaths are UNCHANGED on the new main.
c525557 also touched specs/protocol.schema.json (agent enum) and docs/OPERATIONS.md, both of
which I edited, but in disjoint hunks: `git merge-tree` reports zero conflicts.
Do NOT rebase or merge without an explicit coordinator instruction.

## Outstanding assumptions needing review
1. RESOLVED by clarification 01 (manifest pre-image and sequence rules). See above.
2. STILL OPEN: `specs/openapi.json` documents no HTTP status for NOT_FOUND,
   CAPABILITY_MISSING, SETUP_REQUIRED, OFFLINE or INTERNAL. Mapping lives in
   apps/server/src/errors.ts; openapi.json deliberately NOT edited.
3. All shared interfaces remain PROVISIONAL. Satyam, Priyanshu, Aayush and Aditya 2 have
   reviewed nothing. Never present those reviews as done, and never claim interface freeze.
4. Milestone 2 open product choices, isolated in the report rather than decided: image
   identity kind (recommend registry-manifest per platform; this also decides whether
   check-profile.schema.json and Candidate.runnerImageDigest tighten from minLength:1 to the
   digest pattern -- I did NOT tighten either, it is a wire change needing owner review);
   whether RunnerJob becomes a wire object (recommend keeping it internal for the pilot);
   whether Candidate needs a visible attempt identity (not proposed).
5. Aditya Jee's `limitations` / deletion-mode requests are RECORDED, NOT ADOPTED. They need
   a complete contract proposal (reason enum, path validation, canonical ordering,
   eligibility) with schema, examples, generated types and consumers migrated together plus
   the designated lead's approval. Do not mix a limitations wire format into a fix.

## Next action
DEMO PATH RUNNING at 2976770c9ae47cd35779420b89ccc60a34c4280e (was 5dea715).
CONTEXT IS AUTHORIZED, not just built: readContext runs the shared decideCanStart over the real
bundle + runtime approvedRef + server-resolved eligibility. Payload is FLAT (bundle spread FIRST so
a spoofed canStart cannot win), plus projectId/sessionId/taskId/canStart/reasons/verificationState.
New optional callbacks: getContextEligibility (= CanStartInputs minus bundle/approved; TRUSTED
BOOTSTRAP ONLY, never from HTTP) and onContextReady (awaited only after canStart===true; throwing
it refuses the request). Eligibility re-evaluated per request, never cached.
KNOWN MISMATCH: built adapter demo-client passes the WHOLE body to decodeDemoContext, which needs
the fields on `context`. decodeDemoContext(body.context) already accepts. Awaiting C1's call. apps/server/src/demo-runtime.ts
+ demo-server.ts + demo-cli.ts, migration 0004 (session_snapshots, attempt_results). Exact API in
coordination/reports/aditya/DEMO-API.md. Launch:
COCURRENT_DEMO_CONFIG=… COCURRENT_DATABASE_URL=… node apps/server/dist/demo-cli.js

ALL peer capabilities are INJECTED by module path from the config — no peer import, no peer branch
write. Missing runner = SETUP_REQUIRED; missing context helper = CAPABILITY_MISSING 501. NEVER add
a stub runner. Loopback 127.0.0.1 + Bearer token from a 0600 file; never print the token.

BLOCKED ON: C2 runDemoCandidate module path + image digest; Aayush resolveDemoContext; Priyanshu
projectDemoStatus; C1 baseline B + approved digests.

DEMO INVARIANTS (C1 found four defects here; do not regress): runner snapshots come from the
DISPATCHED job.participants matched on (sessionId,sequence,manifestHash), NEVER latestSelection.
Result sourcePosition comes from its own job; currentIdentity is the ACTUAL current attempt with
ordinal + latest source, or null. historical = attempt mismatch OR source mismatch. runCurrent
serializes on one chain and skips terminal attempts. recordResult refuses contradictory duplicates
and emits only the PERSISTED result. Context bridge returns an ENVELOPE — unwrap, never spread.
startDemoServer forces 127.0.0.1; token file must be a regular owner 0600 file, never a symlink.

GOTCHA: `sequence` is inside the manifest pre-image, so identical files at a new sequence hash
differently — the (project,session,manifest_hash) unique index is unreachable via ingestSnapshot.
Never run prettier over docs/**; those are not mine.

Previously: FND-01-12 (D1). (D1 correction, tested implementation c0c8882f).
`readCurrentDispatch` is ONE joined statement and must stay that way — pending eligibility,
current-attempt identity and the job come from a single snapshot. Splitting it was D1; a test
counts the statements. `PreparedDispatch` carries `pending` alongside `current`, both from the
same row.

SCHEMA PRECISION (I had overstated this): the PK stops a SECOND job row; CHECK (job_digest =
candidate_digest) compares two COLUMNS and never hashes the JSONB; no-UPDATE is an APPLICATION
restriction, not database immutability. The payload-integrity check is recomputing candidateDigest
on read.

TEST GOTCHAS: `Object.assign(fn, pool)` does not copy `query` (it is on the prototype). A failing
statement inside a transaction poisons the pooled client and can fail unrelated tests.

Worker implementation deliberately NOT started.

Previously: FND-01-11. (durable dispatch preparation, tested implementation
0be8c3e9). Migration 0003_runner_jobs.sql adds `runner_jobs` + `pending_dispatches`; 0001 and 0002
untouched. ONE ALLOCATOR: `allocateWithin(pool, request, hook?)` runs the hook inside the
allocating transaction; `allocateAttempt` is that with no hook. Never copy the allocator.
Replay identity is candidateDigest(job) — the allocator hashes the normalized job, so no second
hash exists. `pending_dispatches` has NO status column and is not a queue; currentness is derived
from the cursor pointer. Reads RECOMPUTE candidateDigest from the stored JSONB, so an in-place
payload edit is refused with JOB_IDENTITY_MISMATCH.

GOTCHAS: `policyVersion` is pinned to "0.2.0", so it cannot be a differing-job fixture. Unexpected
database errors PROPAGATE; only unique and FK violations are translated. Never assert equality on
the whole migration list — compare a prefix (I have now had to fix this in four files).

Previously: FND-01-10. (persistent attempt ordering, tested implementation
258536d9). Migration 0002_attempts.sql adds `attempts` + `project_attempt_cursor`; 0001 is
untouched and its checksum 84f02c39... is pinned by a test. apps/server/src/attempts.ts is
INTERNAL: not re-exported, not wired to a route, and every operation still answers
CAPABILITY_MISSING. Ordinals are per-project, monotonic for COMMITTED allocations only, gaps
harmless. Retry (new request id) allocates; redelivery (same request id + same input) replays;
same id + different input is REQUEST_ID_REUSED.

DB TEST HARNESS: integration files share ONE database and several reset the schema, so they now
run with fileParallelism:false and each suite resets in beforeAll. Never hard-code a migration
list in a test — derive from readMigrations(). node-postgres returns BIGINT as a STRING.

Previously: FND-01-09. (C1 matcher boundary correction, tested implementation
4c165122). DECIDED BY COORDINATOR 1, do not reopen: a current COMPLETE failed candidate MAY clear
a specific fully re-proven old failure while an unrelated failure remains, keeping the stronger
acceptance/participant/attempt gates. The removed duplicate-set check stays removed; do not
restore unreachable code. The .prettierignore entry is narrow and accepted.

MATCHER BOUNDARY: matchFailureClearances validates its WHOLE input and returns typed problems
before dereferencing any row or computing any digest or decision. A refused result carries NO
records and NO approved array — branch on ok first. Case rows are walked by index with
Object.hasOwn because forEach/map/every/filter all SKIP holes.

Previously: FND-01-08. Graph content identity and per-persisted-failure
clearance are now BUILT and self-checked (tested implementation 9793e39e; adb23fe1 adds docs
only). ONE open decision is flagged in the report with a proposed answer: whether a COMPLETE
failed candidate may clear a fully re-proven prior failure. I implemented it as the dispatch and
the evidence adoption decision state, gated by ACCEPTANCE_NOT_FULLY_REPROVEN; the safest revert
is to restore the passed-only status gate and keep the acceptance gate.

Graph vectors are LITERALS in src/fixtures.ts: impact-base 7331/ad12f39c, populated 6771/103a4a3e,
UTF-16 misordering control 1d1c3543 at the SAME 6771 bytes. test/graph_hash.py is the independent
Python expression and must never be rewritten to call the TypeScript helper. The two graph JSON
fixtures are byte-identical copies of 87c0c047 with sha256 in PROVENANCE.md and are
prettier-ignored; do not reformat them. Aayush's graph-hash-reference.ts stays his and stays
test-only. Compact memory before the next task if needed.
Previously: review of FND-01-06 and the next bounded task. Per-failure clearance and
graph hashing are queued as LATER assignments. Coordinator 1 sends tasks directly; act on them
without waiting for a human question.
Previously: acceptance of FND-01-05 before any consumer adopts the checkpoint.
Auth/session skeleton is the next separate FND-01 step; FND-02 stays blocked on full
foundation acceptance. Do NOT merge main or another agent's code. On resume, re-verify
branch/HEAD/status against STATUS.json first.

Local dev database container is still running and was NOT reset; the correction created its
own disposable databases (cc_fix01_*, cc_fix01f_*) and the coordinator diagnostic creates
cc_review_*. None were deleted; no volume deletion is authorized.
