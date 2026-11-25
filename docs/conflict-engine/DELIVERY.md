# Live conflict engine — delivery plan, backlog and risks

Status: Proposed 2026-10-06. Not part of the 52-ticket, 728-hour plan. Starting it needs a change record that names the displaced work or the reserve hours used (plan scope-control rule).

## 1. Prerequisites

| Prerequisite | Why |
|---|---|
| CC-005 — verification wired into the shipped server | The engine hangs off the same admission and composition root |
| CC-004 — sensitive-path policy | The engine must never see credential files |
| CC-008 — model-facing input rule | The new MCP tool follows the same refusal rule |
| CC-007 — honest doctor | Delivery claims per client and worktree layout |
| CC-011 — dashboard refresh | Only for the optional Room view (CE-R15) |

## 2. Phases

| Phase | Goal | Tickets | Estimate (person-hours) | Exit |
|---|---|---|---|---|
| E0 | Library proven on fixtures | CE-001–CE-004 | 44–64 | CE-VV-02…14, 30, 34 pass; B-CE-1/2 measured on fixture |
| E1 | Server fast lane and delivery | CE-005–CE-009 | 52–76 | CE-VV-01, 20–29, 31–33, 35 pass; findings reach a hook end to end |
| E2 | Related tests and native proof | CE-010–CE-012 | 36–56 | CE-VV-15–18; native acceptance §5 on one Claude and one Codex version |
| E3 | Pilot measurement | CE-013–CE-014 | 16–24 | Precision/recall report; decision record on ADR-CE-06 and ADR-CE-07 |
| | **Total** | 14 tickets | **148–220** | |

## 3. Backlog

| ID | Ticket | Owner (proposed) | Hours | Depends on | Acceptance |
|---|---|---|---:|---|---|
| CE-001 | Create `packages/conflicts`: overlay/view model, L0 three-way merge per shared file | Aditya | 10–14 | — | CE-VV-02, 03 |
| CE-002 | Symbol map and same-symbol detection | Aditya | 10–14 | CE-001 | CE-VV-04, 05 |
| CE-003 | Export surface, delta, import index, `api_break` | Engineer B | 12–18 | CE-001 | CE-VV-06–09 |
| CE-004 | Incremental language service over virtual overlay host; subtraction; partial coverage cap | Aditya | 12–18 | CE-003 | CE-VV-10–14, 16; B-CE-2 on fixture |
| CE-005 | Migration `0018`, finding store, finding identity, lifecycle transitions | Aditya | 10–14 | CE-001, CC-005 | CE-VV-20–24, 34 |
| CE-006 | Fast-lane scheduler: pairs, latest-only backpressure, cancellation, disable flag | Aditya | 12–16 | CE-005 | CE-VV-01, 21, 31, 32 |
| CE-007 | Room events with pair+lead audience; HTTP route with existing authorisation | Engineer B | 8–12 | CE-005 | CE-VV-28, 29 |
| CE-008 | Templates; PreToolUse detail; new PostToolUse hook installer; once-only delivery | Engineer B | 12–18 | CE-007, CC-007 | CE-VV-25, 26, 30 |
| CE-009 | MCP tool `conflicts` | Engineer B | 6–8 | CE-005, CC-008 | CE-VV-27 |
| CE-010 | Engine image keyed by lockfile digest; `setup_required` path; isolation probes reused | Engineer B | 10–14 | CE-004, CC-006 | CE-VV-15, 33 |
| CE-011 | L3 related tests through trusted runner at lowest priority | Aditya | 14–22 | CE-006, CC-005 | CE-VV-17, 18; B-CE-3 |
| CE-012 | Native acceptance on exact client versions | Engineer B | 12–20 | CE-008 | VERIFICATION §5 evidence |
| CE-013 | Seeded corpus and recall measurement | Engineer B | 8–12 | CE-004 | Corpus ≥ 40 pairs, recall reported |
| CE-014 | Pilot labelling, precision report, decisions on blocking and L4 | Aditya | 8–12 | CE-012, design partners | Report + updated ADR-CE-06/07 |

## 4. Risks

| ID | Risk | Likelihood | Impact | Mitigation | Trigger |
|---|---|---|---|---|---|
| CE-K01 | False findings train agents to ignore the channel | Medium | High | Subtraction rule; precision gate CE-N04; once-only delivery; label feedback | > 20% not-helpful labels |
| CE-K02 | Type-check latency too high on partner repositories | Medium | Medium | Affected-set cap, partial coverage, ADR-CE-05 revisit (tsgo) | B-CE-2 p95 > 5 s |
| CE-K03 | Fast lane starves approved verification on the shared host | Low | High | Separate pool, CPU cap, L3 lowest priority | B-CE-3 > 10% |
| CE-K04 | Agents never see findings because hooks are untrusted or not discovered | Medium | High | Doctor honesty (CC-007), MCP pull tool, skill instruction to call `conflicts` before finishing | Native acceptance shows missing delivery |
| CE-K05 | Language-service memory growth over long sessions | Medium | Medium | Per-epoch service recycle; B-CE-4 | Memory trend in B-CE-4 |
| CE-K06 | Findings leak another session's in-progress work to the wrong person | Low | High | Pair+lead audience; authorisation tests | Any CE-VV-28/29 failure |
| CE-K07 | Scope creep into automatic resolution or a classifier | Medium | Medium | ADR-CE-01/07; change control | Unplanned model integration request |
| CE-K08 | Monorepo layouts the virtual host does not resolve (project references, path aliases) | Medium | Medium | Use the base `tsconfig` resolution; fixture per layout | Partner repository fails E0 cases |

## 5. Traceability

| Requirement | Tickets | Cases |
|---|---|---|
| CE-R01 | CE-006 | CE-VV-01 |
| CE-R02 | CE-001 | CE-VV-02, 03 |
| CE-R03 | CE-002 | CE-VV-04, 05 |
| CE-R04 | CE-003 | CE-VV-06, 07 |
| CE-R05 | CE-003 | CE-VV-08, 09 |
| CE-R06 | CE-004, CE-010 | CE-VV-10–16 |
| CE-R07 | CE-011 | CE-VV-17, 18 |
| CE-R08 | CE-003 | CE-VV-19 |
| CE-R09 | CE-005 | CE-VV-20 |
| CE-R10 | CE-005, CE-006 | CE-VV-21–24 |
| CE-R11 | CE-008 | CE-VV-25, 26 |
| CE-R12 | CE-009 | CE-VV-27 |
| CE-R13 | CE-007 | CE-VV-28, 29 |
| CE-R14 | CE-008 | CE-VV-30 |
| CE-R15 | (deferred) | — |
| CE-R16 | CE-006 | CE-VV-31 |
| CE-N01/N02 | CE-004, CE-006 | B-CE-1, B-CE-2 |
| CE-N03 | CE-012 | Native acceptance |
| CE-N04/N05 | CE-013, CE-014 | Corpus, labels |
| CE-N06/N07 | CE-006 | B-CE-3, CE-VV-32 |
| CE-N08/N09 | CE-010 | CE-VV-33 |
| CE-N10/N11 | CE-005 | CE-VV-34, 35 |
