# Aditya Jee checkpoint journal

Append dated checkpoints with ticket, source commit, actual evidence, decisions and next step. Do not append to another agent's journal.

## 2026-09-06 — CMP-01 milestone 1 — READY_FOR_REVIEW (milestone only)

Base `460da9252808ad564384b509b48eef2218b08c5c`, branch `agent/aditya-jee/w0`, implementation commit
`c05a79eeddc78353f05011e2a00f6603de9123ff`. Reports and memory land in a separate metadata-only commit.

Verified starting state before any edit: clean tree, branch and HEAD matched the dispatched base, three
worktrees listed (cocurrent-live [main], cocurrent-aditya, cocurrent-aditya-jee), no remote configured.

Built `apps/companion/proof/`, a labelled zero-dependency Node proof harness, because FND-01 has not
landed and creating a root toolchain would trespass on Aditya's ownership.

Decisions and their reasons:
- Overlay computed as saved working state versus baseline tree B, never `git diff HEAD`. Both failure
  directions are asserted as negative controls.
- `git status` is banned from capture code because it refreshes and rewrites the participant index.
  Index bytes are hashed immediately before and after capture and asserted equal.
- Deliberate fixture edits are applied before the preservation baseline is observed, so preservation is
  measured across the capture call only, never across the setup.
- One `git cat-file blob` spawn per shared path is accepted for pilot-sized overlays; `--batch` is the
  recorded upgrade path.

Evidence: `node --test` exit 0 (27/27); snapshot schema validation exit 0 with negative control rejected;
`run-proof.sh` exit 0; validate_pack, simulate_graph, validate_schemas and `git diff --check` all exit 0.
`pnpm typecheck`/`pnpm test` recorded not_run — FND-01 absent, and an absent command is not a pass.

Not proved and not claimed: Chokidar timing, atomic-save and dropped-event recovery, blob upload, wire
sequencing, reconnect, IPC, native client behaviour, product end-to-end.

Two contract requests raised to Aditya (Snapshot `limitations[]`; deletion `mode` semantics). Neither
blocks the next milestone.

Next: wait for coordinator review and the next accepted baseline before CMP-02.

## 2026-09-06 — CMP-01 milestone 1 correction FIX-01 — READY_FOR_REVIEW (milestone only)

Foundation `460da9252808ad564384b509b48eef2218b08c5c`, branch `agent/aditya-jee/w0`. Continued from
reviewed implementation `c05a79e` and report HEAD `2026da1`. Correction implementation commit
`611a850efbf759292bd2ca63ec61ab674d2bf001`; a report-only commit follows it.

Verified before editing with `git --no-optional-locks status`: branch, HEAD `2026da1` and a clean tree,
exactly as the dispatch expected. The shared clone had advanced on other branches (main `c525557`,
`agent/aditya/w0` `41e2059`, plus new `cocurrent-aditya-2` and `cocurrent-publish` worktrees). None of it
was imported, reset or merged; only my branch was touched.

Corrected three coordinator findings:
- R1: ancestor directories are classified before the leaf, so a symlinked or unreadable ancestor blocks
  descendants from becoming upserts *or* deletions. Reads use an `O_NOFOLLOW` descriptor validated by
  `fstat`, with a post-read `dev`/`ino` ancestor re-check. The directory-swap window is narrowed, not
  closed, and that is stated in the source, the README and the report rather than glossed over.
- R2: only `ENOENT` is verified absence. Every other errno refuses and makes the capture ineligible, so a
  filesystem error can never be published as a deletion. Real deletions stay correct.
- R3: the aggregate budget is charged only for included changed bytes, after the baseline comparison, and
  the final total is re-derived from the emitted upserts. Per-file bounding is separate and still caps the
  allocation, so the reordering did not permit an unbounded read.

Design consequence worth keeping: a single flat "unsupported" list was wrong. Deterministic policy
refusals (`limitations`) leave a capture eligible; undeterminable state (`refusals`) must not. `buildSnapshot`
now refuses ineligible overlays outright, so an unsafe capture cannot be presented as a wire snapshot.

