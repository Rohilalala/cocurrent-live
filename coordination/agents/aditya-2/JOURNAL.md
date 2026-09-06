# Aditya 2 checkpoint journal

## 2026-09-06 — RUN-01 first milestone, private Git assembly

**Source.** Worktree `outputs/cocurrent-aditya-2` verified clean on `agent/aditya-2/w0`;
`git rev-parse launch-v0.2.1^{commit}` = `c525557a59b91c36652052776110afe033afdf37`, equal to HEAD at
start, so no reconciliation was needed. `git worktree list` showed the four sibling worktrees; none was
entered.

**Read.** Root AGENTS.md, START-HERE.md, docs/PRODUCT-RULES.md, VERIFICATION.md, SNAPSHOTS.md,
SECURITY.md, TEST-PLAN.md, ENGINEERING.md, CONTRACTS.md, REPOSITORY-MAP.md, coordination/PROTOCOL.md, the
build-workflow / contract-change / handoff skills, prompts/aditya-2-W0.md, own memory/status/journal, the
Snapshot / Candidate / Finding / AgentReport definitions from `specs/protocol.schema.json`,
`specs/check-profile.schema.json` and `scripts/probe_git.py`.

**Commands and exits.**
- `python3 scripts/validate_pack.py` → 0; `python3 scripts/simulate_graph.py` → 0; `git diff --check` → 0.
- `python3 -m venv .venv-planning` + `pip install -r requirements-planning.txt` → 0 (needed network).
- `.venv-planning/bin/python scripts/validate_schemas.py` → 0, allPassed true.
- `node --test apps/runner/proof/assembly.test.mjs` → 0, 10/10 pass.
- Four mutation runs in a scratch copy → exit 1 each, failing exactly the intended test.

**Decisions taken (mine, within ownership).**
- Node stdlib ESM proof under `apps/runner/proof/`, explicitly permitted by the dispatch while the
  FND-01 TypeScript workspace is pending. Labelled a proof in README and directory AGENTS.md.
- No new dependency and no root manifest touched, so nothing lands in Aditya's lockfile.
- All git access funnelled through one `git.mjs` boundary so the safety properties are auditable in one
  place rather than at each call site.
- Baseline reaches the private store via a read-only local fetch, not by reusing the participant's object
  store, so the participant repository has exactly one read-only interaction.
- Evidence stays in `coordination/reports/aditya-2/`; `evidence/` is coordinator-owned and was not touched.

**Real failure hit and fixed.** Deletions could not be represented: `update-index --force-remove` (and
`--cacheinfo`) require a work tree and exit 128 against a bare store. The first two fixtures contained no
deletion, so the suite passed while this was broken — the delete cases exposed it. Replaced with one
batched `update-index --index-info` write, and tightened path validation to reject all control characters
because that record format is tab-delimited.

**Commits.** `99edfac9c0dac1226394f2c559a90e112e74100b` (milestone gate: disjoint, same-line, preservation)
then `bc6537757640c2e5a9e2515c32de01d952dcb8b8` (extended cases + the deletion fix). A separate report-only
commit follows; it is not the tested implementation commit. No push, no remote, no bundle needed for local
review.

**Assumptions still outstanding.** The runner's assembly ordering and baseline resolution currently take
inputs that `Candidate` cannot express (requests R1 and R2). Until Aditya rules, the proof passes them in
directly, which is fine for a fixture but is not a shipping design and is flagged as such.

**Next action.** Await coordinator review and R1-R4. Independent follow-on work needing no shared
dependency: linked-worktree baseline source, rename/rename and directory-vs-file cases,
`baseline_mismatch` test coverage. Do not start RUN-02 Docker execution before the interface review.

## 2026-09-06 — RUN-01 milestone 1 correction FIX-01 — READY_FOR_REVIEW (milestone only)

Foundation `c525557a59b91c36652052776110afe033afdf37`, branch `agent/aditya-2/w0`. Continued from
reviewed implementation `bc65377` and report HEAD `69f8de4`, both verified with
`git --no-optional-locks status` before editing: clean tree, expected HEAD. Correction implementation
commit `5fb5a7ecb7f8598f450dd302c09fda3cf79a6194`; a report-only commit follows.

