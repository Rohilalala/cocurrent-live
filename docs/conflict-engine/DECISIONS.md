# Live conflict engine — decision records

Status values: Proposed, Accepted, Rejected, Superseded. All records below are **Proposed** (2026-10-06) until the product owner accepts them. Format follows the project decision register: problem, options, decision, consequences, revisit trigger.

## ADR-CE-01 — Deterministic analysis first; no model in detection

- **Problem.** The engine must say "your code breaks theirs" quickly and be trusted. Product rule R08 forbids external inference.
- **Options.** (a) Compilers, Git and tests only. (b) Deterministic layers plus a classifier for residue. (c) An LLM reviewing pairs of diffs.
- **Evidence.** Build/type conflicts are the dominant measurable class of "clean merge, broken product" (Crystal: a third of clean merges). Published classifiers for conflict or defect prediction reach precision 0.13–0.63 — too low to interrupt an agent. Deterministic findings carry exact file:line evidence.
- **Decision.** (a). Detection uses Git, the TypeScript compiler and the trusted test runner only.
- **Consequences.** Behavioural interference that types and existing tests miss is reported only as `same_symbol_edit`. No data leaves the deployment.
- **Revisit.** After the pilot, if labelled outcomes show material missed breaks in same-symbol pairs (see ADR-CE-07).

## ADR-CE-02 — Pairwise analysis, not only whole-room assembly

- **Problem.** The verification lane assembles all participants into one candidate. One unrelated failure masks who broke whom, and a room-wide result cannot be addressed to a specific session.
- **Options.** (a) Whole room only. (b) Every pair. (c) Pairs plus whole room.
- **Decision.** (c): the engine analyses pairs; the existing verification lane keeps the whole-room candidate.
- **Consequences.** Work grows with n(n−1)/2 pairs; at the pilot's five sessions that is 10 pairs, and L1 prunes most of them before L2. Three-way interactions that only appear with three sessions are left to the whole-room lane.
- **Revisit.** If rooms exceed 8 active sessions.

## ADR-CE-03 — Report only what the combination introduces (subtraction rule)

- **Problem.** Each session's in-progress tree is often broken on its own; repeating a session's own errors back to it is noise.
- **Decision.** L2 and L3 report a diagnostic or failing test only if it appears in the combined view and in neither single view. Diagnostics are matched by file, code, flattened message and source-line text, not line number.
- **Consequences.** Three type-checks per candidate pair instead of one; mitigated by the incremental language service. A real cross-session break that coincides textually with an existing single-view error is suppressed (rare; accepted).
- **Revisit.** If precision on labelled samples falls below CE-N04.

## ADR-CE-04 — Separate fast lane from the verification runner

- **Problem.** The verification lane runs one approved-profile job at a time with seconds-to-minutes jobs; fast findings would queue behind it.
- **Decision.** L0–L2 run in their own worker pool (default one worker, one CPU). L3 uses the existing runner at lowest priority and never pre-empts approved checks.
- **Consequences.** One more process to operate; resource caps in CE-N06.
- **Revisit.** When the verification runner moves to a separate worker host (decision D07).

## ADR-CE-05 — TypeScript compiler API 5.9 now; native compiler later

- **Problem.** The fastest type-checker (TypeScript 7 native, `tsgo`) is 7–12× faster on published benchmarks but has no programmatic API until 7.1; the engine needs a long-lived incremental language service and AST access.
- **Options.** (a) TS 5.9 language service (already installed). (b) `tsgo` CLI per check. (c) tree-sitter for parsing plus `tsgo` for checks.
- **Decision.** (a) for the first release: no new dependency, one toolchain, incremental reuse. Measure against CE-N02.
- **Consequences.** Slower cold checks on large repositories.
- **Revisit.** When TS 7.1 ships a stable API, or if CE-N02 fails on a design-partner repository.

## ADR-CE-06 — Findings are advisory; they never block

- **Problem.** Should a `text_conflict` or `combined_type_error` stop a session or its scope?
- **Options.** (a) Advisory only. (b) Block the affected scope's `canStart`. (c) Block tool use.
- **Decision.** (a). Findings inform; blocking stays with declared claims (R10) and the approved profile. Tool use is never blocked (hooks always exit 0).
- **Consequences.** An agent can ignore a finding; the whole-room verification still catches the break before acceptance.
- **Revisit.** After pilot data on how often agents act on findings. Open question for the owner (REQUIREMENTS §8).

## ADR-CE-07 — Classifier layer (L4) deferred and gated

- **Problem.** Some same-function edits interfere behaviourally with no type or test signal.
- **Options.** (a) Nothing beyond `same_symbol_edit`. (b) Deterministic risk score (symbol overlap, call distance, change size). (c) Local model (code embeddings + gradient boosting). (d) Vendor classifier (Jev).
- **Decision.** (a) now. Collect labels from L2/L3 outcomes and participant feedback during the pilot. Consider (b) first; (c) needs an owner ruling on whether local inference falls under R08; (d) additionally needs an R08 amendment, signed data terms and the go/no-go gates in the engineering library's Jev research.
- **Consequences.** No probabilistic output in the first release.
- **Revisit.** End of pilot (labels available).

## ADR-CE-08 — Delivery via existing fenced channel plus PostToolUse

- **Problem.** The agent must read findings while building.
- **Options.** (a) Next prompt only. (b) PreToolUse (existing, ≤ once per 5 s). (c) Add PostToolUse after edits. (d) Interrupt the running agent.
- **Decision.** (b) + (c) + an MCP pull tool. (d) is not possible with supported clients (R06) and is not attempted.
- **Consequences.** Latency to the agent is bounded by its next tool call; a long shell command delays delivery (observed 10.1 s for Codex). Codex PostToolUse support must be qualified per exact version before it is claimed.
- **Revisit.** When native clients add supported push channels.

## ADR-CE-09 — Language scope: TypeScript only

- **Decision.** First release supports TypeScript/TSX projects with a single root `tsconfig.json` or project references. Other files still get L0 text conflicts.
- **Revisit.** Customer demand recorded in CC-050.
