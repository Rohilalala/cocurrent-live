# FND-01-08 — graph content identity, per-persisted-failure clearance, adoption packet

From: aditya · branch `agent/aditya/w0` · foundation `460da9252808ad564384b509b48eef2218b08c5c`
Status: **READY_FOR_REVIEW.** Self-checked, not self-accepted.

**Commits.** Tested implementation `9793e39e94d5bd7e68ed7e5f65896373d0be905c`; report/docs HEAD
`adb23fe1f2db857f67314c08571e8b7a3f328fb2` plus this report's own commit.

| Commit | Contents |
|---|---|
| `aa3bf6bd17274ff439ef33b4e76af056a1d9791a` | Phase 1 — graph content identity |
| `9793e39e94d5bd7e68ed7e5f65896373d0be905c` | Phase 2 — per-persisted-failure clearance |
| `adb23fe1f2db857f67314c08571e8b7a3f328fb2` | Phase 3 — docs/CONTRACTS.md, adoption plan revision 4, package guide |

Reconciled on resume: `agent/aditya/w0` at the accepted `fd85bab976a94ea903016472d9b9f5faf217fb08`,
clean tree, nothing reset, no newer or dirty work discarded. The accepted status/exit correction
at `7165fb65` was not repeated and not reverted.

---

## Phase 1 — production graph content identity

New module `packages/contracts/src/graph.ts`, exported from the package root.

```
graphContentProblems(value: unknown): BoundaryProblem[]
graphContentPreImage(graph: unknown): string     // canonical text; throws GraphContentError
graphContentHash(graph: unknown): string         // lowercase SHA-256 of that text
GraphContentError { problems }
GRAPH_CONTENT_EXCLUDED_FIELD, GRAPH_SET_FIELDS
RequirementsGraph, GraphNode, GraphEdge, GraphSource, GraphOpenQuestion, GraphAssumption,
GraphNodeDetails
validateRequirementsGraph(value)                 // added to `validate`
```

Implemented exactly as the decision states. The requirements schema is validated first on the
existing strict Ajv instance — unknown properties refused rather than removed, nothing coerced —
because the later rules read `id`, `from`, `type` and `to` and would otherwise draw conclusions
from fields whose types were never checked. Malformed scalar Unicode is refused **before**
sorting: a lone surrogate satisfies `minLength` and `pattern`, and Ajv never sees it, yet it has
no UTF-8 encoding and no place in a code-point ordering. Duplicate record IDs and duplicate
`(from,type,to)` edge triples are refused explicitly. Sorting is by Unicode code point
throughout, reusing the package's existing `comparePaths`; edges compare the actual tuple rather
than a joined string. Inputs are copied, never mutated. There is no wrapper, version prefix or
trailing newline.

**Two judgement calls, stated so they can be overruled.**

1. *Only the top-level `baseRevision` is excluded — by `delete` on a copy, not by listing the
   survivors.* Enumerating the eight remaining fields would silently drop any field added to
   `specs/requirements.schema.json` later, changing the digest with nobody noticing. Deleting one
   key from a copy fails loudly instead.
2. *I removed my own duplicate-set check.* I first wrote an explicit `DUPLICATE_SET_ITEM` guard
   over `tags`/`paths`/`sourceRefs`/`retiredIds`/`affectedIds`. It is unreachable: the schema
   declares `uniqueItems` on every one of them and runs first, so those duplicates surface as
   `SCHEMA_INVALID`. Rather than ship a branch no test can exercise, I deleted it and documented
   that the schema gate is what enforces the rule. Duplicate record IDs and edge triples still
   need explicit checks, because `uniqueItems` compares whole objects and two nodes may share an
   `id` while differing in title. If you would rather have defence in depth there, say so and I
   will restore it with a comment marking it unreachable.

### Golden results

The expected values are **literals**, produced by a Python normalizer I wrote from the decision
text before the TypeScript helper ran once, and checked in as `test/graph_hash.py` so a parity
test re-derives them by spawning `python3`.

| Vector | Bytes | SHA-256 | Result |
|---|---|---|---|
| `impact-base` | 7331 | `ad12f39c8a53b7cadacdb9b47f77d78efd794d3b5fd8832abd878dd5a77ccbdd` | matches |
| `hash-vector-populated` | 6771 | `103a4a3e429149ad5b9cf868abf22da59c929a5ebe66b329dc42d2c48093e93b` | matches |
| UTF-16 misordering control | 6771 | `1d1c3543e61387aa5f5a6f8f99f11e9ed4a97ab7ed7d78618fde83376a64443f` | **not** produced; separately proven reachable |