Ran the coordinator diagnostic unmodified against the reviewed source FIRST and reproduced all six
failures, then corrected, then reran the same unedited script: 6/6, exit 0.

- A1: pinned the verified baseline (and optional project/epoch) into a runner-owned context file in the
  private store, and admitted every snapshot against that pin before any write. The old check only asked
  whether the commit existed, and fetching B brings every ancestor with it.
- A2: NUL-terminated Buffer records through `update-index -z --index-info`, verified empirically in a
  bare store before relying on it, plus exact `ls-tree -r -z` lookups instead of `<tree>:<path>`.
- A3: enforced the authoritative `specs/protocol.schema.json` before any Git write, via a proof-only
  interpreter that throws on unimplemented keywords, with a 39-fixture Python parity gate.

Judgement worth keeping: I kept `writeSnapshotCommit`'s four-argument signature deliberately, putting the
pinned baseline in store state rather than the call. That is the honest fix (import verification and
admission were disconnected, not under-parameterised) and it also means the coordinator's diagnostic still
links without being edited to manufacture a pass.

Also corrected my own overreach from revision 1: `candidateIdentity` sorts bare hashes while
docs/VERIFICATION.md says session-ID order. Marked PROVISIONAL in source with a test proving the two
orderings genuinely disagree, and withdrew the Candidate-widening requests in favour of a resolved
RunnerJob. Narrowed the earlier "Snapshot needed no change" claim, since Aditya Jee's limitations and
deletion-mode requests are still open.

Found and recorded a real cross-language hazard: Python `re` lets `$` match before a trailing newline and
JavaScript does not, so the two validators disagree on trailing-newline input to anchored patterns. The
proof is the stricter side; the shared validator must pin this explicitly.

Evidence: 71/71 Node tests; parity 39 compared / 38 agree / 1 declared divergence; `run-proof.sh` exit 0;
diagnostic exit 1 before and 0 after; validate_pack, simulate_graph, validate_schemas and
`git diff --check c525557..5fb5a7e` all exit 0; RUN-01-02.json valid against the real AgentReport schema.
`pnpm typecheck`/`pnpm test` and all Docker work stay `not_run`.

Next: wait for coordinator acceptance and a new dispatch. Do not start RUN-02 or W1, do not import
Aditya's FND-01 bootstrap, do not advance the shared baseline.

## 2026-09-06 — RUN-01 milestone 1 correction FIX-02 (A4) — READY_FOR_REVIEW (milestone only)

Foundation `c525557a59b91c36652052776110afe033afdf37`, branch `agent/aditya-2/w0`. Continued from
reviewed implementation `5fb5a7e` (A1-A3 ACCEPTED in tested proof scope) and report HEAD `4ede1e3`,
both verified with `git --no-optional-locks status --short` before editing: clean tree, expected HEAD.
A4 implementation commit `02393e3f79723653689377e88a5af46c8cbef388`; a report-only commit follows.

Coordinator 2 now owns my review; Coordinator 1 keeps shared contracts through Aditya.

A4: admission ordered manifest paths with JavaScript's `<=`, which compares UTF-16 code units, while
the rule is Unicode code point. Confirmed the disagreement independently before touching code —
`src/U+FFFD.ts` sorts before `src/U+1F600.ts` by code point and by Python, and after it by code unit,
because the astral character is a surrogate pair. So the reviewed code rejected the valid companion
order and accepted the reversed, correctly re-hashed one.

Fixed by comparing UTF-8 bytes, whose order is exactly code-point order and which are the same bytes
already written into the index record, so ordering and encoding cannot drift apart. Marked provisional
pending the approved shared comparator; nothing was copied from the companion and no shared package
was added.

Judgement worth keeping: an invalid manifest is REFUSED, not quietly re-sorted. `manifestHash` covers
the files array as submitted, so sorting it during admission would silently change the identity the
participant sent — the convenient fix would have been the wrong one, and there is now a test asserting
the submitted array survives the refusal untouched.

Audited every path comparison on the boundary rather than patching only the reported line: the capture
helper and its enumeration sorts and the reported conflict paths were changed too, while `assemble`'s
session ordering was deliberately left alone with the reason recorded inline (session IDs are bounded
ASCII). Deliberately did not turn this into a generic protocol refactor.

