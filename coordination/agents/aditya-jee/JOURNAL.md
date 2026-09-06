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
