# Aditya checkpoint journal

Append dated checkpoints with ticket, source commit, actual evidence, decisions and next step. No work has started. Do not append to another agent's journal.

## 2026-09-06 — FND-01 first milestone: bootstrap and server boundary

Base `460da9252808ad564384b509b48eef2218b08c5c`, branch `agent/aditya/w0`, worktree
verified clean before any edit (git status empty, all three worktrees at base).

Delivered: pnpm/Node 24 workspace with exact pinned versions and lockfile;
`@cocurrent/contracts` (Ajv validators + generated types + canonical hashing);
`@cocurrent/server` (health/readiness split, operation boundary, migration harness);
`infra/compose.yaml` for an isolated per-worktree PostgreSQL. Directory guides rewritten
for the three directories that now hold source. docs/ENGINEERING, BOOTSTRAP and OPERATIONS
updated with what actually runs.

Commands run and their exits are in coordination/reports/aditya/FND-01-01-report.json.
Headline: clean install, build, typecheck, lint, format:check all pass; 95 offline tests
pass; the database gate ran for real against an empty PostgreSQL 17.6 (11 integration
tests) rather than being reported not_run. Planning checks pass, with one pre-existing
script defect noted below.

Findings, all verified rather than assumed:
- Ajv strict mode rejected `AgentReport` because `minItems` sat next to no `type`. One-line
  semantically inert fix to specs/protocol.schema.json. It was the only such defect in 80
  definitions.
- `scripts/validate_pack.py` now fails on every worktree that has run `pnpm install`,
  because it demands an AGENTS.md in `node_modules`. Proved it passes with 0 errors when
  node_modules is absent. scripts/ is coordinator-owned, so it is reported, not fixed.
- `Intent` carries no free-text prompt. Locked that with a test.
- JS/Python key-sort divergence on astral characters; canonical.ts sorts by code point and
  a python3 parity test proves the encoding byte-for-byte.

Deliberately not done: FND-02 state transitions, credential verification, README.md (not in
the editable paths), openapi.json status codes (raised as a contract request instead).

Next: wait for coordinator review. Do not start W1.

## 2026-09-06 — FND-01 milestone 1 correction (FIX-01)

Resumed at `41e2059`, branch clean, HEAD matching the dispatch's expected continuation.
Verdict on `e4e289c3` was FIX: four defects. Implementation commit `e28398ea`.

Consumed coordinator commit `34048787` (validator node_modules exclusion) by cherry-pick as
`ad7a348`. It conflicted: the fix's parent is the six-session launch revision, which also
rewrote the adjacent machineGroup line. Kept this branch's machineGroup line and took only
the node_modules exclusion — importing the six-session variant would have raised KeyError
here, since this tree's STATE.json has five agents and no aditya-2. Re-verified with the
same negative control the coordinator used: an unguided source directory still fails.

Each defect got a failing test before its fix:
- F1: error handler hardcoded "doctor"; malformed/oversized bodies to /v1/operations/define
  failed my own validateOperationResult. Operation now recovered from trusted route context;
  framework 4xx preserved so 413/415 survive rather than flattening to 400.
- F2: readiness compared only the highest version, so drift read ready:true while the
  migration command refused the same schema. Now validates full ordered history. Separately,
  the probe was running CREATE TABLE via readAppliedMigrations; split into
  ensureMigrationLedger + a to_regclass existence check so probing never mutates.
- F3: append-only unenforced — an emptied migrations directory and a retroactive
  0000_backfill.sql both succeeded. validateHistory now requires the ledger to be an exact
  prefix of ordered source migrations. Prefix comparison catches removal, rename, reorder
  and back-fill together; a version map cannot.
- F4: Array.map skips holes, so canonicalJson(Array(1)) hashed equal to []. Holes rejected.

Snapshot contract: I had raised the manifest pre-image as an open question, but
docs/SNAPSHOTS.md:13 already defined it, and my "reject every duplicate sequence" proposal
contradicted docs/SNAPSHOTS.md:16. Both corrected. Added the shared implementation and
SNAPSHOT_FIXTURE (digest 67992f9c…) with a non-BMP vs BMP ordering control and a Python
parity check, and folded the clarified rules into docs/SNAPSHOTS.md and docs/CONTRACTS.md.
Lesson recorded in memory: search the existing docs before escalating an open question.