`req.export.tags` carries both U+FFFD and U+1F600, as required. Code-point order puts U+FFFD
first; UTF-16 compares the emoji's leading surrogate `0xD83D` against `0xFFFD` and puts the emoji
first. The pre-image is the **same 6771 bytes** either way, so a length check cannot catch the
mistake — only the digest separates them. One test asserts the helper does not reach the control
digest; a second re-sorts the normalized tags with JavaScript's default comparator, encodes
without renormalizing, and asserts it reaches exactly `1d1c3543…`, so the control is proven real
rather than merely unequal.

### Fixture provenance

`fixtures/graphs/impact-base.json` and `fixtures/graphs/hash-vector-populated.json` were copied
byte-identically from `87c0c0479987dce1ccbd2e67bd4a14ef005e478f` by read-only `git fetch`/
`git show`. No branch was merged. Copies verified equal to the source objects:
`4d5522e906728e3d2d9122e36dd22f93b5ba5fbe9405009fea285e382c7eca9d` and
`db359005e479e9b9fdcad2e336898747a2e4390845fe830bd2d4e98f2766193a`, recorded with their source
paths in `test/fixtures/graphs/PROVENANCE.md`. `packages/context/test/graph-hash-reference.ts`
was **not** copied: shipping a second normalizer for consumption is what the decision exists to
prevent, and copying it would also destroy its value as independent evidence.

`interface-compat.json` was read but not copied — nothing in this phase needed it, and the two
named vectors already cover every rule including the empty-versus-populated
`openQuestions`/`assumptions` split.

---

## Phase 2 — per-persisted-failure clearance

New module `packages/contracts/src/clearance.ts`. It **reuses** `decideFailureClearing`; there is
no second clearance algorithm.

```
PersistedFailureIdentity { findingId, version }
FailureClearanceCase     { identity, persistedVersion, failure, selection }
ClearanceRecord          { findingId, failureVersion, previousCandidateDigest,
                           previousAttemptId, currentCandidateDigest, currentAttemptId,
                           currentOrdinal, cleared, reasons }
ClearanceMatch = { ok: false, problems } | { ok: true, records, approved }
matchFailureClearances(input): ClearanceMatch
failureClearanceCaseProblems(value: unknown): BoundaryProblem[]
```

A bare `clearedCheckIds` list is not authority, and neither is a boolean, a reused finding ID or
a TypeScript brand. Each case is decided on its own facts and gets its own record; only
`approved` goes to reconciliation.

### Changes to `decideFailureClearing`

| Change | Why |
|---|---|
| `ResolvedFailureSelection` gains required `attemptId` | A retry of the same candidate produces the **same** `candidateDigest`, so the digest alone cannot tell two attempts apart. Without it, a selection resolved for one attempt silently authorized a decision about another. |
| Status gate accepts any authoritative outcome, not only `passed`; `NOT_A_PASS` → `NOT_AN_AUTHORITATIVE_OUTCOME` | A **complete** `failed` candidate may clear one prior failure it fully re-proves while still failing other checks of its own. The candidate stays failed. |
| New `ACCEPTANCE_NOT_FULLY_REPROVEN` | Coverage credits a criterion as soon as **one** approved check mapping to it passes — right for reporting an observation, wrong for displacing a failure. A criterion mapped by two checks is not re-proven while the other is failing. This became load-bearing the moment a `failed` candidate could clear, so it ships in the same change. |
| Ordinals must be **positive** safe integers (`isOrdinal`) | `0` and negatives are missing values, not orderings. The previous check accepted both. |
| New `FAILURE_VERSION_CHANGED` (in the matcher) | A finding ID is reusable across rewrites; a decision computed against version N must not apply to version N+1. |

I did **not** change `acceptanceCoverage`. Its `observed` semantics are the coordinator's
refinement and are correct for reporting; the stronger requirement belongs in the clearing
decision, which is where the decision document puts it.

### Regression cases built