Evidence: 47/47 tests pass; `run-proof.sh` exit 0; the unmodified coordinator diagnostic exits 0 with all
three cases passing; validate_pack, simulate_graph and validate_schemas exit 0; CMP-01-02.json validates
against the real AgentReport schema. The new regressions were replayed against reviewed SHA `c05a79e` in a
temp `git archive` checkout: 4 pass, 15 fail, of which 11 are genuine defect reproductions and 4 are field
renames I explicitly do not claim as findings. `pnpm typecheck`/`pnpm test` stay `not_run`.

Also fixed the extra EOF blank line the review flagged at line 37 of this file, in this commit rather than
by rewriting the previous one.

Next: wait for coordinator acceptance and the next bounded dispatch. Do not start CMP-02, the watcher or
transport work, and do not import Aditya's bootstrap.

## 2026-09-06 — CMP-01 FIX-01 uploaded to origin

Push authorization changed by explicit user instruction, superseding the foundation's no-push default for
my own branch. Verified `origin` is `https://github.com/Rohilalala/cocurrent-live.git` before pushing.

`git push -u origin agent/aditya-jee/w0` exit 0, created the remote branch. Verified server-side with
`git ls-remote origin refs/heads/agent/aditya-jee/w0`, which returned `526851c4b82d0199e7c66854514487a7704d712d`,
identical to local HEAD; the local `origin/` ref agreed after fetch. Remote `main` was
`c525557a59b91c36652052776110afe033afdf37` and I did not touch it. No force, no merge, no other agent's branch.

Standing rule from here: one branch for all corrections, commit then push every iteration, verify the remote
ref against local HEAD before reporting success. Upload is not acceptance; still waiting on coordinator review
before any new milestone.

## 2026-09-06 — CMP-01 milestone 1 correction FIX-02 — READY_FOR_REVIEW (milestone only)

Foundation `460da92`, branch `agent/aditya-jee/w0`. Continued from reviewed implementation `611a850`;
local HEAD at start was `f51100a`, which is the dispatch's expected `526851c` plus my upload-record commit
made after the review was written. `ls-remote` already showed the branch at `f51100a`, so the previous
checkpoint was already uploaded and no pre-push was needed. Correction implementation `da290c04d538a6df3080a8b9925a9e903006fe82`.

R1-R3 were verified fixed by the coordinator and are preserved; nothing restarted.

R4 corrected. The lesson worth keeping: I classified skipped paths by *why* they were skipped, deterministic
versus unknown, when the question that actually matters is *whether the omission carries meaning*.
Determinism is a property of the refusal; relevance is a property of the path. A tracked file turned binary
is deterministic and highly relevant, and under the old rule it vanished from a snapshot whose manifest hash
matched the unchanged capture. Now split by scope: `excluded` harmless, `unsupported` complete-but-ineligible,
`refusals` neither. `complete` and `eligible` are documented as distinct, and neither is coverage.

Resisted the tempting shortcut: the emission tests failed once worktree A became ineligible, and the easy fix
would have been to relax the eligibility rule. Split the fixture instead
(`applyWorktreeACases(root, {unsupported:false})`), which is what the review asked for.

Also fixed a latent identity bug found in the required reading rather than in the finding: my sorting used
JavaScript's default string comparison, which orders by UTF-16 code unit and reverses a non-BMP path against
U+E000..U+FFFF. Added `compareCodePoints` and a real BMP-versus-astral file fixture, per
snapshot-contract-clarification-01. Reported separately from R4 so the provenance stays clear.

Contract proposal revision 3 **withdraws** revision 2's claim that all limitations grant eligibility. Being
explicit that I got that wrong, rather than quietly rewriting it.

Evidence: 59/59 tests; run-proof exit 0; new diagnostic exit 1 on the reviewed SHA and exit 0 on the
correction; original diagnostic still 3/3; validate_pack, simulate_graph, validate_schemas exit 0; report
validates against the real AgentReport schema; foundation-to-final-HEAD whitespace check exit 0. `pnpm`
remains not_run.

Next: wait for coordinator review. No CMP-02, watcher or transport work. Upload is transport, not acceptance.

## 2026-09-06 — executor takeover: Aditya 3 assumes the aditya-jee assignment

Human transferred this assignment from Aditya Jee to me, Aditya 3, in the same local worktree. Recording it
before touching source, because a silent change of hand is the thing that makes a report untrustworthy later.