Found one extra defect on the same boundary: unpaired surrogates have no UTF-8 encoding, so
`Buffer.from` replaces them with U+FFFD, silently renaming the file exactly as the A2 quoting defect
did and collapsing two distinct paths onto one sort key. `validatePath` now refuses them.

Evidence: 80/80 tests; parity 39 compared, 38 agreements, disclosed trailing-newline divergence
preserved and NOT edited to manufacture equality; FIX-01 coordinator diagnostic still 6/6 unmodified;
validate_pack, simulate_graph, validate_schemas and `git diff --check c525557..HEAD` all exit 0;
RUN-01-03.json valid against the real AgentReport schema. Replay against `5fb5a7e`: 63 pass, 7 fail,
of which only 4 are genuine A4 reproductions — 2 are message wording and 1 is the missing export, and
I said so rather than inflating the count. pnpm/TypeScript, Docker, image, resource, cancellation and
end-to-end all stay `not_run`.

Upload: push is now authorized for my own branch. `origin` verified as
`https://github.com/Rohilalala/cocurrent-live.git` before any push. The RUN-01-02 checkpoint `4ede1e3`
was absent from the remote, so it was uploaded first, then the A4 implementation, then the reports.
No force push, no main push, no history rewrite, no cross-agent merge.

Next: wait for Coordinator 2. Next proposed bounded milestone is the linked-worktree baseline source
plus the rename/rename and directory-versus-file assembly cases.

## 2026-09-06 — RUN-01 milestone 2 — READY_FOR_REVIEW (this milestone only)

Foundation `c525557a59b91c36652052776110afe033afdf37`, branch `agent/aditya-2/w0`. Continued from the
ACCEPTED A1-A4 implementation `02393e3f` and report HEAD `e258d502`, both verified clean before editing.
Milestone-2 implementation commit `f4bb081fc8225dee8a0586b60066c38119539fcc`; report commit follows.
Ran and recorded on Node v24.20.0 explicitly rather than reusing the earlier Node 26 result.

Probed Git's real semantics before designing any fixture, which was the right call twice over:

- An early zsh probe helper silently failed with `bad substitution`, so its synthetic commits were
  identical to B and it reported a rename/rename as a clean merge. Re-probing through the actual proof
  modules in Node showed the opposite: Git detects renames through delete+add synthetic commits and
  produces a genuine `CONFLICT (rename/rename)`. I nearly recorded a fabricated Git behaviour from a
  broken shell probe.
- The file/directory conflict relocates the loser to `<path>~<commit sha>`. That name is not stable
  across runs, so the test asserts the base-path prefix and the conflict class instead of pinning it.

Found and fixed one real implementation defect that this layout reproduces: `participantState` read the
private index at `<root>/.git/index`, but a linked worktree's `.git` is a file, so the index is at
`<commonDir>/worktrees/<name>/index`. It threw ENOTDIR on every linked participant, meaning the
preservation gate could never have run on the shared-laptop layout the pilot actually targets. Replayed
old versus corrected on the same fixture and recorded both outcomes.

Corrected my own assumption mid-work rather than bending the test: I expected an advanced worktree branch
tip to be present in the private store after import. It is not — the import names `refs/heads/main`, so
that tip never arrives at all. The test now asserts the observed behaviour, which is stronger than what I
had assumed, and admission still refuses on the pin regardless of what the fetch brought.

18 new cases across linked-worktree baseline, preservation, renames, file-versus-directory and
determinism; all 80 previously accepted tests retained. 98/98 pass. Parity unchanged at 39 compared and
38 agreements with the disclosed stricter-JS newline rejection untouched. Original A1-A3 diagnostic still
6/6. validate_pack, simulate_graph, validate_schemas and `git diff --check c525557..HEAD` all exit 0.
pnpm/TypeScript, Docker/image/resource/cancellation/check execution and end-to-end all stay `not_run`.

Kept scope honest: the capture helper is synthetic proof support and is NOT the product companion, which
Aditya 3 owns. FND-01 `6889480d` is not adopted; it needs F5-F8. Coordinator 1's RunnerJob and image
decisions are coordination decisions, not reviewed implementations, and none was consumed.

