# Live conflict engine — verification and validation plan

Status: Proposed 2026-10-06. Every case below must pass on the exact candidate commit before a phase is accepted. Failed, skipped and not-run results stay visible.

## 1. Test layers

| Layer | What | Where | Runs in CI |
|---|---|---|---|
| Unit | Symbol map, export-surface normalisation, import resolution, diagnostic normalisation, subtraction, finding identity, templates | `packages/conflicts/test` | Offline job |
| Fixture integration | Engine library on synthetic two-session fixture projects (overlays as maps over a base tree) | `packages/conflicts/test/fixtures` | Offline job |
| Server integration | Scheduler, finding store, lifecycle, events, audience, MCP tool, HTTP route | `apps/server/test/*conflicts*.integration.ts` | Database job |
| Delivery | PreToolUse/PostToolUse rendering, once-only delivery, budget | `packages/adapters/test` | Offline job |
| Benchmarks | Latency and resource budgets | `packages/conflicts/bench` | Manual + nightly when hosted |
| Native rehearsal | Real Claude Code and Codex sessions receive findings | Operator runbook | Manual, per qualified version |

## 2. Case catalogue

| ID | Requirement | Case | Expected |
|---|---|---|---|
| CE-VV-01 | CE-R01 | Three active participants; A saves | Two pair analyses with exact snapshot identities; absent participant excluded |
| CE-VV-02 | CE-R02 | A and B edit overlapping lines of one file | One `text_conflict` with both sides' ranges |
| CE-VV-03 | CE-R02 | A and B edit different lines of one file | No `text_conflict` |
| CE-VV-04 | CE-R03 | Both change one function body in non-overlapping lines | One `same_symbol_edit`; no `text_conflict` |
| CE-VV-05 | CE-R03 | Both make the identical change | No finding |
| CE-VV-06 | CE-R04 | Export removed / added / renamed / signature changed / only formatting changed | Correct delta per kind; formatting-only → none |
| CE-VV-07 | CE-R04 | Re-export `export { x as y }` and `export *` changes | Delta attributed to the re-exporting file |
| CE-VV-08 | CE-R05 | A renames `getUser`; B's new file imports `getUser` | `api_break` naming A's change and B's importing file |
| CE-VV-09 | CE-R05 | A renames an export only its own files import | No `api_break` |
| CE-VV-10 | CE-R06 | A changes a parameter type; B's new caller passes the old type | `combined_type_error` at B's file:line, cause A |
| CE-VV-11 | CE-R06 | B has its own type error unrelated to A | Not reported |
| CE-VV-12 | CE-R06 | A deletes a file B imports | `combined_type_error` (module not found) at B's import |
| CE-VV-13 | CE-R06 | Independent compatible changes in both | Zero findings (false-positive guard) |
| CE-VV-14 | CE-R06 | Lines shift between views (A inserts lines above B's error site) | Matching by line text still subtracts correctly |
| CE-VV-15 | CE-R06 | Lockfile changed by B | Pair `setup_required`; L0–L1 still reported |
| CE-VV-16 | CE-R06 | Pathological type (deeply recursive conditional types) | Stops at 20 s cap, `coverage: partial`, no crash |
| CE-VV-17 | CE-R07 | Test passes with A alone and B alone, fails combined | One `combined_test_failure` |
| CE-VV-18 | CE-R07 | Candidate edits package.json scripts to `true` | Trusted harness still runs the real test (no manufactured pass) |
| CE-VV-19 | CE-R08 | Declared symbol shape differs from code | `declared_shape_drift` |
| CE-VV-20 | CE-R09 | Finding missing any identity field | Rejected by schema |
| CE-VV-21 | CE-R10 | A saves again while analysis of the previous snapshot is running | Running analysis cancelled at next layer boundary; old findings stale; new analysis decides |
| CE-VV-22 | CE-R10 | Older analysis completes after newer one | Older result never becomes current |
| CE-VV-23 | CE-R10 | A fixes the break | Finding resolved only after the fresh analysis; never by silence |
| CE-VV-24 | CE-R10 | Engine fails mid-analysis | No finding cleared; `conflict.unavailable` emitted |
| CE-VV-25 | CE-R11 | New finding, then repeated hook calls | Delivered exactly once per session |
| CE-VV-26 | CE-R11 | Eight open findings | Five rendered + "3 more — call conflicts"; under 10 000 characters |
| CE-VV-27 | CE-R12 | `conflicts` with unknown argument | Refused with the stable error code (CC-008) |
| CE-VV-28 | CE-R13 | Participant C not in the pair | Receives no event and no delivery for that finding |
| CE-VV-29 | CE-R13 | Wrong company/project caller on HTTP route | Denied, no data (CC-009 matrix) |
| CE-VV-30 | CE-R14 | Each finding kind | Golden rendered text matches |
| CE-VV-31 | CE-R16 | Engine disabled | No analyses; all existing suites green; room shows unavailable reason |
| CE-VV-32 | CE-N07 | A saves 20 times in 5 s | At most one running + one pending per pair; final findings match a single analysis of the last snapshots |
| CE-VV-33 | CE-N08 | Credential canary file in a participant tree | Never reaches the engine (CC-004 policy) |
| CE-VV-34 | CE-N10 | Same inputs twice | Byte-identical findings and IDs |
| CE-VV-35 | CE-N11 | Database unavailable during analysis | Nothing recorded or delivered as current |

### 2.1 Multi-language and cross-language cases

| ID | Requirement | Case | Expected |
|---|---|---|---|
| CE-VV-36 | CE-R17 | All CE-VV-01–35 through the TypeScript adapter | Unchanged results |
| CE-VV-37 | CE-R18 | Overlapping edits in Python, Go, YAML and Markdown | One `text_conflict` each |
| CE-VV-38 | CE-R19 | Python: both sessions edit one function on separate lines | `same_symbol_edit` |
| CE-VV-39 | CE-R19 | Go: A changes an exported function's parameters; B's new file calls it | `api_break` |
| CE-VV-40 | CE-R20 | Python with pyright: A renames a function B calls | `combined_type_error` at B's line; B's own errors subtracted |
| CE-VV-41 | CE-R20 | Go with gopls: A deletes a package B imports | `combined_type_error` at B's import |
| CE-VV-42 | CE-R21 | A removes a response property from `openapi.yaml`; B's TypeScript client reads it | `schema_break` naming the operation and B's file:line |
| CE-VV-43 | CE-R22 | A (FastAPI) removes `email` from a response model; B (TypeScript) reads `user.email` from that endpoint | `contract_break`, cause A's model file, effect B's file:line |
| CE-VV-44 | CE-R22 | A drops a column in a migration; B's new query selects it | `contract_break` (SQL) |
| CE-VV-45 | CE-R22 | Same route path but a different HTTP method | No finding (false-positive guard) |
| CE-VV-46 | CE-R23 | Finding on a file mapped to approved contract `ctr.email` | Finding names `ctr.email` |
| CE-VV-47 | CE-N14 | A Rust `build.rs` that writes outside the view or opens a socket | Blocked by the sandbox; analysis reports `partial`, host untouched |

## 3. Benchmarks

| ID | Measure | Setup | Pass |
|---|---|---|---|
| B-CE-1 | Admitted snapshot → L0–L1 findings stored | Fixture repo; this repository's `packages/` as a realistic base; 100 synthetic saves | p95 ≤ 1 s warm |
| B-CE-2 | Admitted snapshot → L2 findings stored | Same; affected set ≤ 2 000 files | p95 ≤ 5 s warm; cold reported separately |
| B-CE-3 | Fast-lane impact on approved-profile queue time | Five sessions, 15 minutes, A46 workload with engine on vs off | ≤ 10% increase |
| B-CE-4 | Memory of a long-lived language service | Five sessions, 1 hour | ≤ 1 GiB per room, no growth trend |

| B-CE-5 | Boundary layer per pair | Polyglot fixture (TypeScript frontend, Python and Go services, 300 routes) | p95 ≤ 1 s warm |

Report cold and warm, hardware, repository size and file counts with every number.

## 4. Seeded conflict corpus (recall)

Build at least 40 seeded pairs from real open-source TypeScript repositories' history: take two commits that touched related code in the same week, replay them as concurrent overlays on their merge base, and label by running the full build and tests on the merge. Include polyglot repositories (frontend and backend in different languages) so cross-language breaks are in the corpus. Measure recall of build-level and contract-level conflicts (target ≥ 0.90) and the false-finding rate on pairs whose merge builds and tests clean.

## 5. Native acceptance

Operator-run, per exact client version, with evidence recorded as in the main runbook:
1. Claude Code: A changes an exported signature; B, mid-task, receives the finding through PostToolUse after its next edit. Record save → admission → finding → delivery timestamps.
2. Codex (standalone clone): same through PreToolUse; record the delay when a long shell command is running.
3. Untrusted hooks: finding is still available through the `conflicts` MCP tool; nothing claims delivery.
4. Agent behaviour: does the agent act on the notice? Record outcome without coaching.

## 6. Validation with users

During the pilot, each delivered finding is labelled by the participant or reviewer as helpful / not helpful / wrong. Report denominators. Investigate if more than 20% are not helpful (hypothesis H03). These labels also form the dataset for ADR-CE-07.