Evidence: build/typecheck/lint/format:check exit 0; 121 offline tests; 22 integration tests
against a NEWLY created disposable database (the dev database was not reset); the unmodified
coordinator diagnostic now passes all six expectations. Planning pack/graph/schema checks
pass, the pack validator now cleanly.

Not done, by dispatch: FND-02, authentication, snapshot admission, new data-model tables,
root README. Aditya Jee's limitations/deletion-mode requests recorded, not adopted.

Next: wait for coordinator acceptance. Do not start FND-02.

## 2026-09-06 — FND-01 milestone 2: shared-interface checkpoint

Resumed at `fc7e300`, clean, matching the dispatch. Milestone 1 accepted (F1-F4 closed).
Implementation commit `6889480d`. `apps/server/src` deliberately untouched.

Published the internal boundaries as types plus pure runtime checks in packages/contracts,
so four packages stop maintaining local approximations. The three separations are the whole
point, because each conflation yields a confident wrong answer rather than a compile error:
approved revision vs proposal baseRevision; bundle `blocked` vs server `canStart`;
server-resolved RunnerJob vs participant-declared Snapshot.

Golden vectors are LITERALS computed in Python first and then asserted from TypeScript. A
fixture whose expected value is produced by the helper under test cannot fail — it only
proves the helper agrees with itself. The candidate vector uses aditya-2's requested
session.api/f000… + session.ui/0000… pair so session order and bare-hash order genuinely
disagree; his `candidate.mjs` sorts bare hashes and will differ, which is now detectable
rather than a coincidence waiting to break.

Answered aditya-2's J1-J4 as proposals. Deliberately did NOT tighten
`check-profile.schema.json` or `Candidate.runnerImageDigest` from `minLength: 1` to the digest
pattern: that is a wire change affecting him and Priyanshu and needs owner review. Isolated it
as an open choice with options instead.

Added launch-v0.2.1's `aditya-2` AgentReport identity (enum verified equal to that tag),
regenerated types, validated all six identities. Documented the EXISTING errors.ts status
mapping in openapi.json including parser 400/413/415 — recording behaviour, changing nothing.

Discrepancy reported rather than guessed: the two Aayush SHAs the dispatch names
(`155cb5aa…`, `1654d4f2…`) are absent from this object store; `git cat-file -t` fails for
both. Reconciled against `review-source/aayush-w0` at `5fc7674` instead and said so.
Priyanshu's and the runner's named SHAs were present and were read read-only.

Evidence: frozen-lockfile install, build, typecheck, lint, format:check all exit 0; 205
offline tests (168 contracts + 37 server, up from 121); 22 integration tests against a NEWLY
created disposable database; unmodified coordinator diagnostic still 6/6, so F1-F4 regressions
are retained. Planning pack/graph/schema checks pass.

Next: Coordinator 1 acceptance before any consumer adopts. FND-02 still blocked.

## 2026-09-06 — FND-01 milestone 2 correction (F5-F8)

Resumed at 46834de, clean. Implementation ce4a4a14. Reproduced all four defects with the
coordinator's own inputs BEFORE fixing, and re-ran the same script after.

The through-line in F5 and F6 is the same mistake twice: I let a self-reported label stand in
for an authority. Coverage trusted the acceptance IDs a runner echoed rather than the approved
profile, and clearing trusted `status === 'passed'` plus a source position rather than the
validation I had already written two functions away. `mayClearFailure` returned true for
evidence `executionEvidenceProblems` rejected in the same breath — a helper that contradicted
its own module. Removed it rather than commenting it.

F7 was the same shape in the other direction: the mapper produced a current-looking wire
object out of stale content, which is worse than refusing because everything downstream reads
healthy. Now a union that refuses.