- **Two failures, same check, different previous selection.** `finding.a` clears;
  `finding.b`, whose failing candidate included `session.worker` that this candidate does not,
  refuses with `PARTICIPANTS_DROPPED`. A `clearedCheckIds` list would have cleared both.
- **Two failures, same check, different record version.** One clears; the one whose
  `persistedVersion` moved from 4 to 5 refuses with exactly `FAILURE_VERSION_CHANGED`.
- **Same-candidate retry.** A selection carrying `attempt.1.retry` against a failure at
  `attempt.1` refuses with `FAILURE_SELECTION_UNBOUND`.
- **Delayed attempt.** `ordinal 8` against `currentOrdinal 9` refuses with `STALE_ATTEMPT`;
  ordinals `0`, `-1`, `1.5`, `NaN` and `MAX_SAFE_INTEGER+1` all refuse with `MISSING_ORDERING`.
- **Complete mixed-result candidate.** `check.typecheck` passes, `check.contracts` fails: the
  typecheck failure clears, the contracts failure refuses with `FAILED_CHECKS_NOT_REPROVEN`, and
  the evidence's own `failed` status and failing row are untouched.
- **Two checks backing one criterion.** With `acc.shared` mapped by both commands and one still
  failing, clearing refuses with `ACCEPTANCE_NOT_FULLY_REPROVEN`; once both pass, it clears.
- **Interrupted execution.** A `failed` row with a null exit and a genuine `timeout` termination
  does not re-prove its check. Interruption is not a semantic assertion pass.
- **Refusal controls.** All eight non-authoritative and coverage-limited statuses,
  excluded-participant evidence, a different candidate, a profile that is not the job's, an
  unknown prior selection (`MISSING_FAILURE_SELECTION`, never an assumed empty set), and the same
  finding supplied twice (`DUPLICATE_FAILURE_CASE`).
- **Malformed boundary values.** Fifteen malformed rows — `null`, an array, a string, a missing
  or non-object identity, an empty `findingId`, a zero or fractional version, a string
  `persistedVersion`, a missing failure, a non-array or non-string check list, an array
  selection, a selection missing its attempt, and a lone-surrogate session ID — each produce
  typed problems, none throw, and malformed cases are reported by index with **no** decisions
  computed.

---

## Phase 3 — adoption packet

`coordination/reports/aditya/FND-01-03-adoption-plan.md` is now **revision 4**, updated once
around the final exports: the new signatures, the five behavioural differences above, the pinned
dependency SHA, local-versus-server authority stated plainly, and per-package required changes.

Context adoption is `buildContext(graph, approvedRef, intent, limits)`. A malformed approved
reference is a **typed input error** refused before a normal bundle is constructed — a missing or
unsafe revision must not become a made-up `0` or the proposal's `baseRevision` to satisfy the
bundle shape. A **valid** reference with `PROJECT_MISMATCH` or `GRAPH_HASH_MISMATCH` stays a
blocked bundle, blocked before any graph text is rendered. `bundle.revision` uses
`approvedRef.specRevision`, never `graph.baseRevision`. **Aayush owns the selector migration**,
including keeping impact/preview analysis able to inspect unapproved proposals without inventing
an `ApprovedSpecRef`. No peer implementation was edited and no baseline merged.

`docs/CONTRACTS.md` records both decisions. `packages/contracts/AGENTS.md` gained three landmines.

---

## Commands and exits

Node 24.20.0, pnpm 10.11.0, own `node_modules`. Run after the final source change.

| Command | Exit | Evidence |
|---|---|---|
| `pnpm install --frozen-lockfile` | 0 | Lockfile unchanged; root engines untouched |
| `pnpm build` | 0 | `tsc -b`, both packages |
| `pnpm typecheck` | 0 | No type errors |
| `pnpm lint` | 0 | `oxlint --deny-warnings`, zero warnings |
| `pnpm format:check` | 0 | Prettier clean |
| `pnpm test` | 0 | **380 offline tests**, up from 294: 343 contracts (10 files) + 37 server (3 files) |
| `python3 scripts/validate_pack.py` | 0 | `allPassed true` |
| `python3 scripts/simulate_graph.py` | 0 | Unchanged |
| `.venv-planning/bin/python scripts/validate_schemas.py` | 0 | `allPassed true`; no schema file changed, no public enum added |
| `node <coordinator diagnostic> <repo>` | 0 | Unmodified, sha256 `022c8469…`; three non-DB checks pass, `allPassed true` |
| Built-export smoke import from `dist/` | 0 | All new exports resolve and behave; three unrelated golden vectors preserved |
| `git diff --check 460da925 HEAD` | 0 | No whitespace errors |
| Ownership check | 0 | Only `packages/contracts`, `docs/CONTRACTS.md`, my adoption plan, and one `.prettierignore` line |
| PostgreSQL integration suite | not run | `git diff --name-only e28398ea..HEAD` over `apps/server/src`, `apps/server/migrations`, `infra` and `pnpm-lock.yaml` is **empty**. No DB dependency changed; the development database was not touched. |