Next: wait for Coordinator 2. Uncovered runner-side work worth proposing later: symlink and submodule
overlay entries, and a dedicated executable-mode change and conflict control.

## 2026-09-06 — RUN-01 milestone 3 (file-mode boundary) — READY_FOR_REVIEW (this milestone only)

Foundation `c525557a59b91c36652052776110afe033afdf37`, branch `agent/aditya-2/w0`. Continued from the
ACCEPTED milestone-2 implementation `f4bb081f` and report HEAD `d204439a`, both verified clean before
editing. Milestone-3 implementation commit `da24543f0bc3a350efa448dc16b1ce1b882f0fa5`; report commit
follows. Recorded on Node v24.20.0 and git 2.50.1.

Probed Git and my own admission path before writing anything, and it changed the shape of the work:
modes 120000 and 160000 were ALREADY refused with `schema_invalid` for both upsert and delete, because
A3's complete-schema check runs before any Git write. The dispatch said not to manufacture a change if
behaviour is already correct, so I wrote no code for case 1 and locked the behaviour down with tests
instead — including the real schema validator as an independent oracle, so the refusal is not merely
self-attested by my own admission path.

Kept the limitation honest rather than letting the refusal imply more than it does: there is an explicit
test showing that bytes which would be a symlink's blob, submitted as `100644`, are accepted as a
regular file. Refusing the wire modes is admission coverage, not symlink or submodule support, and
nothing in these fields can establish filesystem provenance. Baseline symlink/gitlink eligibility is
Coordinator 1's proposal and I did not extend into it.

The non-obvious technical point: a mode-only change leaves the blob oid untouched, so byte equality
cannot prove it. The tests assert tree mode AND blob-oid identity together. The same fact means any
drift detection by content digest alone would miss a chmod entirely — which is exactly the bug I found
in my own `participantState`, whose file map recorded digests only. It now records digest and mode, and
a test proves it notices a deliberate fixture chmod whose digest is unchanged.

Chose the conflict controls from observed behaviour rather than assumption. Mode change versus content
edit on the same file merges CLEANLY (mode from A, content from B), so that is asserted as clean
composition, and genuinely conflicting controls were used instead: mode change versus deletion gives
modify/delete, and incompatible content with differing modes gives a content conflict. With only two
supported modes and a single baseline there is no divergent mode/mode conflict, and I did not invent one.

Evidence: 115/115 tests; parity unchanged at 39 compared and 38 agreements with the disclosed
stricter-JS newline refusal untouched; validate_pack, simulate_graph, validate_schemas and
`git diff --check c525557..HEAD` all exit 0; RUN-01-05.json valid against the real AgentReport schema
with FormatChecker. pnpm/TypeScript, containers, approved-check execution, image, resource limits,
cancellation, native and end-to-end all stay `not_run` with reasons.

FND-01 `6889480d` remains unadopted pending F5-F8. RunnerJob/attempt and per-platform manifest decisions
are coordination policy, not accepted source, and none was consumed.

Next: wait for Coordinator 2. Both items I proposed after milestone 2 are now covered.

## 2026-09-06 — RUN-02 preparatory process-supervisor slice — READY_FOR_REVIEW

Foundation `c525557a59b91c36652052776110afe033afdf37`, branch `agent/aditya-2/w0`. Milestone 3 accepted
at `da24543f` / pushed `879d1b50`. Preparatory implementation commit
`a72c8c15fd3abb4780a2d5a6b824fc3b4422661f`; report commit follows. Node v24.20.0, git 2.50.1.

Built `apps/runner/src/process-supervisor.ts`: a bounded host-subprocess supervisor in strict TypeScript
ESM with Node builtins only. Scope is deliberately narrow — no queueing, retries, identity, persistence,
harness import, images or shared evidence mapping, and no adaptation of the existing assembly callers,
which would have turned this into an unrelated async migration.

The design decisions that actually mattered:
- The child leads its own POSIX process group, so cleanup can stop a descendant and still only ever
  signal processes this invocation created. Proving that required the child to write its own and its
  descendant's pid into the scratch directory; searching by process name would have been both unsafe
  and unfalsifiable.