F8 was under-validation of a boundary I had described as internal. Internal is not
validation-free once a queue or process sits in the middle; a TypeScript annotation checks
nothing at runtime. Also fixed the accepted-but-wrong direction: I had been accepting
sequences that canonical hashing would later refuse.

Corrected two of my own false claims, both of which I had propagated into docs and a report:
a revert does not reproduce an earlier manifest hash (the pre-image contains sessionId and
sequence), and a registry index digest is immutable rather than mutable — it just needs
platform resolution.

Withdrew adoption-plan advice to Priyanshu. His verificationEligibility/evidenceProblems are
more complete than my helpers in the overlapping area; revision 1 told him to replace them,
which was wrong. decideFailureClearing supplies the attempt/coverage identity his input
explicitly says it lacks, as a layer above his check, not a replacement.

Evidence: frozen install, build, typecheck, lint, format:check exit 0; 228 offline tests (191
contracts + 37 server, up from 205); unmodified coordinator diagnostic passes its three non-DB
checks. No new DB run — apps/server/src, migrations, infra and the lockfile are byte-identical
to the accepted correction, so the accepted 22 DB checks stand.

Next: Coordinator 1 acceptance. No adoption, no auth/session, no FND-02.

## 2026-09-06 — FND-01-05: the last two coverage boundaries

Resumed at a61579b, clean. Implementation d69a8d86. F7/F8 accepted as closed and preserved.

Both remaining defects were the same error, and it is worth naming precisely: I wrote checks
that LOOKED like enforcement while validating a value the caller also supplied.

F5 compared a mapping's `checkProfileDigest` STRING against the job. The caller supplied both
the mapping content and that string, so a clone with rewritten acceptanceIds and an untouched
digest sailed through and covered an invented criterion. Revision 2 of my adoption plan
asserted this was impossible; it was false, and I have said so there rather than quietly
editing it. The fix is to take the approved profile and recompute its digest from its own
content, so content and identity cannot be decoupled by the caller.

F6 stored the failing candidate's digest and never used it. Only excluded-session arrays were
compared, which say nothing about the universe: a candidate can carry no exclusions and simply
select fewer participants. A two-participant failure was cleared by a one-participant pass. My
own test had relabelled an exclusion rather than actually removing a participant, which is why
it passed — a test that did not test the thing it claimed.

One judgement worth keeping: containment compares SESSION IDENTITIES, not snapshot hashes. A
repaired source is expected to hash differently, so requiring hash equality would have made it
impossible for any fix to ever clear anything. Supersets are accepted.

Also made coverage scope explicit. An empty `uncovered` from a profile-scoped result means
only that the profile's own criteria were covered; the approved graph can require criteria the
profile never mentions. Callers now opt into a project-scoped answer and get those gaps back in
`unmapped`, so nobody reports a clean project from a thin profile.

Evidence: frozen install, build, typecheck, lint, format:check exit 0; 238 offline tests (201
contracts + 37 server, up from 228); unmodified diagnostic passes its three non-DB checks;
planning pack/graph/schema pass. No new DB run — server, migrations, infra and lockfile are
byte-identical to accepted e28398ea.

Next: Coordinator 1 acceptance. No adoption, no auth/session, no FND-02.

## 2026-09-06 — evidence status/exit semantics (bounded task, Coordinator 1)

Resumed at c3fe40d, clean. Implementation af75b530. Authority: the coordinator's analysis
evidence adoption decision v1; implemented its status/exit part only.

Reproduced the reported bug first — `superseded` evidence earned full coverage — then probed
the neighbouring states rather than fixing just that one line, and found six further
divergences from the decided policy in the same area. Worth the extra ten minutes: five of the
six were the opposite error (rejecting observations the policy explicitly permits), so a
narrow fix would have left the module wrong in both directions.

The root cause is the one to remember: I had been treating status as a CONSISTENCY question.
A record that merely fails to contradict itself is not eligible evidence. Coverage now gates
authority itself rather than relying on some later caller to refuse — which is precisely what
the decision asked for.

