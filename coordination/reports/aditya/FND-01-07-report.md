# aditya — evidence boundary validation and coverage authority — READY_FOR_REVIEW

Branch `agent/aditya/w0` · foundation `460da925` · **tested implementation `7165fb653312`**
(`9b48d80` S1+S2, `7165fb65` follow-up exclusion case)
`FND-01-07-report.json` validates via the Python validator and the package's own
`validateAgentReport`. Report 06 preserved.

## S1 — the termination record had a type and no validation

Added last round with a TypeScript annotation only, on a boundary that crosses a
serialization gap from the runner. Reproduced: `checkOutcomeProblems` returned `[]` for
`termination: null`, `{}`, `{kind:'banana'}`, a 100KB detail, an empty detail, a non-string
detail and extra fields — so a `failed` row with a null exit could satisfy the "started and was
interrupted" rule while recording nothing. A mixed attempt with `termination:null` validated
clean and earned current scoped coverage. `exitCode` `'oops'`, `1.25`, `-3`, `NaN`,
`MAX_SAFE_INTEGER+1` and `true` were accepted; `result` `'PASSED'`, `'ok'` and `null` were
accepted; a `null` row threw a raw `TypeError`.

Now `checkOutcomeProblems` takes `unknown` and validates the row: exact result enum; exit
`null` or a non-negative safe integer with **no coercion**; termination a non-null object with
exactly `kind` and `detail`, an allowed kind, and a non-empty well-formed detail bounded at
**1024 UTF-8 bytes** (bytes, not code units — tested at exactly 256 four-byte code points).
Typed problems, never a pass and never a `TypeError`.

`executionEvidenceProblems` now stops after shape validation fails rather than evaluating
status rules over rows it could not read — deriving `FAILED_WITHOUT_A_FAILURE` from a garbage
result is a conclusion about nonsense.

## S2 — covered means authoritative coverage only

Implemented as decided. `incomplete` returns `authority:'limited'`, `covered:[]`, real subset
successes in the new `observedPassedAcceptanceIds`; `uncovered` is computed from authoritative
`covered`, so an observed-only criterion is reported unverified rather than hidden.

**I withdraw my earlier argument.** I claimed retaining `covered` was needed to preserve the
failures those observations sat beside. That was wrong — failures live in `evidence.checks` and
were never at risk.

## Follow-up — a failed label does not prove a complete selection

Reproduced: mixed `failed` evidence with `excludedSessions:['session.expected']` returned
`problems:[]`, `authority:'current'`, `covered:['acc.compiles']`.

Authority is now a property of the **record**, not its status. `coverageAuthority(status)`
remains, documented explicitly as a status classification; new `evidenceAuthority(evidence)`
combines it with what was observed, so an authoritative status carrying expected-participant
exclusions is `limited` — `covered:[]`, observations preserved, no clearing. `passed` with
exclusions stays **inconsistent**, not merely limited. A genuinely complete `failed` candidate
keeps its scoped passed-check coverage. Completeness beyond declared exclusions is not
inferred: an empty exclusion list is the record's claim, and which participants were expected
stays a server selection/provenance prerequisite.

## Evidence

| `git --no-optional-locks status --short && git rev-parse HEAD` | 0 | passed |
| `node --input-type=module <S1 negatives> (BEFORE)` | 0 | passed |
| `node --input-type=module <S1 negatives> (AFTER)` | 0 | passed |
| `node --input-type=module <S2 semantics> (BEFORE/AFTER)` | 0 | passed |
| `node --input-type=module <failed + expected-participant exclusion> (BEFORE/AFTER)` | 0 | passed |
| `pnpm test:contracts (exclusion controls)` | 0 | passed |
| `pnpm install --frozen-lockfile` | 0 | passed |
| `pnpm build` | 0 | passed |
| `pnpm typecheck` | 0 | passed |
| `pnpm lint` | 0 | passed |
| `pnpm format:check` | 0 | passed |
| `pnpm test` | 0 | passed |
| `pnpm test:contracts (S1 termination table)` | 0 | passed |
| `pnpm test:contracts (S1 exit/result/shape table)` | 0 | passed |
| `pnpm test:contracts (S1 whole-attempt entry points)` | 0 | passed |
| `pnpm test:contracts (S2 authority semantics)` | 0 | passed |
| `node --input-type=module <F5/F6 and vector preservation>` | 0 | passed |
| `pnpm --filter @cocurrent/server test` | 0 | passed |
| `node outputs/reviews/aditya-FND-01-01-diagnostic.mjs <repo>` | 0 | passed |
| `PostgreSQL integration suite` | None | not_run |
| `python3 scripts/validate_pack.py` | 0 | passed |
| `python3 scripts/simulate_graph.py` | 0 | passed |
| `.venv-planning/bin/python scripts/validate_schemas.py` | 0 | passed |
| `git diff --check 460da925 HEAD` | 0 | passed |
| `ownership check over changed paths` | 0 | passed |

294 offline tests, up from 266. F5/F6 probes still refuse, all three literal vectors match,
`superseded` still reports `none`/`covered:[]`. **No DB run** — server, migrations, infra and
lockfile unchanged from `e28398ea`.

No open input question: the incomplete-coverage question from report 06 was answered and is
implemented as decided. Graph work, per-failure clearance and peer adoption not started.