- Settlement is on `close`, not `exit` and certainly not on spawn success or SIGTERM delivery, because
  only `close` guarantees the captured output is complete.
- Termination reason stays strictly local lifecycle. Mapping it onto candidate passed/failed would have
  been the easy thing and would have quietly manufactured verdicts, so a test deliberately makes a
  child print "PASSED" while exiting 3 and asserts nothing is inferred from that text.
- Output is retained as raw Buffers, which is what lets a multibyte character split across two writes
  survive; decoding per chunk would have corrupted it silently.

Three things I got wrong first and corrected rather than worked around:
- Node's strip-only mode rejects TypeScript parameter properties. Explicit field instead.
- macOS injects `__CF_USER_TEXT_ENCODING` into a child even with `env: {}`. I verified it appears with
  an empty environment, which proves it is injected in the child rather than copied by this module, and
  then narrowed the documented guarantee to "no ambient variable of the calling process reaches the
  child" instead of asserting a byte-exact environment that is not true on this platform.
- An `async` function cannot throw synchronously, so my validation errors were surfacing as unhandled
  rejections while the test asserted a sync throw. The contract is now uniform and the test uses
  `assert.rejects`.

Also carried the two evidence-label corrections into `modes.test.mjs` in the same commit, with no rerun
loop for wording: `validateDefinition` uses the real schema file but through the SAME proof interpreter
as admission, so it corroborates the rule and not the interpreter, and Coordinator 2's independent
Python run over all eight controls is recorded there; the footprint helper compares object IDs, refs and
index filenames rather than index byte digests. RUN-01-05 preserved unchanged — case 1 has six tests,
not seven.

Evidence: 130/130 (115 retained + 15 new); parity unchanged at 39 compared and 38 agreements;
validate_pack, simulate_graph, validate_schemas and `git diff --check c525557..HEAD` all exit 0;
RUN-02-PRE-01.json valid against the real AgentReport with FormatChecker. Typecheck, lint and build stay
`not_run` — type erasure is runtime execution, not static checking. No container was created, no image
pulled, no participant source run and no network used.

Next: await Coordinator 2 review via Coordinator 1's UI dispatch.

## 2026-09-06 — supervisor lifecycle correction — READY_FOR_REVIEW

Foundation `c525557a59b91c36652052776110afe033afdf37`, branch `agent/aditya-2/w0`. Reviewed
implementation `a72c8c15`, pushed report HEAD `28a668e5`. Correction commit
`6cb1b4b928f5e220785f7312a16a1476b903f826`; report commit follows. Node v24.20.0, git 2.50.1.

Reproduced all three defects against the reviewed source before touching anything, which mattered
because two of them are timing-shaped and easy to hand-wave: pending at 450ms and settling at 1551ms;
`cleanup.failed=true` at 31ms with the group verifiably gone 150ms later; and `timeoutMs=2147483648`
becoming a 2ms kill of an 80ms control with empty stdout.

The design lesson I want to keep: termination has three independent facts — the signal was delivered,
the owned group was confirmed gone, and the output stream actually closed. My first implementation
collapsed them, and each defect was a different consequence of that. Waiting only on `close` hangs on
a pipe holder outside the group; probing once after SIGKILL reports a false failure because delivery
is not reaping. They are now `groupSignalled`, `confirmedGone` and `pipesSettled`, reported separately.

Deliberate restraint on defect 1: the escaped holder is detached into its own group, so it is not mine
to kill. I bounded settlement and detached my own handles instead, and recorded `pipesSettled: false`
so incomplete output is stated rather than implied. Killing it would have been easy and wrong.

On defect 3 I rejected rather than clamped. Clamping 2147483648 to the ceiling would have silently
substituted a bound the caller never asked for and hidden the mistake, which is the same class of
problem as the original coercion. Also caught that `Number.isInteger` accepts values above 2^53, so
`maxOutputBytes` now requires a safe integer.

Honest evidence separation: replaying the new suite against `a72c8c1` gives 9 failures, but only 2 are
genuine behaviour reproductions; 1 is an error-code wording difference and 6 are field or export
absences comparing against `undefined`. The behavioural proof is the direct reproduction script, and I
reported both classes rather than the single headline number.