Termination metadata is deliberately minimal. Both an interrupted execution and a
never-started check report exitCode null; without a record separating them, the only
alternatives were inventing an exit code (which asserts an observation the runner never made)
or refusing legitimate interrupted failures. Neither is acceptable, so the metadata exists
purely to make the distinction representable.

Four existing tests asserted the pre-policy behaviour. Updated them rather than leaving green
tests defending a decision that had been overruled.

Evidence: frozen install, build, typecheck, lint, format:check exit 0; 266 offline tests (229
contracts + 37 server, up from 238); unmodified diagnostic passes its three non-DB checks;
planning/graph/schema pass. F5/F6 probes still refuse and all three literal vectors match. No
DB run — server, migrations, infra and lockfile unchanged.

Raised one honest open question rather than guessing: whether `incomplete` should return its
real covered criteria at 'limited' authority (as implemented) or covered [] like 'none'. Both
satisfy the decision text; the implemented shape is the one a careless consumer could misread.

Next: Coordinator 1's review and the next bounded task.

## 2026-09-06 — evidence boundary validation (S1) and coverage authority (S2 + follow-up)

Resumed at df4d453, clean. Implementation 9b48d80 then 7165fb65, one checkpoint, one report.

S1 is the sharpest lesson so far. I added the `termination` record last round with a
TypeScript annotation and no runtime validation, on a boundary that crosses a serialization
gap from the runner — the exact mistake I had already corrected twice in this package under
different names. A type on a boundary validates nothing. Every negative the coordinator sent
reproduced, plus a raw TypeError on a null row.

While fixing it I also stopped the attempt-level path from evaluating status rules over rows
that failed shape validation. Reporting FAILED_WITHOUT_A_FAILURE because a garbage `result`
string was not "failed" is a conclusion about nonsense, and worse than no conclusion.

Caught one real hazard mid-implementation: Array.isArray on a readonly field widens its
element type to any, which would have silently disabled type checking in the block below it.
Narrowed a separate binding instead.

S2 I got wrong last round and said so plainly in the report. I argued that returning `covered`
for incomplete was needed to avoid losing the failures those observations sat beside. The
failures live in evidence.checks and were never at risk; the argument was reasoning backwards
from a conclusion I liked.

The follow-up case is the same family: a `failed` label proves a check failed, not that the
selection was complete. Authority had been computed from status alone, so a record excluding an
expected participant read as current verification. Split status classification from
whole-evidence eligibility. Deliberately did NOT infer completeness beyond the declared
exclusions — an empty list is the record's claim, and inventing a universe to check it against
would be exactly the kind of fabricated authority this whole module exists to prevent.

Evidence: frozen install, build, typecheck, lint, format:check exit 0; 294 offline tests (257
contracts + 37 server, up from 266); planning/graph/schema pass; unmodified diagnostic passes
its three non-DB checks; F5/F6 probes still refuse and all three vectors match. No DB run.

Next: Coordinator 1's verification. Graph work and per-failure clearance still not started.

## 2026-09-06 — graph content identity, per-failure clearance, adoption revision 4

Three phases in one unattended run. Implementation aa3bf6bd then 9793e39e; adb23fe1 is
documentation only and leaves every source file byte-identical.

Wrote the Python normalizer FIRST, from the decision text, before graphContentPreImage existed
in any callable form. It reproduced 7331/ad12f39c and 6771/103a4a3e on the first run, and the
UTF-16 control 1d1c3543 at the same 6771 bytes. That ordering is the whole point: a fixture
whose expected value comes from the helper under test only proves the helper agrees with itself.
The same-byte-count property is what makes the control good — a length check cannot catch it.

Deleted my own DUPLICATE_SET_ITEM guard after realising the schema's uniqueItems runs first and
makes it unreachable. Writing a check that looks like enforcement but can never fire is the
exact pattern I logged against myself two rounds ago (a check validating a value the caller also
supplies). Said so in the report rather than quietly leaving it in.

