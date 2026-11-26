# Live conflict engine — charter and requirements

Status: Proposed 2026-10-06. Owner: Aditya (product), Engineer B (verification). Not scheduled; see [DELIVERY.md](DELIVERY.md).

## 1. Purpose

While several human-owned native coding sessions build one product at once, tell each session — within seconds of a save and before it finishes its task — when its in-progress code and another session's in-progress code break each other, with enough detail that the agent can act without a human relaying it.

## 2. Users and situations

| Actor | Situation | What they need |
|---|---|---|
| Participant agent (Claude Code, Codex CLI) | Mid-task; has just saved an edit | A short, exact notice at its next tool call: what changed, where it breaks, whose work, what to do |
| Participant human | Watching the session | The same notice in the session transcript; ability to ask for current conflicts |
| Project lead | Owns spec and contract approval | Visibility of cross-session breaks that imply a contract change; never asked to approve a finding |
| Operator | Runs the deployment | Health, latency and load of the engine; ability to disable it without touching verification |

## 3. Scope

In scope for the first release of the engine:
- TypeScript projects that already meet Cocurrent's pilot profile (one repository, pnpm or npm lockfile, `tsconfig.json`).
- Pairwise analysis between every two active participants of a room on the same epoch and approved spec revision.
- Findings from deterministic analysis only (layers L0–L3 in [ARCHITECTURE.md](ARCHITECTURE.md)).
- Delivery through the existing fenced session delivery, PreToolUse hook, a new PostToolUse hook, a new MCP tool, and the room event stream.

Out of scope:
- Automatic resolution, merge, or edits to any participant's files.
- Blocking a session's tools, or changing `canStart`, scope claims or verification verdicts.
- Any model, classifier or external inference (L4 is a separate, gated decision — see ADR-CE-07).
- Cross-repository analysis; analysis of binary files.
- Languages are covered in tiers (ADR-CE-10); a language is supported only at the tier its adapter is qualified for.
- Replacing the lead-approved verification profile (the engine is advisory evidence beside it).

## 4. Functional requirements

Priority: **M** must for the first release, **S** should, **C** could.

| ID | Requirement | Priority | Acceptance evidence |
|---|---|---|---|
| CE-R01 | On every admitted snapshot, the engine schedules analysis of the new snapshot against the latest admitted snapshot of every other active participant in the same room, epoch and spec revision. | M | Integration test: 3 participants, one save → exactly 2 pair analyses scheduled with exact snapshot identities |
| CE-R02 | Detect text conflicts: files changed by both sessions whose three-way merge against baseline B fails. Report file and conflicting line ranges for each side. | M | Fixture with overlapping edits → one `text_conflict` per file with correct ranges |
| CE-R03 | Detect same-symbol edits: a top-level or class-member declaration whose body changed in both sessions relative to B, even when text merges cleanly. | M | Fixture: both edit one function in non-overlapping lines → one `same_symbol_edit`, no `text_conflict` |
| CE-R04 | Detect exported API changes per session (removed, renamed, signature-changed exports, including re-exports) relative to B. | M | Unit tests per change kind; normalised signature comparison ignores formatting and comments |
| CE-R05 | Report `api_break` when a session's changed export is imported by a file the other session added or changed. | M | Fixture: A renames `getUser`, B's new file imports it → `api_break` naming both files |
| CE-R06 | Type-check the combined tree (B + A + B′) for the affected file set and report only diagnostics present in the combined view and absent from both single-session views. | M | Fixture: B's own pre-existing error is not reported; the cross-session error is, with file:line |
| CE-R07 | Run the tests related to files changed by both sessions on the combined tree, and report tests that pass in each single view and fail combined. | S | "Passes alone, fails together" fixture → exactly one `combined_test_failure` |
| CE-R08 | Compare code-derived exported shapes with agent-declared symbol claims and report drift. | S | Declared shape ≠ extracted shape → `declared_shape_drift` |
| CE-R09 | Every finding is bound to the exact ordered snapshot identities, epoch, spec revision, engine version and tool versions that produced it. | M | Schema test; finding rejected if any identity is missing |
| CE-R10 | A newer snapshot from either session makes that pair's earlier findings `stale` immediately and schedules re-analysis; a finding becomes `resolved` only when a fresh analysis of newer snapshots no longer produces it. | M | Deterministic interleaving tests including out-of-order completion |
| CE-R11 | Deliver each new open finding to the affected sessions at their next PreToolUse or PostToolUse checkpoint, once, inside the existing 10,000-character delivery budget. | M | Hook tests: delivered once, not repeated, truncation never silent (summary + pointer to the MCP tool) |
| CE-R12 | Provide an MCP tool `conflicts` that returns the caller session's current open and stale findings with full detail. | M | MCP contract test; unknown arguments refused (CC-008 rule) |
| CE-R13 | Emit room events for finding open/stale/resolved with audience limited to the involved participants and the lead. | M | Event audience test; non-involved participant sees nothing |
| CE-R14 | Render findings from deterministic templates: cause (session, file, symbol, change), effect (session, file:line, diagnostic), snapshot identities, freshness, suggested action. | M | Golden-output tests per finding kind |
| CE-R15 | Dashboard Room view lists open findings per pair with freshness. | C | Deferred: no new UI before the dashboard refresh work (CC-011) |
| CE-R16 | The engine can be disabled per deployment and per room without affecting admission, verification or delivery of other events. | M | Flag-off test: no analyses, all existing suites green |

### 4.1 Multi-language and cross-language (added 2026-10-06)