Reconciled first, did not reset: worktree clean, HEAD `2818ffc`, branch `agent/aditya-jee/w0`, origin
`https://github.com/Rohilalala/cocurrent-live.git`. Matches the coordinator's checkpoint exactly, so there was
nothing newer to preserve and no evidence of a competing writer.

Kept the machine-readable ID `aditya-jee` everywhere the approved schema enumerates it. Renaming it to
`aditya-3` would have meant editing a shared schema I do not own, to solve a labelling problem that plain
text solves. Attribution lives in the human-facing prose instead.

Re-ran the accepted proof on MY toolchain before changing anything, because the predecessor recorded node
v26.3.0 and this session has v24.20.0: 59/59 pass, both snapshots schema-valid, run-proof exit 0. An inherited
green result is not evidence on a different interpreter.

Next: CMP-01 milestone 2, the bounded manual repeat-capture/recovery proof. No watcher, transport, SQLite,
IPC or TypeScript work.

## 2026-09-06 — CMP-01 milestone 2: repeat-capture and recovery proof (Aditya 3)

Built the bounded proof that an explicit full scan, run again after the fact, recovers the whole saved
state relative to B: after an atomic rename, after a stretch with no observation at all, across a commit
on the descendant branch, and out of a detour through source the pilot cannot represent.

Did not modify `lib/capture.mjs`. The dispatch allows fixing real defects that surface inside the slice;
none did, and inventing one to look productive would have been worse than a small diff. The work is one
new test file, an opt-in fixture addition, and the wiring for both.

Two things I got wrong and fixed:

The sibling-worktree assertion failed first time. I had compared the whole observed state, and `git
show-ref` reads the SHARED common ref store, so worktree A's deliberate commit legitimately shows up in
worktree B's ref listing. The assertion was wrong, not the capture. Compared the sibling by its own HEAD,
private index digest and files instead, and wrote it down as a landmine.

I nearly put the committed symlink and gitlink straight into the shared baseline. That would have made
every fixture ineligible and broken the R1 test, since `baseline_symlink`/`submodule` are classified
before the ancestor walk. Made them opt-in instead, and the milestone 1 manifest hashes came out
byte-identical, which is how I know the existing case matrix was left alone.

Checked the new tests are not vacuous rather than trusting green: four mutations of `lib/capture.mjs`,
each failing exactly the tests that should catch it. Re-ran the accepted suite on node v24.20.0 before
editing anything, because the predecessor recorded v26.3.0 and an inherited pass is not evidence on a
different interpreter.

Raised, did not decide: baseline B can itself contain unrepresentable source, which makes every capture of
such a project permanently ineligible. That follows from the accepted R4 rule rather than contradicting
it, so I flagged it for Coordinator 2 and Aditya instead of widening `excluded` to make it go away.

Evidence: 71/71 tests; run-proof exit 0; both milestone 1 snapshot hashes unchanged; validate_pack,
simulate_graph, validate_schemas exit 0; report validates against the real AgentReport schema;
foundation-to-implementation-HEAD whitespace exit 0. `pnpm` and the coordinator diagnostics remain
not_run, with reasons. No watcher, transport, SQLite, IPC or TypeScript work was started.

## 2026-09-06 — CMP-01 milestone 2 accepted; holding for a shared-dependency dispatch

Coordinator 2 independently reviewed CMP-01-04 and accepted the bounded recapture/recovery milestone at
implementation `20e7c1f`, report/upload HEAD `d4618ba`. No source correction requested. Metadata-only
checkpoint: no new implementation, no new numbered report, CMP-01-04 preserved as submitted.

Worth recording precisely, because it is the kind of thing that rots into a false claim: the coordinator
ran the original unmodified R1-R3 and R4 diagnostics and both pass. That is COORDINATOR evidence. My
CMP-01-04 `not_run` entry for those scripts was honest when written and stays honest — I have still never
run them, and the acceptance does not convert their result into mine. Same for my four mutation
experiments, which remain agent-reported and were not independently rerun. Kept both provenances explicit
in MEMORY rather than flattening everything into "verified".