THE MUTANT THAT SURVIVED. Sorting the input arrays in place passed all 297 tests. Both my
immutability tests were broken: one snapshotted the shared fixture AFTER earlier tests had
already hashed it, so it compared the damage against itself; the other used Object.freeze, which
is shallow and leaves every nested array writable. Green tests are not evidence — running the
mutants is. Fixed both to load a fresh graph and deep-freeze it. Fourteen mutants total, all
caught after the fix.

Phase 2: extended decideFailureClearing rather than writing a second algorithm. The subtle one
was ACCEPTANCE_NOT_FULLY_REPROVEN. Allowing a `failed` candidate to clear opened a hole that
does not exist for `passed`: acceptanceCoverage credits a criterion as soon as ONE approved
check mapping to it passes, so a criterion mapped by two checks could have cleared a failure
while its other check was failing in the very same evidence. Did not change acceptanceCoverage —
its observed semantics are the coordinator's refinement and correct for reporting. The stronger
requirement belongs in the clearing decision.

Also: ResolvedFailureSelection needed attemptId, because a retry shares candidateDigest. Binding
only the digest looked like binding and was not — same family as the mapping/digest defect.

Evidence: frozen install, build, typecheck, lint, format:check exit 0; 380 offline tests (343
contracts + 37 server, up from 294); planning/graph/schema pass; unmodified diagnostic passes
its three non-DB checks; built-export smoke import from dist; report validated against the real
AgentReport schema; three unrelated golden vectors preserved. No DB run — server, migrations,
infra and lockfile byte-identical to the accepted e28398ea.

One root file touched and flagged: .prettierignore, so Prettier cannot rewrite the byte-identical
peer fixture copies whose sha256 the provenance table pins.

Next: Coordinator 1's review. Open decision flagged with a proposed answer and a named safest
revert.

## 2026-09-06 — C1 found a real one in the matcher boundary

matchFailureClearances({cases:[null]}) threw TypeError instead of returning the typed problem it
had ALREADY COMPUTED. failureClearanceCaseProblems(null) worked correctly the whole time; the
matcher collected its problems, then ran the duplicate-identity scan, and only returned
afterwards. The scan read c.identity?.findingId — optional chaining written on the property after
the one that is null.

Two lessons worth keeping.

Optional chaining guards the property it is written on, not the ones before it. `c.identity?.x`
reads as defensive and is not. The real fix was ordering, not more chaining: validate, RETURN,
then dereference. Once the return moved, the scan needed no chaining at all.

And the reason I did not catch it: my own tests only ever passed malformed rows to
failureClearanceCaseProblems directly, plus ONE malformed row through the matcher — and that one
was `{...caseFor(), identity: undefined}`, an object. Objects survive the scan. Never null. I
tested the validator thoroughly and the path through the validator barely at all.

The sparse-array case is the same shape of blind spot: forEach/map/every/filter all SKIP holes,
so a sparse array validated clean and produced a records array containing a hole with approved
quietly empty — an ok:true that was not a result. canonicalJson already refuses array holes for
exactly this reason and I did not carry the lesson across my own package.

Also fixed in the same boundary: candidateDigest threw on a garbage job before anything validated
it, and compareSourcePosition reads Object.keys(sequences) unguarded. Reused runnerJobProblems and
approvedProfileProblems rather than writing new validators.

Kept the parameter typed as ClearanceMatchInputs and validated as unknown inside, so honest
callers keep compile-time checking and the public signature did not change.

Five mutants, all caught, including one that restores C1's exact bug (8 failures).

Evidence: frozen install, build, typecheck, lint, format exit 0; 401 offline tests (364 contracts
+ 37 server, up from 380); planning/graph/schema pass; report validated against the real
AgentReport schema; all graph and unrelated golden vectors re-verified from dist. No DB run —
server, migrations, infra and lockfile byte-identical to accepted e28398ea.

The complete-failed clearance policy is DECIDED. Do not reopen it.

## 2026-09-06 — attempt ordering, the first slice with real database authority

Built the internal allocator so AttemptOrdering can stop being a value callers invent. Migration
0002 appended; 0001 untouched.

