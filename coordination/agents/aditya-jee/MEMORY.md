# Aditya Jee durable memory

Status: IN_PROGRESS (CMP-01 milestone 1). Verified facts only; proposals labeled.

## Authority
Agent ID: aditya-jee. Ticket: CMP-01 (first milestone only). Dispatch: prompts/aditya-jee-W0.md plus the coordinator's launch prompt narrowing milestone 1 to baseline-relative capture and preservation.
Owned implementation paths: `apps/companion/**`. Also own `coordination/agents/aditya-jee/**` and `coordination/reports/aditya-jee/**`.
Aditya owns shared schemas/types, root manifests, dependencies, migrations. Contract changes go to him as concrete requests; do not edit his paths.

## Verified repository state (checked 2026-09-06)
- Worktree: `/Users/adityarohilla/Documents/Codex/2026-09-06/here-s-the-thing-we-built/outputs/cocurrent-aditya-jee`
- Branch: `agent/aditya-jee/w0`; HEAD at start: `460da9252808ad564384b509b48eef2218b08c5c` (matches dispatched base).
- `git status --short` empty at start. `git worktree list` shows three entries: cocurrent-live [main], cocurrent-aditya [agent/aditya/w0], cocurrent-aditya-jee [agent/aditya-jee/w0], all at 460da92.
- No remote configured. Source transport is local Git objects shared with the coordinator's checkout on this laptop.
- Toolchain observed: node v26.3.0, python3 3.14.7, git 2.50.1 (Apple Git-155).

## Planning checks executed (exit codes real)
- `python3 scripts/validate_pack.py` -> exit 0, allPassed true.
- `python3 scripts/simulate_graph.py` -> exit 0, 12 negative cases passed.
- `git diff --check` -> exit 0.
- `.venv-planning/bin/python scripts/validate_schemas.py` -> exit 0, allPassed true (venv created in this worktree only, from requirements-planning.txt, same interpreter).

## Verified source facts to retain
- Snapshot wire object is `specs/protocol.schema.json#/$defs/Snapshot`: additionalProperties false; requires protocolVersion "0.2.0", projectId, sessionId, epochId, baseCommit (`^[a-f0-9]{40,64}$`), sequence >=1, specRevision >=0, intentRevision >=0, manifestHash (64 hex), files[]; each file requires path, operation (upsert|delete), sha256 (64 hex or null), size >=0, mode (100644|100755); files uniqueItems.
- docs/SNAPSHOTS.md: overlay is relative to baseline B and MUST include committed descendant changes; `git diff HEAD` alone is forbidden. Deletions carry sha256=null, size=0. Sorted normalized POSIX paths. manifestHash hashes the canonical manifest excluding manifestHash itself.
- docs/CONTRACTS.md canonicalization: recursively lexicographically sorted object keys, array order preserved, UTF-8 JSON with no whitespace, non-integer numbers prohibited in hashed input.
- docs/SNAPSHOTS.md pilot limits: refuse symlinks, submodules, binary files, >1MB files; default overlay cap 20MB; never mutate participant index/refs; per-worktree state under ignored `.cocurrent-local`.
- docs/TEST-PLAN.md gates I own: G08 (atomic save / dropped event / reconnect / committed change) and G09 (two worktrees, isolated bindings); G16 shared with Aditya.
- FND-01 has not landed: no pnpm workspace, no root manifest, no TypeScript build. `apps/companion/` contained only AGENTS.md at base.

## Decisions (mine, labeled)
- D1: Because FND-01 has not landed, milestone 1 ships as an isolated, clearly labeled native-Node proof harness under `apps/companion/proof/` using only Node built-ins (`node:test`, `node:crypto`, `node:child_process`). No dependency added, no root manifest touched. Production modules will be TypeScript + Chokidar once Aditya's bootstrap is accepted. Proof artifacts are named and documented as proof, not production.
- D2: Overlay is computed as saved-working-tree-state vs baseline tree B, not `git diff HEAD`, so committed descendant changes, staged/unstaged edits, untracked files, deletions and mode-only changes all fall out of one comparison, and a committed change later undone on disk correctly produces no entry.
- D3: Enumeration uses `git ls-files` / `git ls-files --others --exclude-standard` / `git ls-tree`, never `git status`, because `git status` refreshes and rewrites the participant index. Index-byte preservation is asserted by test.

## Milestone 1 result (COMPLETE, submitted for review)
Implementation commit: `c05a79eeddc78353f05011e2a00f6603de9123ff` on `agent/aditya-jee/w0` (base 460da92). A later metadata-only commit carries reports/memory; it contains no implementation.
Added `apps/companion/proof/` (LOCAL_CAPTURE_PROOF_ONLY): lib/git.mjs, lib/worktree.mjs, lib/capture.mjs, lib/preserve.mjs, lib/fixture.mjs, test/capture.test.mjs, validate_snapshot.py, run-proof.sh, AGENTS.md, README.md; plus a Run/test + Landmines update in apps/companion/AGENTS.md.

Verified commands and exits:
- `node --test apps/companion/proof/test/capture.test.mjs` -> exit 0, tests 27, pass 27, fail 0.
- `.venv-planning/bin/python apps/companion/proof/validate_snapshot.py <two emitted snapshots>` -> exit 0, both valid against `#/$defs/Snapshot`, negativeControlRejected true.
- `apps/companion/proof/run-proof.sh` -> exit 0.
- `python3 scripts/validate_pack.py` -> exit 0 (files 165). `python3 scripts/simulate_graph.py` -> exit 0. `.venv-planning/bin/python scripts/validate_schemas.py` -> exit 0. `git diff --check` -> exit 0.
- `pnpm typecheck`/`pnpm test` -> not_run, FND-01 absent. An absent command is NOT a pass.

Fixture manifest hashes (fixture values, not the illustrative digests in specs/examples/snapshot.json): session.a `44f63271e493b87c2b11844bda4b054b39c2135675d9361ca13a976dd96fd3d6` (8 entries), session.b `d4d3415eb556efecffb6d015b086286fc4c4dfae7625e5501c3821a6ec2146f9` (2 entries).