Both of my raised observations were ruled on. The sibling-ref correction is accepted, with a boundary I
wrote down: within a single capture interval, `refs` is still asserted unchanged. It would have been easy
to read the ruling as general permission to compare less, and it is not. The baseline symlink/gitlink
ineligibility is accepted as an explicit limitation of fixed B plus current policy — conservative refusal
stays, no new exclusion and no wire field, and no rescan will ever clear it. Coordinator 2 handed
Coordinator 1 the baseline-compatibility proposal; that is not mine to implement.

The next code step is blocked on a real prerequisite, not on my availability: the reviewed shared
toolchain plus an exact adoption dispatch. Aditya's FND-01 first correction `e28398e` is accepted, but the
newer shared-boundary implementation `6889480` needs F5-F8 corrections before any consumer adopts it, so I
must not consume it. My worktree still has no workspace, which is why the pnpm/TypeScript `not_run`
entries remain accurate rather than stale. Not importing that branch, not inventing a parallel toolchain,
not creating a monitor or polling for it.

Status moved to NEEDS_DISPATCH. Milestone 2 is accepted; the ticket is not.

## 2026-09-06 — capture consistency and preservation audit (Aditya 3)

Audited the real capture path rather than adding features to it. The whole audit hangs off one structural
fact: the working set is enumerated ONCE, then paths are visited one at a time. Everything interesting
lives in that gap.

Went in expecting to find a bug and did not find one. What I found instead was a silent claim: the proof's
own module header and README never said the manifest is not an atomic filesystem snapshot, even though
docs/SNAPSHOTS.md line 11 has said so all along. A future adapter author reading `files[]` could have taken
it for a single-instant view of the worktree. That is the defect the dispatch's invariant is actually
about, so I fixed it where a consumer will see it and pinned every case by test. Comments only in
capture.mjs — and I checked that claim rather than asserting it: the filtered diff has no non-comment line,
and both snapshot manifest hashes came out unchanged.

Resisted turning rows 5-7 of the matrix into a "fix". A whole-capture re-verification pass would have
upgraded the guarantee and changed eligibility semantics, which is policy I was not given. Demonstrating
the limitation and writing it down is the honest move; the tests assert what the code promises, not a
stronger guarantee I would have liked it to make.

Found one thing genuinely new: baseline-unrepresentable source is wider than the accepted symlink/gitlink
tree modes. An unchanged binary or oversize blob committed in B keeps every capture permanently ineligible,
and no rescan clears it. Retained the conservative refusal exactly as-is rather than widening an exclusion
to make it go away, and routed it as evidence for the decision Coordinator 1 already holds.

The mutation table is the part I would want a reviewer to read closely. The fourth mutation was NOT caught
on the first run: my mode test flipped the bit before that file's own lstat, so it could not tell the leaf
lstat from the post-read fstat and did not test the claim its own name made. I added a chmod-during-read
test, reworded the weaker one to claim only what it proves, and re-ran the identical mutation until it
failed. Reported the miss in the report, because a mutation table that only shows successes proves nothing.

Also read the two coordinator decision notes for boundary context only. They confirm shared work has moved
well past my historical 6889480 note and that there is still no accepted consumer-baseline dispatch. Said
that plainly instead of adopting anything or waiting on a stale SHA, and recorded the Node 24.20.0 /
pnpm 10.11.0 / Vitest target for whenever adoption is actually dispatched.

Evidence: 88/88 tests; run-proof exit 0; both manifest hashes unchanged; validate_pack, simulate_graph,
validate_schemas exit 0; whitespace checks exit 0; report validates against the real AgentReport schema.
pnpm/TypeScript, the coordinator diagnostics, watcher scheduling, wire sequence enforcement, transport and
native integration all remain not_run with reasons.

Stopping here. Next step needs an exact dependency dispatch, not more tests against unchanged source.

## 2026-09-06 — local capture scheduler (Aditya 3)

Built the piece that decides WHEN to capture, and deliberately nothing else. The interesting work was
subtraction: no Chokidar, no sequence counter, no baseline selection, no server claim. Each of those is a
line I could have crossed while "being helpful" and each would have created a second authority over
something that is not mine.

The sequence one is the sharpest. A process-local counter would have been three lines and looked
reasonable, and it would have quietly become a second session authority contradicting the server's
monotonicity rules. The scheduler therefore has no sequence field at all — structural, not a comment.