**Unrelated golden vectors preserved**, asserted from the built package: candidate
`6411cf451572cf4a756506fc813b7ee4627f361bdddd059de2c8d23e211882b9`, profile
`7e1e4caf62adb463ec78be2a7fef1105a654f0916a9f69d45eb1f26c45e57d49`, snapshot manifest
`67992f9cb5059ba094319a3e006cc477f73a9273bdcecf03fa06b734a83d93b2`.

### Mutation checks, because 343 green tests prove nothing on their own

Every new gate was deliberately broken and the suite re-run. All were caught:

| Mutant | Caught by |
|---|---|
| Default `sort()` instead of code-point comparison | 10 tests, including reaching the `1d1c3543…` control |
| Keep `baseRevision` in the pre-image | 12 tests |
| Leave edges in submitted order | 12 tests |
| Skip the duplicate-id check | 2 tests |
| Skip the malformed-string sweep | 3 tests |
| Skip the schema gate | 6 tests |
| No failure-version recheck | 1 test |
| Selection not bound to the prior attempt | 1 test |
| No full-reproof gate | 1 test |
| Revert to a `passed`-only status gate | 1 test |
| Ordinals need only be safe integers | 2 tests |
| No duplicate-case refusal | 1 test |
| Case validation always passes | 8 tests |

**One mutant initially survived, and it found a real defect in my tests.** Sorting the input
arrays in place passed all 297 tests: my immutability test snapshotted `POPULATED` *after*
earlier tests had already hashed it, so the snapshot was of the damage; and `Object.freeze` is
shallow, leaving every nested array writable. Both tests were wrong. They now read a fresh graph
from disk and deep-freeze it, and the mutant fails.

---

## Changed interfaces

New: `graph` and `clearance` modules, `validateRequirementsGraph`, `isOrdinal`, five graph golden
constants. Breaking for consumers: `ResolvedFailureSelection.attemptId` is required;
`decideFailureClearing` replaces `NOT_A_PASS` with `NOT_AN_AUTHORITATIVE_OUTCOME`, accepts
authoritative `failed`, requires positive ordinals, and can now return
`ACCEPTANCE_NOT_FULLY_REPROVEN`. **No public schema or enum change**; no root dependency change;
no `Finding` field added.

One root file was touched: `.prettierignore` gained
`packages/contracts/test/fixtures/graphs/` so Prettier cannot rewrite the byte-identical peer
copies whose sha256 the provenance table pins. Flagging it because it is outside
`packages/contracts/**`, even though root config is mine under the root AGENTS.md.

## Unexecuted gates

The PostgreSQL integration suite (justified above), execution provenance, authentication, the
apply transaction, and every consumer's own suite. No consumer has adopted anything.

## Remaining work

Per-failure clearance persistence and the apply transaction; auth/session skeleton; shared
fixtures for define/context/spec-approval/events/candidate status; the rest of the
docs/DATA-MODEL.md schema (only `0001_projects.sql` exists); snapshot admission; candidate
persistence, scheduling, assembly, execution, outbox, SSE, pg-boss and idempotency; root README;
retention defaults; FND-03 infra. FND-02 stays blocked. Owner acceptance from Aayush, Priyanshu,
Satyam, Aditya 2 and Aditya 3 is outstanding; nothing here is frozen.

## What this does not establish

A matching graph hash is not semantics, provenance or approval, and never replaces `proposalHash`
or a concurrency check. A `ClearanceRecord` is not proof that anything executed, and computing one
does not write it. The matcher is an internal trusted-server boundary. Scope-only risk
reconciliation keeps its own observation currency and must not be routed through it.