Evidence: 143/143 (130 retained + 13 new); parity unchanged 39/38; validate_pack, simulate_graph,
validate_schemas and `git diff --check c525557..HEAD` all exit 0; RUN-02-PRE-02.json valid against the
real AgentReport with FormatChecker. Typecheck, lint and build stay `not_run` — type erasure is
execution, not static checking. No Docker, participant scripts, native-client work, shared adoption or
repeated preflight.

Next: await Coordinator 2 review before further scope.

## 2026-09-06 — final unattended continuation, phases 1-3 — READY_FOR_REVIEW

Foundation `c525557a`, branch `agent/aditya-2/w0`, started from `78c4c920` clean. Phase 1 implementation
`d370543b`, phase 2 implementation `c249955d` (final tested source), each pushed as its own iteration.
Node v24.20.0, git 2.50.1. 164/164.

Phase 1 was an audit, not a re-run. Most of the specification was already satisfied and I said so rather
than manufacturing changes. The one real defect was narrow but worth having: a leader that exits
normally can still leave a same-group descendant, and that path went straight to SIGKILL because no
shutdown signal had been sent during the run. Worse, it reported `escalatedToKill: true` when nothing
had been escalated, which is the kind of quietly wrong label that survives review.

The more interesting outcome was second-order. Fixing it broke my own TERM-resistant test, and the
reason was that the test had never been proving anything: its descendant installed the SIGTERM handler
inline while the leader exited immediately, so the signal usually beat the handler and the default
action killed it. It passed only because the old code escalated unconditionally. A test that passes for
the wrong reason is worse than no test, so the descendant now declares readiness and the assertion
checks that precondition explicitly.

Phase 2's design question was scope discipline. It would have been easy to let a byte verifier drift
into being the aggregate `fixtureDigest`, or into implying provenance. It answers one question — do
these paths hold these bytes right now — and everything it is not is written into the source, the guide
and the report. The atomicity limit is the honest part: a pre/post pair detects a change between two
observations and nothing more, and read-only mounting is what actually supplies that boundary later.

Two details worth keeping: backslash is refused rather than treated as a separator, because a path that
means different things on POSIX and Windows cannot be compared byte-for-byte; and the trusted layout is
load-bearing, since the harness imports `../../account/...`, so a flattened tree breaks it — asserted by
test rather than assumed.

Phase 3 is deliberately a map, not a promise. Each stage is marked existing, partial or missing, tied to
exports I actually imported and listed.

Evidence: 164/164; parity unchanged 39/38; validate_pack, simulate_graph, validate_schemas and
`git diff --check c525557..HEAD` all exit 0; RUN-02-PRE-03.json valid against the real AgentReport with
FormatChecker. pnpm/typecheck/lint/build stay `not_run` — type stripping is execution, not type checking.
No Docker preflight repeated, no image pulled, no candidate executed on the host, no sandbox substitute,
no message to any other agent.

Stopping here. New self-checks are not coordinator acceptance.

## 2026-09-06 — I1 trusted-inventory correction — READY_FOR_REVIEW

Foundation `c525557a`, branch `agent/aditya-2/w0`. Prior source `c249955d`, prior report HEAD
`1b57effa`. Correction implementation `86239e763a225d812ad0c0cd3c3a33c9319586c6`; report commit
follows. Node v24.20.0, git 2.50.1. 170/170.

The defect is the kind I should be most wary of: `readEntry` carried a comment stating that a leaf
swapped for a symlink after the lstat could not be read, while the code passed a literal `0` to
`openSync`. Zero is `O_RDONLY` alone. The protection never existed, and my own comment asserting it
made the hole harder to see than if I had written nothing. Coordinator 2 found it by reading the
source, not by running my tests, which is a fair verdict on the tests I wrote: my static symlink cases
covered a pre-existing link and never touched the stat-to-open window at all.

Reproduced before fixing, deliberately with a SAME-ROOT decoy holding identical bytes. An outside-root
target would have been caught by the later escape check and would have masked whether the open itself
refused anything. Before: flags 0, leaf became a symlink, `verified: true`. After: flags 260,
`verified: false`, problem `symlink`.