Two honest limits went into the code rather than into a footnote. The 2s maximum delay bounds when work is
REQUESTED, not when a capture STARTS: with one capture at a time and a slow callback, a 2s start is not
promisable, so I said that in the module header, the README and a test instead of implying otherwise. And
an in-flight capture is not cancellable, so stop and rebind await it and drop the result by generation
check, with the suppression counted rather than silent.

The failure policy took a moment's thought. Draining the pending flag after a failure looks symmetric and
is wrong: a failing callback plus arriving events retries back-to-back. Retaining the dirty state and
letting the next trigger or the 30s sweep drive it is the version that cannot spin. The mirror decision —
consuming the pending flag when a capture STARTS — came out of the same test run, because otherwise every
success queued a redundant second capture.

Two of my first test expectations were wrong, not the code: triggers arriving during a capture MUST
coalesce into one, and rebind's own reconcile legitimately becomes pending while the old capture drains.
Fixed the assertions to test the actual contract rather than bending the code toward a nicer-looking
trace.

For the second dispatch running, a mutation escaped my tests first time: my busy-spin test never actually
constructed the case its name described. That is the pattern to watch — a test named for a scenario it
does not build. Added the real case, re-ran the identical mutation until it failed, and reported the miss.

Evidence: 110/110; run-proof exit 0; both manifest hashes unchanged; validate_pack, simulate_graph,
validate_schemas exit 0; whitespace exit 0; report validates against the real AgentReport. Chokidar,
persistence, transport, IPC, native and TypeScript gates all remain not_run with reasons.

Stopping at completion, not polling. The Chokidar adapter needs its own dispatch because it adds a
dependency I may not add on my own.

## 2026-09-06 — SCH1/SCH2 corrections and the real Chokidar event source (Aditya 3)

Reproduced both reported defects before touching either, because a fix for a defect you have not seen fail
is a guess. SCH1 printed onResult=1 onError=0 for reject(false), reject(0) and reject(''); SCH2 printed
three captures started with two concurrent. Both exactly as the coordinator described.

SCH1 is the more embarrassing of the two and the more instructive: I had encoded "did it fail" in the
failure's value. `?? ` only rescues null and undefined, so every other falsey rejection sailed through the
truthiness check as a success. The fix is a separate boolean, and I extended it one layer outward — onError
now always receives a real Error, so a consumer writing its own `if (failure.error)` cannot repeat my
mistake. The raw value is still there on `thrown` for anyone who wants it.

SCH2 was a sequencing error I had reasoned about and got backwards. I had released `busy` before invoking
the consumer, thinking the callback should see an idle scheduler. Holding `busy` across the callback is the
correct invariant: a reentrant trigger then coalesces into the pending slot, which is what the contract
already promised for every other trigger. The tempting wrong fixes were to ignore requests made from inside
a callback, or to forbid calling back in at all; both would have made the scheduler lie about its contract.

While there I noticed a throwing consumer would either wedge the scheduler or become an unhandled
rejection, so that is counted now rather than left as a trap.

The watcher was mostly an exercise in refusing to overreach. It would have been easy to add a
lead-allowlist parameter and let the ignore predicate quietly become capture scope. captureOverlay has no
such contract, so faking one would have meant a watcher filter silently deciding what a snapshot contains.
I labelled the predicate an event/resource filter, reused the exported isExcludedPath so the two policies
cannot drift, and reported the real capture-scope question to Coordinator 1 instead. Same restraint on git
metadata: I could have guessed at .git paths, but a linked worktree's .git is a file and refs live in the
common dir, so I documented that transitions are recovered by the 30s sweep and kept notifyTransition as an
explicit signal.

The 30s test is deliberately slow and I kept it. Everything else runs on an injected clock or a shortened
sweep, so without one real-elapsed case the default cadence would have been asserted only by construction.
It measured 30378ms. That is the difference between claiming a cadence and having run it.

Adding a package manifest had a consequence I did not anticipate: it pulled apps/companion into the root
oxlint scope, where it was the only package producing findings — 17 of them, one a genuine dead parameter
on gitBuffer. Fixed all of them rather than reporting a failing gate, and confirmed the 131 tests and both
manifest hashes were unchanged by the cleanup.

Evidence: 131 + 17 tests; the pre-fix replay failing exactly the right 11; lint, format, planning, schema
and whitespace checks all 0; report validates against the real AgentReport. Root lockfile adoption left
uncommitted as a proposal; the candidate was never merged.

