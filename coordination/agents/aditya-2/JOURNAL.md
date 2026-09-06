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