While fixing it I checked whether a leaf swapped to a non-regular file could block the open, and it
can: a FIFO with no writer blocks `O_RDONLY|O_NOFOLLOW` indefinitely, which I established in a bounded
child killed at four seconds rather than by running it here. `O_NONBLOCK` makes the open return so the
`fstat` on the descriptor can refuse it.

Two testing lessons worth keeping. On macOS `/var` aliases `/private/var`, so an uncanonicalised
scratch root makes an `fs.openSync` interception barrier miss its path comparison entirely and the test
passes while proving nothing — every race test now asserts the barrier actually ran. And each race test
is paired with the identical barrier over an unchanged file, or the control is vacuous.

I also tightened what the module claims rather than what it does. `O_NOFOLLOW` covers only the final
component; lstat-ing intermediate components does not make the walk atomic, and the scan is sequential
so it never observes the whole tree at one instant. An immutable or read-only trusted root is the real
prerequisite, and I said so instead of implying the verifier supplies it. No native `openat` helper,
sandbox or atomic guarantee was invented.

Untouched: the supervisor, the assembly implementation and all earlier reports.

Stopping here. New observations are mine, not coordinator acceptance.

## 2026-09-06 — materialize the private assembled tree — READY_FOR_REVIEW

Foundation `c525557a`, branch `agent/aditya-2/w0`. Prior source `86239e76` (I1), prior report HEAD
`25210df7`. Implementation `e599a361006cc102fefcb6566e6cf3dc7b94b421`; report commit follows. Node
v24.20.0, git 2.50.1. 184/184.

This closes the host-side gap my own integration note listed as missing, so it is satisfying to have it
be the next thing asked for rather than something invented.

Two design choices I want to keep. First, refusing symbolic identities outright instead of resolving
them: a branch or `HEAD^{tree}` can move between the moment a job selects a candidate and the moment
its bytes are written, and resolving it would produce a directory that quietly does not match the
identity the job recorded. Refusing is the smaller and more honest surface. Second, validating the
entire entry inventory before the destination directory exists, which is what makes "a refusal never
leaves a half-written directory" a structural property rather than a promise.

The mid-write path deliberately does not clean up after itself. It throws, names the partial directory,
and leaves it for an operator. Automatic deletion is exactly the kind of helpfulness that destroys
evidence, and the surrounding rules already say not to do destructive cleanup.

Three things I measured rather than assumed. A symlink lists through `ls-tree` as type `blob` with mode
`120000`, so it is the mode check that refuses it, while a gitlink lists as type `commit` and the type
check refuses that; my first test conflated the two and was wrong. `git update-index` silently drops a
`.git` path with "Ignoring path" and exit 0, producing the empty tree, so my `unsafe_path` guard cannot
be reached by that route at all — I recorded that as defence in depth covered by the predicate test
rather than writing an end-to-end assertion that can never fire. And forcing a real mid-write failure
needed an injected `writeFileSync` fault; an unwritable parent only ever exercises the
no-destination-created path.

I also kept the limits deliberately separate from the 20MB overlay cap. A baseline tree is legitimately
far larger than any single overlay, so reusing that number as a materialization limit would refuse
valid work while looking principled.

Untouched: the corrected inventory open flags, the supervisor lifecycle behaviour and the assembly
implementation, all confirmed by an empty diff against the prior source.

Stopping here. New observations are mine, not coordinator acceptance.

## 2026-09-06 — M1-M3 and SUP4 repairs, plus the connected preparation flow — READY_FOR_REVIEW

Foundation `c525557a`, branch `agent/aditya-2/w0`. Prior source `e599a361`, prior HEAD `96025f61`.
Implementation `c2f37300abf270a26478956276f616bfc7988002`; report commit follows. Node v24.20.0.
210/210.

Four defects, each reproduced before being touched. The one I find most instructive is M1: I had
written a comment describing `treeEntries` as a faithful parser while it decoded the whole listing as
UTF-8, so raw bytes `78 ff` came back as `78 ef bf bd` and a file was created under a name the tree
never contained. That is the same shape as the earlier `O_NOFOLLOW` mistake — a confident comment
sitting on top of a lenient default — and it is the failure mode to watch for hardest in my own code.