## 2026-09-06 — demo capture wrapper: publishing snapshots with matching blobs (Aditya 3)

Deadline work, so I picked the design that makes the guarantee impossible to violate rather than the one
that would have been quickest to write.

The obvious shortcut was to build the manifest, then walk the paths again and write blobs. That publishes a
lie the moment a file changes between the two reads — a manifest and a blob that disagree, which is exactly
the corruption the dispatch called out. Instead I added a small optional `onBytes` sink to captureOverlay
so the publisher receives the exact bytes each digest was computed from, from the same descriptor. No
second read exists to race. The sink is additive, and the two snapshot manifest hashes coming out
unchanged is how I know I did not disturb the accepted capture core.

The subtler trap was serialization. My own scheduler's consumer callbacks are synchronous and not awaited —
I wrote that, and I nearly walked into it anyway by reaching for an async onResult. It would have looked
fine and would have let publication escape the single serialized operation. Putting the async work inside
the capture callback, which the scheduler already awaits, needed no lifecycle change at all.

Three test bugs of mine, no code bugs: a helper returning the manifest instead of the pair, and an
assumption that the first publication was the only empty one. start() and watcher-ready each reconcile, so
an idle tree publishes twice. I considered deduplicating identical overlays and decided against it — on a
quiet tree that would make the 30s sweep produce no callback at all, which for a demo reads as broken.
Wrote the reasoning down rather than leaving it to be rediscovered.

Pushed a runnable wrapper mid-way so C1 was not blocked, then finished the gates. One oxlint finding, from
an `__internals` export nothing imported; deleted rather than configured around.

Evidence: 131 proof (hashes unchanged) + 29 real-dependency tests; lint, format, planning, schema and
whitespace all clean. Not proven and not claimed: transport, admission, sequence durability, blob retention,
Linux. And publishing blobs alongside a manifest makes the pair coherent — it does not make the manifest an
atomic filesystem snapshot, and I said so in the report rather than letting the demo imply it.

## 2026-09-07 — demo shutdown drain and physical state containment (Aditya 3)

Two real defects, both mine, both found by someone else running my code harder than I had. Reproduced each
myself before editing rather than trusting the report — my numbers came out identical to C2's, which is the
only way to know we were looking at the same thing.

The stop() one is a design mistake I can name precisely: I built a wrapper around a scheduler whose stop is
synchronous and returns nothing, and then wrote a stop() that awaited the watcher and called that draining.
Closing the door is not the same as waiting for the people inside to leave.

The fix took two attempts and the first one is the interesting part. I guarded the drain with an
`insidePublication` boolean, re-ran the probe, and it still showed stop resolving early. The boolean was
answering the wrong question: it says "a publication is running", which is equally true when an external
caller stops us mid-flight — exactly the case the drain exists for. AsyncLocalStorage answers the actual
question, "am I on that publication's stack". I would not have caught that by reading my own code; the
probe caught it, which is why I re-ran it instead of assuming the patch worked.

The containment one is more embarrassing because I had written the guard and believed it. path.resolve
normalises text and nothing else, so a symlinked alias walked straight through it and put a blob store
inside participant source — which would then have fed itself back into the next capture. Resolving
physically was the fix; resolving Git storage through Git rather than looking for a `.git` substring was
the other half, because a linked worktree's .git is a file and the private dir hides under the common one.

I deliberately did not refuse symlinked ancestors wholesale, even though it is the more paranoid-sounding
option: on macOS the temp directory itself is behind /var -> /private/var, so that rule would reject every
legitimate state directory on the platform. Better a correct resolution than a rule that looks strict and
is unusable.

One prior assertion of mine had to go: the test that a stateDir containing a literal `.git` segment is
refused. It encoded the defective rule. Replacing rather than quietly deleting it, and saying so.

Tried to replay the new regressions against the pre-fix module and it hung instead of failing — a
non-draining stop leaves a watcher alive so node --test never exits. Recorded that as not_run with the
reason rather than dressing a hang up as a red test.

Evidence: 131 proof with hashes unchanged, 36 package tests, lint/format/planning/schema/whitespace clean.
Pushed the fix before writing the report so C1 was not waiting on my prose.