## Verified implementation facts worth keeping
- `git ls-files` and `git ls-tree` do NOT rewrite the index; `git status` DOES. Index-byte preservation is asserted, so never introduce `git status` into capture.
- Overlay = saved working state vs B's tree. This single comparison produces committed-descendant, staged, unstaged, new, deleted and mode-only cases, and correctly yields nothing for a committed-then-undone file.
- A linked worktree's private index lives at `<gitDir>/index` where gitDir is `<common>/.git/worktrees/<name>`, not in the common dir.
- Schema note: `files[].mode` is required even for deletes; I emit baseline B's mode. Contract request 2 asks to document this.
- Schema gap: `Snapshot` has `additionalProperties: false` and no field for refused paths. Contract request 1 proposes `limitations[]`.

## Open contract requests (pending Aditya)
CMP-01-01-CONTRACT-REQUEST.md: (1) required `limitations[]` on Snapshot; (2) document deletion `mode` = baseline mode. Neither blocks milestone 2.

## Deferred to later CMP-01/CMP-02 checkpoints (still required, not removed)
Chokidar events + debounce (300ms quiet / 2s max), atomic-save handling, dropped-event + 30s reconciliation, full unsupported matrix incl. submodule and baseline-symlink fixtures, overlay-cap enforcement during reads, capture-sequence rescheduling, SQLite cache + durable cursor under .cocurrent-local, blob upload, snapshot sequencing/idempotency, durable reconnect (G16), Unix-socket IPC handshake, epoch transition, TypeScript port after FND-01, `git cat-file --batch` upgrade.