| ID | Requirement | Priority | Acceptance evidence |
|---|---|---|---|
| CE-R17 | Every language is analysed through an adapter exposing detect, symbols, imports and view diagnostics; the core contains no language-specific logic. | M | TypeScript re-implemented as an adapter with all existing cases passing unchanged |
| CE-R18 | Tier 1: text conflicts are reported for every text file regardless of language. | M | Fixture with conflicting edits in `.py`, `.go`, `.md`, `.yaml` |
| CE-R19 | Tier 2: same-symbol edits and `api_break` are reported for every language with a bundled tree-sitter grammar and adapter queries. | M | Python and Go fixtures for a same-function edit and a changed signature used by the other session |
| CE-R20 | Tier 3: combined-only diagnostics with subtraction are reported for each qualified checker language. | M (TS), S (Python, Go), C (others) | Per-language rename/signature fixtures equivalent to CE-VV-08–14 |
| CE-R21 | When a contract file exists (OpenAPI, protobuf, GraphQL SDL), a breaking change to it in one session is reported to sessions whose changed code consumes it. | S | OpenAPI field removal with a TypeScript client in the other session → `schema_break` |
| CE-R22 | The boundary layer reports a producer change in one session's view that a consumer in the other session's view uses, across languages (HTTP route and fields, SQL table and column, event topic, config key). | S | Python FastAPI response drops `email`; TypeScript frontend reads `user.email` → `contract_break` naming both files |
| CE-R23 | A finding about an approved contract names the spec graph `contract` node it concerns. | S | Finding carries the node id when the path maps to an approved contract |
| CE-R24 | Per-language and per-framework coverage is published (tier, checker version, extractors) and shown by `doctor`. | M | Coverage table generated from the adapter registry |

## 5. Non-functional requirements

| ID | Requirement | Target | Measured how |
|---|---|---|---|
| CE-N01 | Latency L0–L1, admitted snapshot → finding stored | p95 ≤ 1 s, warm | Benchmark B-CE-1 on the fixture and on this repository |
| CE-N02 | Latency L2, admitted snapshot → combined type-check finding stored | p95 ≤ 5 s, warm, ≤ 2 000 affected files | Benchmark B-CE-2 |
| CE-N03 | End-to-end save → agent receives finding | p95 ≤ save-to-admission + engine latency + one tool call; report separately for Claude Code and Codex | Native rehearsal with nonce findings |
| CE-N04 | Precision of deterministic findings (finding judged correct by a human reviewer) | ≥ 0.95 for `text_conflict`, `api_break`, `combined_type_error`; ≥ 0.80 for `same_symbol_edit` | Labelled pilot sample, denominators reported |
| CE-N05 | Recall on seeded conflict corpus | ≥ 0.90 for build-level conflicts | Seeded corpus (VERIFICATION.md §4) |
| CE-N06 | Resource bound | Fast lane ≤ 1 CPU and ≤ 1 GiB per room on the pilot host; never delays the approved-profile runner by more than 10% queue time | Load test with five sessions |
| CE-N07 | Backpressure | Latest-only per pair: at most one running and one pending analysis per pair; older pending work is dropped | Burst-save test |
| CE-N08 | Isolation | Analysis reads source only from the private store; combined-tree work runs under the runner's container limits; no network | Isolation probes reused from CC-006 |
| CE-N09 | Privacy | No new data leaves the deployment; findings contain paths, symbol names, diagnostic text and short code excerpts (≤ 3 lines) only | Data inventory entry + canary test |
| CE-N10 | Determinism | Same inputs → byte-identical findings and finding IDs | Replay test |
| CE-N12 | Tier 2 latency per pair (tree-sitter parse + queries) | p95 ≤ 300 ms warm | Benchmark per language |
| CE-N13 | Boundary-layer latency per pair | p95 ≤ 1 s warm on a repository with ≤ 500 routes/queries | Benchmark B-CE-5 |
| CE-N14 | Code-executing checkers never run outside the sandbox | Always | Isolation probe per Tier 3 language (ADR-CE-12) |
| CE-N11 | Availability | Engine failure degrades to "conflict analysis unavailable" status for the room; never blocks admission or verification | Fault-injection test |

## 6. Constraints

- Product rule R08: no external inference or background AI. The engine uses compilers, Git and test runners only.
- R09: every result is bound to exact inputs and becomes historical on any relevant change.
- R10: claims are advisory; the engine cannot stop filesystem writes and must not pretend to.
- R12: source transport rules and the sensitive-path policy (CC-004) apply unchanged; the engine never sees excluded files.
- Trusted-harness rule (docs/VERIFICATION.md): tests are resolved from the trusted harness, never from participant-editable scripts.
- Never write into a participant's checkout, index or branch.
- Dependencies: prefer what the repository already installs (TypeScript 5.9, Git, Vitest, Docker runner).

## 7. Success measures (pilot)

Proposed, not measured: in a two-week design-partner pilot, at least 70% of cross-session build breaks are reported to the affected session before either session finishes its task; fewer than 20% of delivered findings are judged unhelpful by participants (hypothesis H03); no finding is ever shown as current for superseded snapshots.

## 8. Assumptions and open questions

1. Participants save frequently enough for the companion to capture in-progress work (current debounce: 120 ms write-finish + 300 ms quiet).
2. Baseline B has an installable dependency set; a participant changing the lockfile yields `setup_required` for L2/L3.
3. Open: are `text_conflict` and `combined_type_error` warnings only, or blockers for overlapping scope? (ADR-CE-06 proposes warnings.)
4. Which Tier 3 languages and which frameworks' extractors come first: decided from design-partner stacks (CC-002), not guessed.
5. Open: whether L4 is ever needed (decided by measurement, ADR-CE-07).
