# aditya — evidence status/exit semantics — READY_FOR_REVIEW

Branch `agent/aditya/w0` · foundation `460da925` · **tested implementation `af75b5300c70`**
`FND-01-06-report.json` validates via the Python validator and the package's own
`validateAgentReport`. Earlier reports preserved.

Bounded to the **status/exit** section of the evidence adoption decision v1. Per-failure
clearance and graph hashing untouched. F5/F6 implementations not redone — only re-verified.

## Reproduced before fixing

The reported bug, plus six neighbouring divergences found by probing the same area:

| Case | Before | After |
|---|---|---|
| `superseded` with passing rows | `problems:[]`, **full coverage** | `[]`, `authority:none`, `covered:[]` |
| `cancelled` / `checking` | observations rejected outright | retained, `authority:none`, `covered:[]` |
| `incomplete` | observations rejected outright | retained, `authority:limited` |
| pre-execution + `not_run`/null rows | `EXECUTION_IN_NON_EXECUTING_STATE` | accepted (empty list too) |
| pre-execution + completed row | accepted as same error | `COMPLETED_CHECK_BEFORE_EXECUTION` |
| `failed` + null exit | refused outright | accepted **only** with termination; else `FAILED_NULL_WITHOUT_TERMINATION` |
| `passed` hiding excluded participant | **accepted** | `PASSED_WITH_EXCLUDED_PARTICIPANTS` |

## Root cause

Status was treated as a *consistency* question. A record that merely fails to contradict
itself is not eligible evidence — a `superseded` candidate carrying honest passing
observations is exactly that. **Coverage now gates authority itself** rather than relying on
a later caller to refuse.

Statuses group over the existing wire enum, adding no public status or result value:
pre-execution (`queued`/`assembling`/`conflict`/`setup_required`) may carry `not_run` rows or
nothing, never a completed check; non-authoritative (`checking`/`cancelled`/`superseded`) may
retain historical observations that earn nothing; coverage-limited (`incomplete`) retains real
subset observations, which may expose failures, at limited authority; authoritative
(`passed`/`failed`) grants current coverage.

`passed` requires an actual exit 0 for every approved check and may not conceal an excluded
expected participant — that candidate is `incomplete`. A complete `failed` candidate still
contributes its valid passed checks at approved scope.

A `failed` row may carry a null exit **only** when execution started and was interrupted,
killed or timed out, recording minimal internal termination metadata. That is the only thing
separating it from a check that never started (`not_run`, null, no termination). No exit code
is invented; a null exit is not proof of a semantic assertion failure; `evidenceRef` stays a
pointer.

Four existing tests asserted the superseded behaviour and were **updated to the policy**
rather than left passing against it.

## Evidence

| `git --no-optional-locks status --short && git rev-parse HEAD` | 0 | passed |
| `node --input-type=module <status/exit probes> (BEFORE)` | 0 | passed |
| `node --input-type=module <same probes> (AFTER)` | 0 | passed |
| `pnpm install --frozen-lockfile` | 0 | passed |
| `pnpm build` | 0 | passed |
| `pnpm typecheck` | 0 | passed |
| `pnpm lint` | 0 | passed |
| `pnpm format:check` | 0 | passed |
| `pnpm test` | 0 | passed |
| `pnpm test:contracts (status classification table)` | 0 | passed |
| `pnpm test:contracts (per-check result/exit/termination table)` | 0 | passed |
| `pnpm test:contracts (status x observations matrix)` | 0 | passed |
| `pnpm test:contracts (clearing gated on authority)` | 0 | passed |
| `node --input-type=module <F5/F6 preservation probes>` | 0 | passed |
| `pnpm --filter @cocurrent/server test` | 0 | passed |
| `node outputs/reviews/aditya-FND-01-01-diagnostic.mjs <repo>` | 0 | passed |
| `PostgreSQL integration suite` | None | not_run |
| `python3 scripts/validate_pack.py` | 0 | passed |
| `python3 scripts/simulate_graph.py` | 0 | passed |
| `.venv-planning/bin/python scripts/validate_schemas.py` | 0 | passed |
| `git diff --check 460da925 HEAD` | 0 | passed |
| `ownership check over changed paths` | 0 | passed |

266 offline tests, up from 238. F5/F6 probes still refuse (`NOT_AN_APPROVED_PROFILE`,
`PARTICIPANTS_DROPPED`); all three literal vectors unchanged. **No DB run** — server,
migrations, infra and lockfile unchanged from accepted `e28398ea`.

## One unresolved input question

`incomplete` yields `authority: "limited"` and **returns its real covered criteria**, so a
caller ignoring `authority` would read the same covered list as an authoritative record. The
alternative is returning `covered: []` for `limited` as well, exposing subset observations
through a separate field. The decision text is satisfied either way. I preserved the
observations because discarding them loses the failures they expose — but this is the boundary
most likely to be misread. Please confirm the shape before Priyanshu adopts it.
