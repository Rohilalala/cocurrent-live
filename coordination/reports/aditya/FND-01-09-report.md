# FND-01-09 — C1 matcher boundary correction

From: aditya · branch `agent/aditya/w0` · foundation `460da9252808ad564384b509b48eef2218b08c5c`
Status: **READY_FOR_REVIEW.** Self-checked, not self-accepted.

**Tested implementation `4c165122b2560c2573c2ee18fb7f2ead1935c82b`.** Resumed clean at
`ef1952d50cf33ff56ffd02731750dc39eba9e373`; nothing reset, no newer or dirty work discarded, all
earlier reports preserved.

| Commit | Contents |
|---|---|
| `4c165122b2560c2573c2ee18fb7f2ead1935c82b` | The fix and its regressions — **tested implementation** |
| `a8a836ce802b34c15be846e0920016472974527f` | docs/CONTRACTS.md, adoption plan, package guide — documentation only, every source file byte-identical |
| (this report's own commit) | Report and memory, separate |

The complete-failed clearance policy is **decided**. A current complete `failed` candidate may
clear a specific fully re-proven old failure while an unrelated failure remains. The passed-only
gate was not restored, the removed duplicate-set check stayed removed, and nothing below reopens
either. Neither appears in my remaining gaps.

---

## C1 — before

Reproduced against the built export at `ef1952d` **before changing anything**, exactly as
reported, plus six adjacent inputs to the same entry point:

```
matchFailureClearances({ cases: [null] })
  -> TypeError: Cannot read properties of null (reading 'identity')
matchFailureClearances({ cases: [undefined] })
  -> TypeError: Cannot read properties of undefined (reading 'identity')
matchFailureClearances({ cases: <sparse array, length 2> })
  -> TypeError: Cannot read properties of undefined (reading 'identity')
matchFailureClearances({})
  -> TypeError: Cannot read properties of undefined (reading 'forEach')
matchFailureClearances({ cases: "nope" })
  -> TypeError: input.cases.forEach is not a function
matchFailureClearances(null)
  -> TypeError: Cannot read properties of null (reading 'cases')
matchFailureClearances({ cases: [], job: <absent> })
  -> TypeError: Cannot read properties of undefined (reading 'policyVersion')
```

`failureClearanceCaseProblems(null)` returned `[NOT_A_CLEARANCE_CASE]` correctly throughout. The
matcher collected those problems, then entered the duplicate-identity scan, and only returned
afterwards. The scan read `c.identity?.findingId` — optional chaining written on the property
after the one that is null — so the throw happened before the problems it had already produced
were ever returned. Your diagnosis is exactly right, and the guarantee I documented above the
function was false.

`{ cases: [7] }` and `{ cases: ["x"] }` already refused correctly, which is what made the defect
easy to miss: the shape validator worked, and only the code that ran *after* it was wrong.

Six of the seven are not the reported call, but every one is the same class — a raw `TypeError`
from a public entry point where this package's convention is a typed problem — so I fixed them in
the same boundary as you authorised. Two are the identical dereference (`undefined` row, sparse
array), three come from reaching `input.cases` unguarded, and one from `candidateDigest`. The sparse case is the one worth calling out: `forEach`, `map`,
`every` and `filter` all **skip** holes, so a sparse array validated clean and then produced a
`records` array containing a hole, with `approved` quietly empty — an `ok: true` result that was
not a result. That is the "silently become ok:true" failure you named.

## C1 — after

Same probe, same built export, at the tested implementation:

```
cases:[null]        ok:false  NOT_A_CLEARANCE_CASE
cases:[undefined]   ok:false  NOT_A_CLEARANCE_CASE
cases:[7]           ok:false  NOT_A_CLEARANCE_CASE
sparse array        ok:false  BAD_CLEARANCE_CASES, BAD_CLEARANCE_CASES
cases missing       ok:false  BAD_CLEARANCE_CASES
cases not an array  ok:false  BAD_CLEARANCE_CASES
input null          ok:false  NOT_A_CLEARANCE_MATCH
input undefined     ok:false  NOT_A_CLEARANCE_MATCH
```

Every gate returns before the next runs. No candidate digest and no decision is computed until
the whole boundary passes, and a refused result carries **no** `records` and no `approved` array
at all rather than empty ones.

**What changed, precisely.**

- Validation ordering: case validation returns first; the duplicate-identity scan runs only over
  rows already known to be well-formed, so it no longer needs optional chaining at all.
- Case rows are walked by index with `Object.hasOwn`, so a hole is a typed problem rather than a
  skipped element.
- The whole input is guarded: `NOT_A_CLEARANCE_MATCH` for a non-object, `BAD_CLEARANCE_CASES`
  for a missing, non-array or sparse `cases`.
- The non-case inputs are validated by **reusing** the existing `runnerJobProblems` and
  `approvedProfileProblems` rather than writing new ones, plus small shape checks for
  `evidence`, `ordering` and both source positions. `candidateDigest` threw on a garbage job
  before anything had validated it, and `compareSourcePosition` reads `Object.keys(sequences)`
  unguarded.
- The parameter stays typed `ClearanceMatchInputs`, so an honest TypeScript caller is still
  checked, but the body trusts nothing about that annotation — these rows arrive from storage and
  from JavaScript consumers of `dist/`, where the type does not exist. This is the same
  arrangement as `decideFailureClearing`, and it means the public signature did not change.

Typed-problem codes only; no incidental `TypeError` on any input a caller can pass.

## New controls

Twenty-three new assertions in `test/clearance.test.ts`:

- The exact reported call, asserting the reason and no approved clearance.
- Six row types — `null`, `undefined`, number, string, boolean, array — each `NOT_A_CLEARANCE_CASE`.
- A sparse array; a hole **beside a genuinely valid case**, so the hole cannot hide behind a
  good neighbour.
- Missing, non-array and `null` `cases`.
- Five whole-input shapes.
- The offending index is named (`case 1:`), and `records`/`approved` are asserted **absent** on a
  refused result.
- Malformed job, profile, ordering, evidence and both source positions, including a fractional
  `specRevision` and a position missing `sequences`.
- **An ordinary valid multi-case control**, because a matcher that refused everything would pass
  every test above: two cases decided independently, `finding.a` clearing with no reasons and
  `finding.b` refused with exactly `FAILURE_VERSION_CHANGED`, `approved` containing only
  `finding.a`. Per-failure version and selection independence is asserted, not assumed.

**Mutation checks.** Five mutants, all caught:

| Mutant | Failures |
|---|---|
| Return problems only after the duplicate scan — **C1's exact bug** | 8 |
| `forEach` over cases, skipping holes | 2 |
| Drop the context validation | 3 |
| Drop the input-object guard | 8 |
| Drop the cases-is-array guard | 1 |

## Commands and exits

Node 24.20.0, pnpm 10.11.0, own `node_modules`. Run after the final source change.

| Command | Exit | Evidence |
|---|---|---|
| `pnpm install --frozen-lockfile` | 0 | Lockfile unchanged, no root dependency or behaviour change |
| `pnpm build` | 0 | `tsc -b`, both packages |
| `pnpm typecheck` | 0 | No type errors |
| `pnpm lint` | 0 | `oxlint --deny-warnings`, zero warnings |
| `pnpm format:check` | 0 | Prettier clean |
| `pnpm test` | 0 | **401 offline tests**, up from 380: 364 contracts + 37 server |
| Built-export malformed-input probe | 0 | Eight inputs, all typed problems, no throw (table above) |
| `python3 scripts/validate_pack.py` | 0 | `allPassed true` |
| `python3 scripts/simulate_graph.py` | 0 | Unchanged |
| `.venv-planning/bin/python scripts/validate_schemas.py` | 0 | `allPassed true`; no schema file changed |
| Real `AgentReport` validation of this report's JSON | 0 | `validateAgentReport` returns `ok: true` |
| `git diff --check 460da925 HEAD` | 0 | No whitespace errors |
| Ownership check | 0 | `packages/contracts/**`, `docs/CONTRACTS.md`, my adoption plan and report/memory only |
| PostgreSQL integration suite | not run | `git diff --name-only e28398ea..HEAD` over `apps/server/src`, `apps/server/migrations`, `infra` and `pnpm-lock.yaml` is **empty**. No DB code changed. |

**Retained and re-verified from the built package**, so this correction did not disturb them:
graph vectors `impact-base` 7331 / `ad12f39c…` and `hash-vector-populated` 6771 / `103a4a3e…`;
the UTF-16 control `1d1c3543…` still not reached; candidate `6411cf45…`, profile `7e1e4caf…`
and snapshot manifest `67992f9c…`. Immutable-input checks, source/attempt/coverage refusals,
legitimate complete mixed-result clearance and duplicate-finding rejection all still pass.

## Scope

Only the exposed matcher boundary changed. No evidence API was rewritten; `decideFailureClearing`,
`acceptanceCoverage`, `checkOutcomeProblems` and the graph module are untouched by this round.
No public schema, no lockfile, no foreign branch, no root behaviour change. The `.prettierignore`
entry from the previous round is narrow by construction: it names
`packages/contracts/test/fixtures/graphs/` only, so Prettier cannot rewrite the byte-identical
peer copies whose sha256 values `PROVENANCE.md` pins. No other formatting scope was taken.

## Actual adoption gates still open

None of these is the complete-failed policy, which is decided.

1. Owner acceptance and adoption: Aayush (`graphContentHash`, the `buildContext` argument order,
   the selector migration he owns), Priyanshu (`matchFailureClearances`), Satyam, Aditya 2,
   Aditya 3. Nothing is frozen and no consumer has adopted anything.
2. The apply transaction does not exist. A `ClearanceRecord` is computed from a read; the
   transaction must re-resolve the current source and attempt and re-read each failure's version
   before writing.
3. Clearance persistence, execution provenance, authentication and session model: not
   implemented, not simulated.
4. The authoritative universe of required acceptance criteria for project-scoped coverage.
5. The public image-schema tightening migration proposal.