The design point I kept checking myself on: every shortcut here is a JavaScript counter in
disguise. An in-process counter, a Date.now(), a mutex around the allocate function — each looks
correct in a single-process test and is wrong the moment a second server starts. The counter is a
row, concurrent allocations take SELECT ... FOR UPDATE on it, and the attempt insert plus the
pointer move share the transaction. 24 parallel dispatches producing exactly 1..24 is the proof I
wanted, and it is only meaningful because it ran against real PostgreSQL.

One subtlety worth remembering: SELECT ... FOR UPDATE on a row that does not exist locks NOTHING.
Two first-ever allocations for a project would both compute ordinal 1. Hence the INSERT ... ON
CONFLICT DO NOTHING before the lock, purely to give the lock something to hold.

Gaps are real and I made them explicit rather than papering over: a losing replay rolls back the
ordinal it reserved. Monotonic for committed allocations, no contiguity.

TWO HARNESS DEFECTS THE MIGRATION EXPOSED, not caused. Both were latent because 0001 had been the
only migration since the foundation.

First, the integration vitest project ran its FILES concurrently against one shared database while
both suites reset the schema. Twenty of my tests failed with relation "attempts" does not exist
plus a spurious projects_pkey duplicate, and my first instinct was to look for a bug in my
transaction. The bug was that another file dropped the schema underneath it. fileParallelism false,
plus a reset in my own beforeAll so file ORDER cannot matter either.

Second, three migration tests asserted the applied ledger equals ["0001"] and built fixtures named
0002_*. Frozen constants, correct when written, wrong the moment a second migration existed.
Derived them from readMigrations() instead. Lesson recorded in the server guide: never hard-code a
migration list in a test.

Also caught myself reporting a bad probe: my first duplicate-ordinal check was refused by
attempts_pkey rather than the ordinal index, because the throwaway id generator in the probe varied
one hex character. Re-ran it properly. The suite's own test always used newAttemptId().

node-postgres returns BIGINT as a STRING because the range exceeds a double. Parsed and checked
Number.isSafeInteger; the ceiling is also a CHECK in the schema so it survives callers that never
go through this module.

Evidence: frozen install, build, typecheck, lint, format exit 0; 425 offline tests (364 contracts
unchanged + 61 server, up from 37); 52 integration tests against a newly created disposable
database; migration 503 -> 200 -> idempotent; route probe still CAPABILITY_MISSING/NOT_FOUND with
no ok:true anywhere.

Next: a dispatcher that actually calls allocateAttempt, then the apply transaction. Neither started.

## 2026-09-06 — dispatch preparation, and the temptation to copy the allocator

The slice's real design question was where the transaction lives. Allocation already owned one,
and the new work had to be inside it. Copying the allocator into dispatch.ts would have been the
fast path and would have quietly forked the locking and replay rules — two implementations that
review cannot keep in agreement, which is the same failure mode as two canonicalizers. Extracted
allocateWithin(pool, request, hook?) instead and made allocateAttempt call it with no hook. Ran
the 52 existing integration tests BEFORE writing any dispatch code, as the check that the refactor
was behaviour-preserving rather than assuming it.

The nice result: replay identity needed no new concept. The allocator hashes its "input", and the
input here is the normalized job, so the request digest IS candidateDigest(job). "Same request,
different input refuses" became "same request id, different job refuses" for free, and reordered
participants replay rather than conflicting.

Substitution is blocked in four places, deliberately layered: primary key (one job per attempt),
CHECK (job_digest = candidate_digest), composite FK to attempts, and — the one no constraint can
catch — recomputing candidateDigest from the stored JSONB on every read. That last one is the only
gate that catches an in-place payload edit, and it is the reason reads return a typed refusal
instead of a RunnerJob.

TWO OF MY OWN TEST DEFECTS. I wrote a "different policyVersion" conflict case; policyVersion is
pinned to 0.2.0 by the validator, so that job never reaches the replay comparison at all. Invalid
fixture, not a code bug. And I asserted the injected-constraint failure would return ok:false when
it throws — the allocator translates only the unique and FK violations and rethrows anything else
rather than inventing typed problems for unknown database errors. That convention is right; I
fixed the test to assert the throw AND that nothing survived, which proves the requirement better
than the assertion I originally wrote.