M2 was a good reminder that a plan is not evidence. The materializer reported `fileCount: 2` while the
filesystem held one file, because two distinct Git names fold to one path here. Exclusive creation
catches the direct case; only comparing the final on-disk inventory against the plan catches aliasing
parent directories. I measured this host's folding rather than assuming it, and wrote the tests so they
assert the same invariant on a case-sensitive host instead of quietly skipping.

M3 was ordering: I checked the type `ls-tree` reports, which is derived from the record's mode, not the
object's real type. Fixing it also let me reorder structural refusals ahead of object resolution, so a
gitlink is refused as an unsupported entry type whether or not its commit exists.

SUP4 was mine to have caught: clearing the grace timer at settlement and then killing immediately spent
a 400ms budget in 15ms. Recording the SIGTERM instant monotonically and honouring only the remainder
keeps the budget spent exactly once.

Phase 2's discipline was mostly about what NOT to build. No aggregate `fixtureDigest`. No
caller-supplied `verified` flag. A default driver that refuses to run and says why, rather than a stub
returning success. And a test that deliberately demonstrates the limit of the boundary recheck — change
and restore between two scans, both pass — because that limit is easy to forget once the happy path
works.

Standing up the composite worktree was worth it beyond compliance: the real typecheck found that
`probe()`'s literal return widened to `string`, so the default driver silently failed to satisfy its own
interface. Runtime type stripping cannot see that.

Lint handled proportionately: fixed the four substantive findings, reported the forty stylistic ones as
a named gap rather than mass-rewriting `sort()` across passing tests at the end of a long task.

Stopping here. The container stage is blocked on decisions that are not mine.

## 2026-09-07 — the demo runner bound to its job, and a leak I nearly shipped

Three corrections. Two were straightforward and one was not.

The bijection is the one I should have written first. A membership test asks "was this snapshot
selected?", which quietly permits a job to select three participants, receive two, and execute anyway.
The right question is whether the selected set and the submitted set are the *same* set. Consuming
outstanding selections as they match turns four separate bugs — omission, extra, duplicate,
contradiction — into one invariant, and makes a reordered-but-complete selection an accepted case
rather than an accident, because order was never identity.

Profile binding needed two checks, not one, and I only saw why after writing the first. Recomputing the
digest catches a profile that is not the published one. It does not catch a profile that is internally
consistent but weaker, because such a profile hashes to its own digest perfectly well. The shape
allow-list catches that. Conversely the shape alone would admit anything published-looking carrying a
different fixture. Neither check subsumes the other.

The third correction is where I nearly shipped a leak. Moving off `spawnSync` was the easy half. I
registered the abort listener after `await docker(create)` — so an abort arriving *during* creation was
never delivered, and the container ran to its full ten-second deadline. It surfaced as a full-suite
failure that passed in isolation, which is exactly the shape of thing I am tempted to call flaky and
re-run. It was not flaky. It was a real container leak with a timing-dependent trigger, and treating the
intermittency as evidence rather than noise is what found it.

Two smaller self-inflicted ones. My assertion read `checks[0]` of an array that is correctly empty when
cancellation lands before execution — the code was right and the assertion was wrong. And aborting on a
fixed 300ms timer raced assembly, so under load the test was not exercising mid-run cancellation at all
even when green. It now waits for the container to actually exist and asserts that it did, so a
pre-creation cancel can never pass itself off as a mid-run one. A green test that proves nothing is
worse than a red one.

The composite typecheck earned its keep again, and this time the compiler was wrong about the program in
an instructive way. An earlier `signal?.aborted` guard narrows the flag to `false` for the rest of the
function, so TypeScript declared both later re-checks dead. They are not: the signal is mutated
externally, which is the entire reason they exist. Had I "fixed" the warning the obvious way I would
have deleted mid-run cancellation. Reading through `isAborted()` keeps the narrowing local and leaves a
comment saying why, so the next person does not re-delete it.

Lint I had previously deferred as forty stylistic findings. It was fifty-two by now, two of them real
errors. Every `sort` site turned out to sort a fresh array and use the return value, so `toSorted` is
genuinely behaviour-preserving rather than merely rule-satisfying — worth checking one by one rather
than assuming, since the code-point comparators are load-bearing and had to survive byte-identical.