## Correction FIX-01 result (COMPLETE, submitted for review)
Correction commit: `611a850efbf759292bd2ca63ec61ab674d2bf001` (parent: report commit `2026da1`, whose parent is reviewed implementation `c05a79e`). baseCommit stays the original foundation `460da92`.
Coordinator found three real defects in the reviewed capture; all three corrected with regressions.
- R1 ancestor symlinks were FOLLOWED (only the leaf was lstat'd). Now every ancestor dir is classified first, memoized; a refused ancestor blocks descendants as upsert AND as delete. Reads use `openSync(O_RDONLY|O_NOFOLLOW)` + `fstat` validation + post-read ancestor dev/ino re-check.
- R2 every stat error became a delete. Now ONLY `ENOENT` is absence; EACCES/EPERM -> permission_denied, ELOOP -> ancestor_symlink, ENOTDIR -> ancestor_not_directory, else io_error. All refusals, never deletions.
- R3 budget was charged before the baseline comparison, so an unchanged file exhausted it. Now charged only for included changed bytes, with the final total re-derived from emitted upserts.

Verified commands and exits:
- `node --test .../capture.test.mjs .../safety.test.mjs` -> exit 0, tests 47, pass 47, fail 0.
- `apps/companion/proof/run-proof.sh` -> exit 0.
- Unmodified coordinator diagnostic -> exit 0, allPassed true, all three cases pass.
- New regressions replayed against reviewed SHA `c05a79e` in a temp `git archive` checkout -> 4 pass, 15 fail (11 genuine defect reproductions, 4 field renames NOT claimed as findings).
- validate_pack / simulate_graph / validate_schemas -> exit 0. CMP-01-02.json validates against AgentReport.
- `git diff --check 460da92 611a850` -> exit 2, pre-existing JOURNAL.md:37 EOF blank line from commit 2026da1; fixed in the following report commit, not by rewriting history.
- `pnpm typecheck`/`pnpm test` -> still not_run, FND-01 absent.

## Design facts to keep (verified)
- A single flat "unsupported" list is WRONG. Two classes: `limitations` (deterministic policy refusal: binary, file_too_large, symlink, submodule, baseline_symlink, excluded_path) leave the capture complete+eligible; `refusals` (ancestor_symlink, ancestor_not_directory, io_error, permission_denied, read_error, changed_during_capture, unsafe_path, not_a_regular_file, directory_replaces_file) make it incomplete+ineligible. Never downgrade a refusal to a limitation.
- `buildSnapshot` now takes the overlay and throws `overlay_ineligible`; an unsafe/incomplete capture can never become a wire snapshot. It still emits NO unapproved wire field.
- Known remaining race, stated everywhere: Node has no portable `openat`/`O_RESOLVE_BENEATH`, so a directory swapped between the ancestor check and the open is narrowed, not eliminated; such a capture is `changed_during_capture` and never emitted.
- `lib/faults.mjs` patches builtin `fs` + `syncBuiltinESMExports()` so bindings already imported by capture.mjs see the fault. Test-only; never import from capture code.
- Regressions must assert read AVOIDANCE (spy on `openSync`), not just output omission — a test that reads then drops the entry would pass a manifest-only check.
- Named-importing a NEW export from capture.mjs breaks linking when replaying tests against an older SHA. Assert on `error.code`, not class identity, for cross-revision regressions.

## Open contract requests (pending Aditya)
CMP-01-02-CONTRACT-REQUEST.md (revision 2, supersedes request 1): two arrays `limitations` + `refusals` on Snapshot, in manifest identity, with the five review points reconciled (baseline_symlink included; path validation; path-then-reason ordering; per-(path,reason) duplicates; explicit eligibility). Request 2 (deletion `mode` = baseline B mode) unchanged in CMP-01-01-CONTRACT-REQUEST.md. Nothing in `specs/**` edited.

## Correction FIX-02 result (COMPLETE, submitted for review)
Correction commit: `da290c04d538a6df3080a8b9925a9e903006fe82`. Prior reviewed impl `611a850`; started from local HEAD `f51100a` (= expected report HEAD `526851c` + my upload-record commit). baseCommit stays `460da92`.
Coordinator VERIFIED R1-R3 fixed. One new defect R4, now corrected.
- R4: ALL known omissions left `eligible: true` and buildSnapshot discarded them. A tracked source file turned binary vanished from a schema-valid Snapshot whose manifestHash MATCHED the unchanged capture, twice over. Root cause: classified skips by WHY (deterministic vs unknown) instead of by WHETHER THE OMISSION CARRIES MEANING. Determinism is a property of the refusal; relevance is a property of the path.
- Fix: three classes split by SCOPE. `excluded` (policy-excluded artifacts, no eligibility effect) / `unsupported` (relevant source we can't represent: binary, file_too_large, symlink, submodule, baseline_symlink -> complete TRUE, eligible FALSE) / `refusals` (state unknown -> both false).
- `complete` != `eligible`. complete = state determined everywhere examined. eligible = wire Snapshot can carry full meaning. NEITHER is verification coverage.
- Emission tests moved to a clean fixture `applyWorktreeACases(root, {unsupported:false})`. NEVER loosen eligibility to make an emission test pass.
- Separately, from snapshot-contract-clarification-01: my sorting used JS default (UTF-16 code units). Real identity bug — U+FFFD (65533) must precede U+1F600 (128512) but UTF-16 compares surrogate 0xD83D (55357) and reverses. Added `compareCodePoints`, applied to candidates, all 4 result arrays and canonicalJson keys, plus a real BMP-vs-astral file fixture.

Verified commands/exits: 59/59 tests; `run-proof.sh` 0; NEW diagnostic 0 on corrected and **1 on reviewed SHA 611a850** (reproduced: allPassed false, unchangedAndUnsupportedSameHash true); ORIGINAL diagnostic still 3/3; validate_pack / simulate_graph / validate_schemas 0; report validates against AgentReport; `git diff --check 460da92 HEAD` 0. `pnpm` still not_run.
Caveat to remember: new diagnostic still prints `differentUnsupportedContentsSameHash: true` — it compares `undefined === undefined` since neither emits. Vacuous, NOT a residual collision.

## Contract proposal history (mine)
rev1 CMP-01-01 (single `limitations`) -> rev2 CMP-01-02 (limitations+refusals, claimed all limitations eligible) -> **rev3 CMP-01-03 WITHDRAWS that claim**; splits by scope into excluded/unsupported/refusals with explicit consumer eligibility rules (unsupported = not candidate-eligible unless coverage explicitly carries the omission; never unqualified green). Request 2 (deletion `mode` = baseline B mode) unchanged since rev1, still pending. Never edited `specs/**`.

## Source transport (CHANGED 2026-09-06 by explicit user instruction)
Push is now AUTHORIZED for my own branch. Remote `origin` verified as `https://github.com/Rohilalala/cocurrent-live.git`.
Standing rule for every future iteration: commit assigned changes + tests + reports + memory, then
`git push -u origin agent/aditya-jee/w0`. Keep using this ONE branch for corrections; do NOT create a branch
per iteration, do NOT push main, force-push, or merge another agent's work.
Always verify the pushed branch with `git ls-remote origin refs/heads/agent/aditya-jee/w0` against local HEAD
before reporting upload success. Uploading is NOT acceptance; still wait for coordinator review.
FIX-01 iteration uploaded: implementation `611a850efbf759292bd2ca63ec61ab674d2bf001`, report commit
`526851c4b82d0199e7c66854514487a7704d712d`, both verified present on the remote branch. `main` on the remote
was at `c525557a59b91c36652052776110afe033afdf37` and was not touched by me.



## Executor takeover (2026-09-06)
**Aditya 3, successor to Aditya Jee, operating the existing aditya-jee companion assignment.** Human-authorized
sequential transfer, reviewed by Coordinator 2. Not concurrent ownership: Aditya Jee must receive a new
coordinator dispatch before resuming edits here.
- Same worktree, same branch `agent/aditya-jee/w0`. No rename, no new worktree, no clone, no relocation.
- Machine-readable assignment ID stays `aditya-jee` in AgentReport/STATUS, branch and coordination paths,
  because the approved schema enumerates that ID and has no `aditya-3` entry. Attribution to Aditya 3 is
  carried in plain-language summary/checkpoint text only. Shared schemas were NOT modified to rename it.
- Transferred editable paths unchanged: `apps/companion/**`, `coordination/agents/aditya-jee/**`,
  `coordination/reports/aditya-jee/**`. History preserved, appended to.
- I did not stop, restart or reconfigure the predecessor's native session, and copied no credentials,
  auth files, .env, session IDs or runtime DBs. The repository-local `.venv-planning` is reused sequentially.
- Reconciled at takeover: worktree clean, HEAD `2818ffc258adcc392c0a00b9d677d1004b8add2d`, branch
  `agent/aditya-jee/w0`, origin `https://github.com/Rohilalala/cocurrent-live.git`, foundation `460da92`,
  accepted implementation `da290c0`. Exactly matches the coordinator's checkpoint; no competing writer found,
  no newer work to preserve.
- Toolchain observed by me (differs from predecessor's note of node v26.3.0): **node v24.20.0**
  (`/Users/adityarohilla/.nvm/versions/node/v24.20.0/bin/node`), git 2.50.1 (Apple Git-155), Python 3.14.7
  in `.venv-planning` with jsonschema 4.26.0. Baseline re-verified on this toolchain before editing:
  `run-proof.sh` exit 0, 59/59 tests, both snapshots schema-valid.
- Superseded: the old "await R4 review" next action. Coordinator 2 ACCEPTED CMP-01 milestone 1 capture
  correction at `da290c0` (59 tests, 2 snapshots, R1-R3 diagnostics 3/3, R4 diagnostic refused both
  unsupported binary changes, planning/graph/schema/report/whitespace checks green). Full CMP-01 and product
  integration remain INCOMPLETE. Revision-3 omission/coverage and deletion-mode contract requests remain
  UNAPPROVED; conservative unsupported-source wire refusal stays.

## Milestone 2 result (COMPLETE, submitted for review) — by Aditya 3
Implementation commit: `20e7c1f8d67e2b247e8db420c214d0dd0770302b` (tested). baseCommit stays `460da92`.
Reports `CMP-01-04.md` / `.json`. Coordinator 2 had ACCEPTED milestone 1 at `da290c0`; nothing was undone.

Added `apps/companion/proof/test/recapture.test.mjs` (12 tests) + opt-in
`createFixture({ baselineExtras: true })` (committed symlink mode 120000, committed gitlink mode 160000)
+ run-proof.sh wiring + README/AGENTS updates. `lib/capture.mjs` NOT modified: no defect surfaced inside
this slice, so none was invented. Suite is now 71; all 59 milestone 1 tests and every R1-R4/Unicode
control preserved unedited.

Verified commands/exits (node v24.20.0, git 2.50.1, Python 3.14.7 + jsonschema 4.26.0, isolated TMPDIR):
run-proof.sh 0 (71/71, allPassed true, negativeControlRejected true); recapture suite alone 0 (12/12);
validate_pack / simulate_graph / validate_schemas 0; `git diff --check 460da92 20e7c1f` 0; CMP-01-04.json
validates against the real AgentReport with FormatChecker. **Both snapshot manifest hashes are unchanged
from milestone 1** (`014bd3b7...` 8 files, `daac3e32...` 2 files) — that is the evidence the opt-in
fixture change did not perturb milestone 1 output.

Non-vacuity CHECKED by mutation, not assumed. Four mutations of lib/capture.mjs on throwaway copies:
`eligible = complete` -> exit 1, 6 fail (exactly the unsupported-recovery + baseline-extras tests);
delete the 160000/120000 classification -> exit 1, 2 fail (exactly the two baseline-extras tests);
baseline tree read from HEAD -> exit 1, 2 fail (exactly unobserved-stretch + commit-transition);
force mode 100644 -> exit 1, 1 fail (exactly atomic replacement). Do this for every future suite.

## Design facts learned in milestone 2 (verified)
- **`git show-ref` is REPO-GLOBAL.** `observeParticipantState().refs` reads the shared common ref store, so
  a sibling worktree's ref listing legitimately changes when the OTHER worktree commits. My first sibling
  assertion failed on exactly that and it was the assertion that was wrong, not the capture. Compare a
  sibling by its own HEAD + private index digest + files (`assertSiblingUnaffected`); keep the full
  deepEqual (refs included) for a single capture interval, where nothing commits.
- Baseline B can itself hold unrepresentable source (committed symlink / gitlink). Those make EVERY capture
  of that project ineligible forever; no rescan fixes it, only a contract or a scope rule. Consequence of
  the accepted R4 rule, NOT a defect in it. Raised for Coordinator 2 + Aditya; `excluded` was NOT widened
  and eligibility was NOT weakened to hide it.
- A gitlink fixture does not need `git submodule add` (which needs `protocol.file.allow` and a second
  clone). `git update-index --add --cacheinfo 160000,<commit-oid>,<path>` writes exactly the tree entry a
  submodule produces. Honest limit: evidence about the tree MODE only, not a checked-out submodule.
- Baseline-extras must stay OPT-IN. Adding a mode 120000/160000 path to the shared BASELINE_FILES would
  make every fixture ineligible and would break the R1 test, because `baseline_symlink`/`submodule` are
  classified BEFORE the ancestor walk in captureOverlay.
- Isolated `TMPDIR="$(mktemp -d)"` is required: the proof writes a FIXED output basename
  (`$TMPDIR/cocurrent-cmp01-out`) that a concurrent sibling session would otherwise overwrite.

## Milestone 2 ACCEPTED by Coordinator 2 (2026-09-06)
Accepted at implementation `20e7c1f8d67e2b247e8db420c214d0dd0770302b`, report/upload HEAD
`d4618bab2cbd47850105f53580576fc36423c0ed`. **No source correction requested for this slice.** Executor
remains Aditya 3, successor to Aditya Jee; schema/report ID stays `aditya-jee`.

Independent checks run BY THE COORDINATOR, not by me — provenance matters, do not restate these as my runs:
- Full proof on Node 24.20.0: 71 tests pass, both snapshots validate, negative control fails as intended.
- **Both original unmodified coordinator diagnostics pass: R1-R3 3/3 and the R4 unsupported-source refusal.**
  My CMP-01-04 `not_run` entry for those scripts was honest and stays honest; their latest execution is
  COORDINATOR evidence. I still have not run them and must not claim otherwise.
- capture.mjs confirmed unchanged; report commits carry no companion source; emitted hashes match the prior
  independent run (session.a `014bd3b7...`, session.b `daac3e32...`).
- Planning structure, graph simulation, schemas, the real AgentReport with FormatChecker, and
  foundation-to-report-HEAD whitespace all pass. GitHub HEAD matched my submission.
- **My four mutation experiments remain AGENT-REPORTED, not independently rerun.** Never relabel their
  provenance as coordinator-verified.

Accepted scope, exactly: settled atomic replacement; complete explicit rescans after missed observations
and after commits; restoration after unsupported input; baseline tree-mode refusal; preservation over
capture intervals. NOT proven and not to be cited: watcher timing, real reconnect, sequence persistence,
an INITIALIZED SUBMODULE CHECKOUT, branch-switch EVENT handling, TypeScript integration, IPC, SQLite,
race-safe confinement. Full CMP-01 and production integration remain INCOMPLETE.
The fixed-sequence fixture comparisons are DETERMINISM tests. Do not cite them as runtime retry behaviour.

## Coordinator rulings on my two observations
- **Sibling-ref correction ACCEPTED.** Deliberate commits update the shared common ref store, so across
  deliberate edits compare the sibling's own HEAD, private index and files. **Within an individual capture
  interval, keep asserting `refs` unchanged as well.** This authorizes nothing weaker anywhere else; do not
  use it as precedent to relax a preservation assertion.
- **Baseline symlink/gitlink ineligibility ACCEPTED as an explicit limitation** of fixed B plus current
  policy. Keep the conservative refusal. A rescan can NEVER clear it. Only a deliberate approved epoch
  transition to a representable baseline, an approved scope rule, or an approved omission/coverage contract
  can. **No new exclusion and no wire field is authorized.** Coordinator 2 handed Coordinator 1 the proposal
  to check baseline compatibility before promising eligible capture. I do NOT implement server or
  configuration behaviour for this, and I do not wait on a rescan to clear it.

## Blocking prerequisite for the next code step (verified, do not work around)
The next code step needs the **reviewed shared toolchain/interfaces plus an exact adoption dispatch**.
- Coordinator 1 retains acceptance of Aditya's FND-01 first correction `e28398ea3d88ab07be83a8b5ef6fd9f1a8c13f1b`.
- Its NEWER shared-boundary implementation `6889480dd5de69900be2ccbac548587b5aa7ddea` was reviewed and needs
  **F5-F8 corrections before consumer adoption**: coverage authority, failure clearing, stale context
  projection, job/snapshot consistency. **Do NOT consume 6889480 as accepted.**
- Branch-specific: my worktree still has no workspace, so my TypeScript/pnpm `not_run` entries stay accurate.
- Do NOT silently import that branch, and do NOT invent a parallel manifest, SDK or toolchain.
When an exact dependency dispatch arrives, inspect the ACTUAL source and follow its owned-path adoption and
tests. Until then: no monitor, no polling.

## Consistency audit (COMPLETE, submitted for review) — by Aditya 3
Implementation commit `a8cfd3c698bd1814890691bb6d8a25956d04e418` (tested). baseCommit stays `460da92`.
Reports `CMP-01-05.md` / `.json`. Suite is now **88** (71 preserved + 17 new). Both snapshot manifest hashes
still `014bd3b7...` / `daac3e32...`, unchanged from the accepted run.

**NO correctness defect in lib/capture.mjs. No logic changed.** The one real defect was a SILENT CLAIM: the
proof's own module header and README never said the manifest is not an atomic filesystem snapshot, although
docs/SNAPSHOTS.md line 11 already says "a best-effort stable saved snapshot, not an OS-wide atomic
transaction". Corrected by COMMENTS ONLY in capture.mjs (25 insertions / 1 deletion; a `git diff -U0`
filtered to non-comment lines is empty; corroborated by unchanged manifest hashes) plus README/AGENTS.

### The capture stage sequence (memorize; the whole audit hangs off it)
resolve B + ancestry -> read B tree (ls-tree) -> **enumerate the working set ONCE (ls-files x2)** -> per
candidate in code-point order: baseline tree-mode -> ancestor lstat chain -> leaf lstat -> open(O_NOFOLLOW)
-> fstat -> bounded read -> fstat -> ancestor dev/ino recheck -> binary sniff -> hash -> compare vs B blob
-> budget -> sort/account/decide -> buildSnapshot. Enumeration is once; reads walk afterwards. THAT GAP is
where the guarantees live.

### Proven guarantees (asserted)
Per entry, sha256/size/mode describe bytes read through ONE descriptor. A file changing during its own read
is retried (4 attempts) then REFUSED, never emitted with a hash matching nothing. One disturbance is
absorbed by the retry and the emitted hash equals the settled bytes. **Mode comes from the POST-READ fstat,
not the leaf lstat** — deliberate, so mode and bytes describe one observation. manifestHash covers the whole
canonical body except manifestHash; sessionId AND sequence are inside it. Saved working-tree bytes are the
source even when the index holds different content; a staged deletion with the file still on disk is an
upsert.

### Proven NON-guarantees (demonstrated, documented, not "fixed")
Entries in one manifest are NOT from a single instant: a later path changed after an earlier one was read is
captured newer. A path created after enumeration is INVISIBLE until the next scan. A mid-scan rename reads as
a BARE DELETION. A file deleted mid-scan and recreated is still reported deleted. An explicit rescan resolves
every one. Also: docs/SNAPSHOTS.md says RESCHEDULE after concurrent edits; this proof retries then refuses.
Rescheduling is future watcher/adapter work.

### NEW limitation found (widens an already-accepted one)
Baseline-unrepresentable source is WIDER than the committed symlink (120000) / gitlink (160000) tree modes:
an UNCHANGED ordinary blob committed in B whose CONTENT the pilot refuses — binary, or > maxFileBytes — also
makes every capture of that project permanently ineligible under fixed B. No supported edit and no rescan
clears it. Fixture: `createFixture({ baselineBlobs: true })`. Conservative refusal RETAINED; no exclusion
widened, no wire field, no omission as deletion. Coordinator 2 already routed baseline compatibility to
Coordinator 1; this only widens the fact base.

### Method notes to reuse
Deterministic barriers beat sleeps: `onOpenOf` / `onReadOf` in test/consistency.test.mjs patch a named
path's openSync/readSync through the EXISTING lib/faults.mjs. Candidates are visited in code-point order, so
firing on `src/alpha.ts` provably precedes `src/gamma.ts`. No threads, no wall clock, no new framework.
**A mutation table that only shows successes is not evidence.** My 4th mutation (entry mode from leaf lstat
instead of post-read fstat) was NOT caught first time: the test flipped the bit before that file's own lstat
so it could not discriminate, and did not test the claim its name made. Added a chmod-DURING-read test,
reworded the weaker one, re-ran the same mutation -> caught. Always re-run the mutation after strengthening.
Node:test silently accepts a stray options object as TEST options — I passed `{baselineBlobs:true}` to
`test()` instead of `withFixture()` and it ran without the fixture. Check the arg goes to the right call.

### Provenance discipline (do not blur)
My mutation experiments in CMP-01-04 and CMP-01-05 are AGENT-REPORTED, never independently rerun. The
original R1-R3 / R4 diagnostic scripts are still NOT in this worktree and I have still NEVER run them; the
coordinator ran them at the CMP-01-04 review and reported both passing — that is COORDINATOR evidence.

### Shared-baseline status (accurate as of this audit)
Still NO accepted consumer-baseline dispatch. Shared coverage/status work has moved well past my historical
`6889480` note; the coordinator decision notes (graph-content-identity-decision-01,
analysis-evidence-adoption-decision-01) reference newer revisions and add requirements. That is
PROPOSED/CURRENT PEER WORK, NOT accepted integration. Nothing adopted, no branch imported, no waiting on an
obsolete SHA. Future adapter toolchain target from those notes: **Node 24.20.0, pnpm 10.11.0, Vitest**, real
child-process execution on process.execPath.

## Local capture scheduler (COMPLETE, submitted for review) — by Aditya 3
Implementation commit `e832f507d5dcc3d6637f4135b8b330865258acc4` (tested). baseCommit stays `460da92`.
Reports `CMP-01-06.md` / `.json`. Suite is now **110** (88 preserved + 22 new). Both snapshot manifest
hashes still `014bd3b7...` / `daac3e32...`. `lib/capture.mjs` NOT modified by this dispatch.

New `lib/scheduler.mjs` — decides WHEN to ask for a capture, owns nothing else. Timings from
docs/SNAPSHOTS.md: 300ms quiet debounce, 2s max delay **armed on the burst's FIRST event and never
extended**, one capture at a time, reconcile on start / explicit reconnect / HEAD-branch transition / every
30s while bound. States `idle -> bound -> stopped`; stop is terminal + idempotent; `start()` on a stopped
scheduler throws; every timer callback re-checks status so no late timer revives it.

### Non-responsibilities enforced structurally (adding any = defect)
NO Chokidar (notifySaved is explicit; every test event SYNTHETIC; watcher-side filtering belongs BEFORE
this module). NO `sequence` allocation — a process-local counter would be a SECOND SESSION AUTHORITY;
sequence stays at the caller's buildSnapshot boundary. NO baseline selection — a transition reconciles
against the SAME B and `baseline_mismatch` keeps being reported until an explicit authorized `rebind`.
NO server-acceptance or native-agent-delivery claim. Events are DIRTY HINTS ONLY: every capture asks for a
FULL overlay; hints deduped/sorted/bounded at 1000 with an explicit `dirtyOverflow`.

### Design decisions worth keeping
- ONE pending reconciliation, held as a BOOLEAN, never a queue. Coalescing multiple triggers into one
  follow-up is the CONTRACT, not a shortcut: a full overlay covers them all.
- **The 2s deadline bounds the REQUEST, not the START.** A 2s start cannot be promised while a slower
  capture is in flight. Said in code + README + a test, not implied away.
- **On FAILURE, do NOT drain pending** — a failing callback plus arriving events would retry back-to-back.
  Retained dirty state is driven by the next trigger or the 30s sweep instead.
- **On START, DO consume pending** — the run about to begin computes a full overlay covering it; leaving
  the flag set queues a redundant second capture after every success.
- In-flight capture is NOT cancellable: on stop/rebind it is awaited and dropped by a GENERATION counter,
  counted in `state().counters.suppressed`, never delivered to the new binding's consumer.
- Timing tests use an INJECTED timer boundary (`timers:{now,set,clear}`), never wall-clock sleeps and never
  a global timer patch — lib/faults.mjs already patches `fs`, and stacking global patches invites ordering
  bugs. A 30s sweep costs one `advance(30_000)`.

### Second escaped mutation in two dispatches — same lesson
6 mutations run. The FIRST (drain pending after a failed capture) was NOT caught initially: my busy-spin
test never had pending work set while a failing capture was in flight, so draining was a no-op for it. The
test did not exercise the case its own name implied. Added a test where an event lands DURING a failing
capture -> caught. **Pattern to watch: a test named for a scenario it does not actually construct.** Always
re-run the mutation after strengthening, and report the miss.
Also: two of my first scheduler test expectations were WRONG, not the code — triggers arriving during a
capture MUST coalesce into one, and rebind's own reconcile legitimately becomes pending while the old
capture drains. Fix the assertion to the contract; do not bend code toward a nicer trace.

## SCH1/SCH2 corrections + REAL Chokidar event source (COMPLETE, review) — by Aditya 3
Implementation `a0a319d92f2b5b2b598cee8eda122589baef4427` (tested). Reports `CMP-01-07.md` / `.json`.
Prior defective scheduler `e832f50`. 131 dependency-free tests + **17 REAL watcher tests**. Snapshot
manifest hashes STILL `014bd3b7...` / `daac3e32...`.

### SCH1 — reproduced then fixed
`catch (thrown) { error = thrown ?? new Error() }` then `if (error)`: a rejection carrying a FALSEY value
looked like a success. Measured before: reject(false)/reject(0)/reject('') each -> onResult=1, onError=0.
Fix: a separate `failed` boolean, independent of the thrown value. `onError` ALWAYS gets a real Error (so a
consumer's own `if (failure.error)` can't repeat it); raw value kept on `thrown`. Genuine falsey RETURNS
(false/0/''/null/undefined/NaN) still succeed. **Lesson: never encode "did it fail" in the failure's value.**

### SCH2 — reproduced then fixed
`busy` was released BEFORE the consumer callbacks. A consumer calling notifyReconnect() inside onResult
started capture 2; the outer drainPending then started capture 3 without re-checking busy. Measured before:
3 captures started, MAX CONCURRENT 2. Fix: **`busy` stays TRUE across the consumer callbacks**, so reentrant
notifySaved/notifyReconnect/notifyTransition/rebind coalesce into the single pending slot; exactly ONE place
releases busy and starts the next run; drainPending re-checks busy too. After: 2 started, MAX CONCURRENT 1.
NOT solved by dropping requests or banning callback use. Also: a THROWING consumer callback is now counted
(`counters.consumerErrors`) instead of wedging the scheduler / unhandled rejection.
Regression replay vs pre-fix `e832f50`: 43 tests -> 32 pass / 11 fail, exactly the SCH1+SCH2 cases.

### Real watcher — apps/companion/watcher/ (chokidar 5.0.0)
Bound to ONE explicit root, never process.cwd(). Owns watcher + readiness + errors + teardown.
- Readiness reconciles on chokidar's `ready` -> no start-up blind interval.
- `close()` is ASYNC and is awaited on stop/rebind. Late events/results dropped by a generation counter.
- **Chokidar v4+ has NO glob support** — `ignored` must be a predicate over absolute paths.
- `awaitWriteFinish {stabilityThreshold:120, pollInterval:20}` is what makes temp+rename settle. THREE
  latencies stack: OS notification + settling + 300ms quiet (bounded by 2s request). Slow capture adds more.
- Ignore predicate = EVENT/RESOURCE filter, NEVER capture scope. Reuses `isExcludedPath` newly exported from
  capture.mjs so the two policies cannot drift. NO lead-allowlist invented — captureOverlay has no such
  contract; raised to Coordinator 1 separately.
- `.git` ignored outright -> no auto branch/HEAD detection. Documented: recovered by the 30s sweep, with
  notifyTransition as a separate explicit signal. Linked worktree `.git` is a FILE; HEAD is in the private
  gitdir, refs in the common dir. Never advance B.
- **Real 30s default sweep test measured 30378ms / 30446ms actual elapsed.** Not an accelerated clock.
- Dropped-event test suppresses at MY adapter's forwarding seam, NOT inside chokidar. Label it that way.

### Composite / dependency (repeatable recipe)
Detached worktree at candidate `8a2565aa25f4a8b9c8113a7747af6c4707df55d4`; overlay apps/companion from an
exact commit via `git archive <sha> apps/companion | tar -x -C <composite>`. **That overlay deletes
node_modules — reinstall after every re-overlay** (`--offline` from the warm store takes ~0.3s).
pnpm 10.11.0, private store `npm_config_store_dir`/`npm_config_cache` under `.pnpm-private/`.
Workspace glob `apps/*` picks up `apps/companion/package.json` with NO root change. Lock delta is only 20
lines (chokidar 5.0.0 + readdirp 5.1.1); left UNCOMMITTED as a proposal for Aditya 1. Never merge candidate.

### Adding the manifest put me in the root lint scope
`oxlint --deny-warnings apps packages` went from exit 0 to exit 1 with **17 findings, ALL mine** — the rest
of the candidate is clean. One REAL error: `gitBuffer` destructured an `allowed` option it never honoured
(that is gitTry's job) and no caller passed it. 16 mechanical unicorn warnings (Array#sort on already-fresh
arrays -> toSorted; 4 helpers hoisted). All fixed, exit 0, 131 tests and both hashes unchanged.
**Remember: adding a package.json anywhere pulls that tree into root lint/format/build scope.**

## Demo capture wrapper — snapshots WITH matching blobs (COMPLETE) — by Aditya 3
Implementation `d65ff12a4d3289e483d87574dabf8e84afdf47ff` (tested); runnable wrapper pushed early for C1 at
`cbc94d00f7f5a44b3c21c2ea66b794f8b93954b6`. Reports `CMP-01-DEMO-01.md` / `.json`.
131 proof tests (hashes STILL `014bd3b7...` / `daac3e32...`) + 29 real-dependency package tests (17 watcher
+ 12 demo). C2 had independently reran SCH1/SCH2 + 131 + 17 at a0a319d and ACCEPTED the scheduler/watcher
milestone in macOS scope.

### The export C1 integrates
`startDemoCapture({binding{projectId,sessionId,epochId,baseCommit,specRevision,intentRevision,worktree},
stateDir,nextSequence,onSnapshot,onError})` in `apps/companion/demo/index.mjs`; subpath export
`@cocurrent/companion/demo`. Resolves AFTER real watcher readiness -> `{stop,state,blobsDir}`.

### THE key design decision — how blobs are guaranteed to match
`captureOverlay` gained an optional **`onBytes` sink** handing out the EXACT bytes each digest was computed
from, from the SAME O_NOFOLLOW descriptor. **NEVER re-read a path to produce a blob** — a second read can
observe different bytes and would publish a manifest and blob that disagree. Gap -> bounded retry of the
WHOLE capture (3) -> refuse. Sink is additive; omitting it discards bytes as before, which is why the two
snapshot hashes are unchanged.
Blobs: exclusive `wx` temp + rename (atomic). An EXISTING blob is verified against its own digest before
reuse — an entry that doesn't hash to its own name is corruption, not a cache hit. After buildSnapshot,
every blob is read back off disk and rechecked before onSnapshot fires.

### THE serialization trap (would have been easy to get wrong)
The scheduler's consumer callbacks are SYNCHRONOUS and NOT awaited. Passing an async `onResult` would not
be awaited and publication would escape the serialized operation. So ALL async work — blob writes,
`nextSequence()`, `onSnapshot` — lives inside the CAPTURE callback, which the scheduler DOES await. One
capture at a time therefore still means one publication at a time, with NO scheduler lifecycle change.

### Preserved / refused
`nextSequence` injected + awaited, NO process-local fallback (would be a second session authority).
Baseline mismatch + unsupported source still refuse and publish nothing (0 blobs written). Generations
suppress late publication. stop() awaits chokidar close. Failed/obsolete onSnapshot is reported and NEVER
counted as published, no retry spin. `stateDir` REFUSED if inside the worktree or inside any `.git`.
Empty overlays and deletions DO publish. No blob bytes / local paths in a wire manifest (asserted).

### Deliberate, flag if questioned
start() and watcher-ready EACH reconcile, so an unchanged tree produces >1 empty publication, each taking a
server sequence. Not deduped on purpose: suppressing duplicates would make the 30s sweep silent on a quiet
tree, which is worse for a demo.

### Composite gotcha (cost me a cycle)
Overlaying with `rm -rf apps/companion` + git archive DELETES node_modules. Use
`rsync -a --delete --exclude node_modules apps/companion/ "$COMPOSITE/apps/companion/"` then reinstall
`--offline` (~0.3s). Also: adding an export nothing imports (`__internals`) is an instant oxlint finding.

## DEMO FIX-01: stop drain + physical containment (COMPLETE) — by Aditya 3
Implementation `37739ca0a220008de5ccbdb23c9be8f0daa342d7` (tested); appends `CMP-01-DEMO-02.md`/`.json`.
CMP-01-DEMO-01 preserved unrewritten. 131 proof (hashes UNCHANGED) + 36 package (17 watcher + 19 demo).
C2 had independently connected d65ff12 to runner 33a0a61 with real containers (pass -> real failure ->
restoration pass); that is COORDINATOR evidence, not mine.

### FIX-1 — stop() did not drain publication
`scheduler.stop()` is SYNCHRONOUS and returns NO in-flight promise, so closing the watcher left a capture,
its blob writes and its onSnapshot running after stop() resolved. Reproduced myself on d65ff12, matching
C2: held-nextSequence and held-onSnapshot both `stopResolvedBeforeRelease: TRUE`; the held onSnapshot
completed AFTER stop returned. Fix: track the in-flight capture as a non-throwing promise and await it.
**ORDER IS LOAD-BEARING**: stopped + generation bump FIRST (suppress not-yet-entered handoffs), close
watcher SECOND (nothing new starts), await in-flight LAST. All callers share ONE `stopPromise` — a repeated
stop must NOT return early just because `stopped` is true.

### The lesson that cost a cycle
My first fix used an `insidePublication` BOOLEAN to detect reentrancy. Probe still showed TRUE: a boolean
says only "a publication is running", which is EQUALLY true for an EXTERNAL stop made while one runs — so
the drain was skipped in exactly the case that matters. **Use `AsyncLocalStorage`** (node:async_hooks): its
store follows the publication's own awaits and is absent on any other caller's stack. Generalize: to tell
"called FROM X" from "called WHILE X runs", you need async context, never a flag.

### FIX-2 — containment was LEXICAL only
`path.resolve` only normalises TEXT. `<external>/alias/state` with `alias -> worktree` passed the guard and
created the blob store INSIDE participant source (which would also feed back into the next capture).
Fix: `resolvePhysicalPath` walks up to the deepest EXISTING ancestor, realpaths it, re-appends the
not-yet-created suffix; then physical containment checks vs worktree + gitDir + gitCommonDir.
**Resolve Git storage THROUGH GIT (`resolveWorktree`), never by matching a literal `.git` segment** — a
linked worktree's `.git` is a FILE, the private git dir lives under the common dir. An unrelated dir merely
NAMED `.git` is correctly no longer refused (the old test asserting that encoded the defective rule and was
replaced).
**Do NOT refuse symlinked ancestors outright** — macOS tmpdir reaches through `/var -> /private/var`, so
that rejects every legitimate stateDir here. Resolution is POINT-IN-TIME; the ancestor-swap race is not
closed and is not claimed.

### Abandoned honestly
Replaying the new regressions against the pre-fix module HANGS rather than fails: on the old code a
non-draining stop leaves a watcher + in-flight capture alive so `node --test` never exits. Symptom, not a
clean signal — reported as not_run with the reason, and the before/after probe used as the real evidence.

## Next action
C1 takes 37739ca directly — export, dependency and invocation are unchanged from CMP-01-DEMO-01, so no
integration change beyond the SHA. Remaining companion work needs its own dispatch: Linux real-event and
boundary coverage, blob-store retention/GC, and anything touching transport, durable sequence, IPC or the
native client. Root lockfile adoption of chokidar 5.0.0 stays Coordinator 1's decision. Revision-3
omission/coverage and deletion-mode requests remain PENDING.
Earlier note kept: hand C1 the export and invocation (done in chat + report). Remaining companion work needs its own dispatch:
Linux real-event coverage, blob-store retention/GC, and anything touching transport, persistence, IPC or the
native client. Root lockfile adoption of chokidar 5.0.0 stays Coordinator 1's decision (20-line delta,
uncommitted in the composite). Revision-3 omission/coverage and deletion-mode requests remain PENDING —
they are exactly what makes the demo publish nothing for an ineligible capture.
Original note kept for context: wait for review of the SCH1/SCH2 corrections and the Chokidar adapter. Three decisions belong to others
before more code: root adoption of the chokidar lockfile delta (Coordinator 1), whether a lead-controlled
CAPTURE-SCOPE policy is wanted (Coordinator 1, reported not implemented), and an exact accepted-dependency
adoption dispatch for the shared toolchain, which still does not exist. Linux real-event coverage is the
natural next verification step and needs a Linux host — current coverage is macOS only.
Do NOT start CMP-02, transport, upload, cache, sequence persistence, IPC, native integration or the
TypeScript port before a dispatch. Revision-3 omission/coverage and deletion-mode requests remain PENDING. The **Chokidar v5 adapter** is the natural next
step and needs its OWN dispatch, because it introduces a dependency this assignment may not add. Separately,
the next shared-code step still requires an exact accepted-dependency adoption dispatch naming the reviewed
shared toolchain/interfaces and file ownership; none exists, so nothing was adopted, imported or waited on.
Do NOT start CMP-02, the local cache, transport, blob upload, IPC, native integration or the TypeScript
port before such a dispatch. Sequence persistence stays out of scope: this scheduler creates no session
authority. Revision-3 omission/coverage and deletion-mode requests remain PENDING, so the conservative
unsupported-source wire refusal stays exactly as is. I remain owner of the companion assignment. Aditya Jee
may not resume writes without a new dispatch; ownership is sequential, not concurrent.

## Milestone 2 upload verification (recorded after the report commit)
- Foundation-to-final-report-HEAD whitespace: `git diff --check 460da9252808ad564384b509b48eef2218b08c5c 7bab06e2c066af4e737a116f2cba9f1ffc37d952` -> **exit 0**.
  (This is the recheck CMP-01-04.md defers to; it could not be asserted inside the report itself, because
  the report HEAD does not exist while the report is being written.)
- Commits this iteration: implementation+tests `20e7c1f8d67e2b247e8db420c214d0dd0770302b`, then metadata
  `7bab06e2c066af4e737a116f2cba9f1ffc37d952` (reports + memory, no implementation).
- `git remote get-url origin` -> `https://github.com/Rohilalala/cocurrent-live.git` (verified BEFORE pushing).
- `git push -u origin HEAD:refs/heads/agent/aditya-jee/w0` -> `2818ffc..7bab06e`, no force, no other ref.
- `git ls-remote origin refs/heads/agent/aditya-jee/w0` -> `7bab06e2...` == final local HEAD. MATCH.
- `origin/agent/aditya-jee/w0` contains the implementation commit `20e7c1f`.
- Remote `main` still `c525557a59b91c36652052776110afe033afdf37`; untouched by me.
- Upload is source transport, NOT acceptance. Still waiting on Coordinator 2.

## Consistency-audit upload verification (recorded after the report commit)
- Foundation-to-final-report-HEAD whitespace: `git diff --check 460da9252808ad564384b509b48eef2218b08c5c c79de2600027954b6d8aca88407b39f07adea5c6` -> **exit 0**.
  (This is the recheck CMP-01-05.md/.json defer to; it cannot be asserted inside the report, because the
  report HEAD does not exist while the report is being written.)
- Commits this iteration: implementation+tests `a8cfd3c698bd1814890691bb6d8a25956d04e418`, then metadata
  `c79de2600027954b6d8aca88407b39f07adea5c6` (reports + memory, no companion source).
- `git remote get-url origin` -> `https://github.com/Rohilalala/cocurrent-live.git` (verified BEFORE pushing).
- `git push -u origin HEAD:refs/heads/agent/aditya-jee/w0` -> `7a5780d..c79de26`, no force, no other ref.
- `git ls-remote origin refs/heads/agent/aditya-jee/w0` -> `c79de260...` == final local HEAD. MATCH.
- `origin/agent/aditya-jee/w0` contains the tested implementation `a8cfd3c`.
- Remote `main` still `c525557a59b91c36652052776110afe033afdf37`; untouched.
- Working tree clean. Reports CMP-01-01 through CMP-01-04 preserved untouched.
- Upload is source transport, NOT acceptance. No polling for another assignment from here.