Worse: I reintroduced the frozen migration-list equality in TWO new test files, the exact defect I
fixed and wrote a landmine about one slice ago. Caught by my own suite this time rather than by a
reviewer, but the lesson clearly did not transfer from the guide to my fingers. Both now compare a
prefix.

Evidence: frozen install, build, typecheck, lint, format exit 0; 445 offline (364 contracts
unchanged + 81 server); 82 integration on a NEW disposable database; migration 503 -> three
applied -> 200 -> idempotent; route probe still CAPABILITY_MISSING/NOT_FOUND with no ok:true.

What this still is not: provenance. A syntactically perfect job describing snapshots that were
never captured would be persisted. Said so at the top of the module rather than burying it.

Next: the claiming worker transaction. Not started.

## 2026-09-06 — D1: two queries are two snapshots

C1 found that readCurrentDispatch selected the pending attempt id in one query and re-read the
attempt in a second. I had written the module note claiming it returns "the current prepared
dispatch, if it is still pending" — and the code could not deliver the second half, because by the
time it read the job the pending row might be gone. Worse, SELECT_DISPATCH already computed a
`pending` boolean and rowToDispatch threw it away. The answer was right there and I dropped it.

The pattern I keep hitting: a guarantee stated in prose that the code shape cannot provide. Same
family as the matcher that validated then dereferenced before returning. Two statements are two
snapshots; if two facts must agree, they have to come from one row.

Fixed as one joined statement with both conditions in the WHERE, and surfaced `pending` on the
returned shape so a consumed dispatch reads back as current/not-pending rather than vanishing.

Reproduced C1's controlled-query scenario against the built export BEFORE touching anything, and
kept that script as the after-evidence too. Four mutants, all caught — including restoring the
split read, which fails the statement-count test AND makes C1's probe reproduce the defect again.
That is the regression guard I actually wanted.

THREE OF MY OWN TEST DEFECTS in the new tests. Object.assign(fn, pool) does not copy `query` —
it is on Pool.prototype, not an own enumerable property — so my recording stand-in threw. My
simulated supersession set current_attempt_id NULL with last_ordinal 2, which the cursor CHECK
forbids; that constraint is exactly the guarantee I wrote in 0002, so my test was trying to create
a state the schema exists to prevent. And that aborted transaction poisoned a pooled client and
failed an unrelated test three describes away — a good reminder that a failing test can damage its
neighbours through the pool.

DOCUMENTATION: C1 was right that I overstated the schema. CHECK (job_digest = candidate_digest)
compares two COLUMNS; it never hashes the JSONB. "No UPDATE method" is an application restriction,
not immutability — the tampering test proves it, since its UPDATE succeeds and only the read
refuses. The payload-integrity check is the recomputation, full stop. Corrected in three places.

Evidence: build/typecheck/lint/format 0; 445 offline; 89 integration (up from 82); route probe
unchanged. No migration edited.

Stopped before worker implementation, as instructed.

## 2026-09-06 — demo runtime, and shipping a running thing

Priority changed mid-turn to a 4h end-to-end demo. Finished D1 first rather than abandoning it
half-done, then built the demo path.

The design constraint that made this tractable: inject everything. runDemoCandidate,
resolveDemoContext, projectDemoStatus are callbacks, loaded by module path from the bootstrap
config. No peer import, no peer branch write, and every missing peer is an honest refusal —
SETUP_REQUIRED for execution, CAPABILITY_MISSING for context. I deliberately did NOT write a
stub runner: a fake success would have made the demo look finished while proving nothing, which
is the exact failure this product exists to catch.

Actually ran it. Started demo-cli against a real database, curled the endpoints, watched SSE
deliver snapshot/candidate events, saw a new capture flip the previous candidate to stale. That is
the difference between an interface document and a slice — and I nearly stopped at the document.

Reused rather than rebuilt: candidate identity via prepareDispatch (so candidateDigest, no new
hash), the existing allocator for ordinals, manifestHash/assertCanonicalManifest for admission.
The requestId is derived from the candidate digest, which makes "same source replays, new source
supersedes" fall out for free instead of needing its own bookkeeping.

TWO MISTAKES. My prettier glob included docs/**/*.md and reformatted 24 files I do not own —
caught it in git status before pushing further, reverted in its own commit. And I asserted a
duplicate-manifest refusal that is unreachable: sequence lives inside the manifest pre-image, so
identical files at a new sequence hash differently. Same class as the graph duplicate-set check I
removed weeks ago — I keep writing assertions about paths that cannot execute.

Also closed a gap I had written into my own API note as "next": blob byte verification. Admission
now checks every upsert has its bytes staged and hashing to its declared sha256. Writing "known
gap" and then leaving it would have been the wrong call when it is twenty lines.

Evidence: build/typecheck/lint/format 0; 445 offline; 102 integration including fail -> new
snapshot -> pass and a delayed stale result stored historically.

Blocked only on peer module paths. Everything on my side runs.

## 2026-09-06 — four orchestration defects C1 found in my demo runtime

All four were real, and three share one root cause: I read "what is current NOW" where I needed
"what this thing was dispatched against". The runner got latestSelection instead of the job's own
participants. The projector got the latest sourcePosition instead of the result's. currentIdentity
got the finished attempt instead of the actual current one. Same mistake, three places — I was
reaching for the freshest fact when identity demanded the bound one.

The concurrency defect was simpler and dumber: awaiting this.running and then letting every waiter
start its own run. That is not a mutex, it is a starting gun. Chain + terminal-attempt check now.

The duplicate-result defect is the one I should have caught myself: ON CONFLICT DO NOTHING with an
ok:true return and an event built from the INCOMING payload. The database did the right thing and
the method lied about it. Emitting the incoming rather than the persisted value is exactly the
class of bug I have written reports about — reporting what you were handed instead of what is
stored.

Also fixed the context envelope: I was spreading {ok, taskId, bundle} straight into the response,
which would have published `ok` as if it were bundle data and made a refusal look successful.

And demo-cli never self-invoked: `file://${argv[1]}` is wrong for paths with spaces, and this
project's path has spaces. It "worked" in my live test only because I ran the file directly and
Node matched by luck of the comparison never mattering — worth remembering that an untested
branch can look exercised.

Mutation-checked every repair by reverting it. All four caught.

Evidence: build/typecheck/lint/format 0; 445 offline; 127 integration on a NEW disposable database;
relaunched live afterwards (401 / 200 / 501 / 0600 token).

Still blocked only on peer module paths.

## 2026-09-06 — context that authorizes, not just renders

Wired readContext to the shared decideCanStart. The important design line: the bundle is spread
FIRST into the flat payload, then the decision fields are written over it. If I had spread the
decision first, a bundle carrying canStart:true would have silently won. Tested that exact spoof.

Eligibility is a server fact and I made its absence a refusal rather than a default. The tempting
shortcut was `?? { scopeEligibility: "granted" }` — which would have meant every unconfigured
deployment authorizes itself.

Two of my own test expectations were wrong again: I guessed STALE_INTENT and
PREREQUISITE_INCOMPLETE; the shared policy says REVISION_CONFLICT and PREREQUISITES_INCOMPLETE.
I keep writing assertions from memory of an API instead of reading it. Read the source first.

Also mislabelled my own probe output: decodeDemoContext returns kind "context_ready" on SUCCESS,
and my script printed anything with a `kind` as REFUSED. I nearly reported a passing case as a
failure. Check what a success shape looks like before writing the assertion around it.

Real finding to hand back: the built adapter client passes the whole HTTP body to
decodeDemoContext, which wants the fields on `context`. So client.context() refuses while
decodeDemoContext(body.context) accepts for both bindings. I implemented the envelope this dispatch
specified rather than quietly reshaping to match a built artifact, and reported the fork with both
halves of the evidence.

Did not rerun the DB suites: the context path does no database work, and the committed test proves
it by passing a pool whose query throws. Disclosed that rather than implying full coverage.
