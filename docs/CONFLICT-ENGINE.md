# Live conflict engine — proposed architecture

Status: **Proposal, 2026-10-06.** Not approved, not scheduled in the 52-ticket plan, not implemented. Baseline inspected: `94ae486`.

## 1. Problem

Several human-owned native sessions (Claude Code, Codex CLI) build the same TypeScript product at once, each in its own worktree. Today Cocurrent tells an agent about **declared** overlap (scope claims) and, after the slow lane runs, whether the **combined** candidate passes the lead-approved checks. It cannot tell an agent, while it is still building, that the code it just saved breaks a teammate's in-progress work, or that a teammate's save just broke it.

Research finding that sets the target: in Crystal's study of 550k versions, a third of merges Git called clean still had build or test conflicts, and they lived for days. Recent multi-agent studies show cross-agent pairs conflict at roughly twice the same-agent rate. The STALE benchmark found that a short notice describing the concurrent change recovered 82% of failing runs. **Detection plus a precise, early notice is the product; automatic resolution is not required.**

Goal: from a saved file to a finding readable by every affected session in **≤ 3 s p95** for compile- and contract-level breaks, without calling a model.

## 2. What exists and what is missing

| Reused as is | Location |
|---|---|
| Saved-file capture: chokidar, 120 ms write-finish + 300 ms debounce, full overlay per participant against baseline B | `apps/companion` |
| Authenticated snapshot admission under the room lock, excluded paths, stale-context refusal | `apps/server/src/collab/transport.ts` |
| Candidate identity, supersede, `current`/`stale`/`historical` binding | `apps/server/src/collab/verification.ts` |
| Private bare Git store, synthetic commits, `git merge-tree --write-tree` | `apps/runner/src/demo-runner.ts` |
| Constrained execution: `--network none --read-only --cap-drop ALL`, CPU/memory/PID/time limits | `apps/runner` |
| Fenced per-session delivery with leases, receipts, ordering | `apps/server/src/collab/delivery.ts`, `packages/adapters` session store |
| Mid-turn checkpoint: PreToolUse hook, `additionalContext`, polled ≤ once per 5 s | `packages/adapters/src/pilot-hooks.ts` |
| Declared claims: path, contract, symbol (agent-declared shape) | `apps/server/src/collab/scope.ts` |

| Missing | Consequence |
|---|---|
| Any source parsing: no symbol, import or reference graph (`packages/analysis` works on the approved requirements graph and path patterns only) | Cannot see that a changed export has callers in a teammate's tree |
| Pairwise analysis; the runner assembles the whole room only | One unrelated failure masks who broke whom |
| A type-check profile (the only approved check is the email contract harness) | Different-file type breaks are invisible |
| A fast lane separate from the single host-wide runner lane | Fast findings would queue behind 10 s jobs |
| PostToolUse hook; delivery carries candidate status, not finding detail | The agent learns "failed" but must call `status` to learn what |

Measured today (A46, five sessions): warm save → feedback p95 ≈ 560 ms, execution ≈ 870 ms; native mid-turn delivery 3.9 s (Claude) and 10.1 s (Codex, bounded by a running shell command).

## 3. Architecture

```
 session A save ─▶ companion ─▶ admission ─┬─▶ slow lane (existing): whole-room candidate → approved profile → verdict
 session B save ─▶ companion ─▶ admission ─┤
                                           └─▶ conflict engine (new, fast lane, per affected pair)
                                                L0 overlap ─▶ L1 API delta ─▶ L2 combined type-check ─▶ L3 related tests
                                                                    │ residue only, if approved: L4 classifier
                                                                    ▼
                                                   findings store (bound to snapshot identities)
                                                                    ▼
                                fenced delivery ─▶ PreToolUse / PostToolUse hook ─▶ agent context
                                                ─▶ MCP tool `conflicts` (pull) and dashboard Room
```

Each layer runs only when the cheaper layer before it raises a signal, so most saves stop at L0–L1 in well under a second.

### L0 — overlap (~50 ms per affected pair)
- Synthetic tree per participant snapshot is already built by the runner's private store. Run `git merge-tree --write-tree` for each pair (new snapshot × every other active participant), not only the whole room.
- Use a structured merge driver (Mergiraf: tree-sitter + GumTree, supports TypeScript) so both sessions adding imports to the same file is not reported as a conflict.
- tree-sitter symbol map of changed files: report "both sessions edited `computeInvoice()`" even when the text merges cleanly.
- Output: `text_conflict` (blocking-grade evidence), `same_symbol_edit` (warning).

### L1 — exported API delta (~100–300 ms)
- For each changed file, extract the exported surface (tree-sitter export extractor first; `isolatedDeclarations`-style declaration emit where the project enables it) and diff it against B.
- Maintain an import/reference index (file → imported symbols) over B plus every participant's **in-progress** overlay, updated incrementally per save.
- A changed or removed export whose importers live in another participant's overlay, or in files that participant has claimed, becomes a **candidate pair** for L2.
- Compare against agent-declared symbol shapes in `scope.ts`: a code-derived shape that differs from the declared one is `declared_shape_drift`.

### L2 — combined type-check (1–5 s)
- For each candidate pair, materialise B + A + B′ (the pair's overlays) in the private store and run the TypeScript compiler with `--noEmit`, scoped to the affected projects.
- Report only diagnostics present in the combined tree **and absent from A-alone and B-alone**. Those are the true cross-session breaks; each session's own errors are its own business.
- Compiler choice: TypeScript 7 native (`tsgo`) CLI for speed (7–12× faster than TS 6 on published benchmarks); it has no programmatic API until 7.1, so L1 tooling that needs the API stays on the TS 6 package.
- Dependencies come from a pre-built image keyed by lockfile digest (existing trusted-harness rule). A participant who changes the lockfile gets `setup_required`, never an online install.
- Runs in the same constrained container settings as the runner; type-checking does not execute candidate code, but the tree is still untrusted input.

### L3 — related tests (5–60 s, debounced)
- Only for pairs that pass L2 but share a call chain. Use the import graph (Vitest `related` mode) to pick tests touching files changed by both sessions. Run them on the combined tree in the existing runner, with trusted harness rules (scripts are never resolved from a participant-editable `package.json`).
- Report tests that pass for A-alone and B-alone but fail combined ("passes alone, fails together").
- This lane is lower priority than the approved-profile slow lane and can be skipped under load; skipping is reported, never shown as a pass.

### L4 — residue classifier (optional, advisory, ~250 ms)
- Scope: pairs that edit the same function or a direct caller/callee and show no L0–L3 failure, i.e. possible behavioural interference that types and existing tests cannot see.
- Start deterministic: a rule score from symbol overlap, call distance, both-edited-one-body, change size. Measure it first.
- Only if that rule score is not good enough: a classifier. Options, in order:
  1. a local model (code embeddings + gradient boosting) — no data leaves the host and no new vendor;
  2. Jev (TypeSafe AI) typed score — fast and cheap per vendor docs, but it sends source to a US-hosted vendor with purpose-based retention.
- Labels come for free from L2/L3 outcomes and from later slow-lane failures, so the model can be calibrated on this product's own data.
- Published comparables are weak (merge-conflict prediction precision 0.48–0.63; just-in-time defect prediction precision 0.13–0.23). So L4 output is always a **heads-up**, never a block, never part of a verdict, and never hides a deterministic finding.

### L5 — wording, not detection
A model is never needed to detect. Findings are rendered from templates: what changed (symbol, file, session), where it breaks (file:line, diagnostic), which snapshots, and the suggested action (update the caller, or propose a contract revision through the lead). This keeps R08 intact.

## 4. Delivering findings to the agent while it builds

- **Push at the next tool call.** Extend the existing PreToolUse delivery to include finding detail, not only candidate status. Add a **PostToolUse** hook on `Edit`/`Write` (Claude Code supports `additionalContext` there), so an agent hears about a break caused by the file it just wrote before its next action. Keep the 5 s per-session poll limit and the never-block rule (exit 0).
- **Pull on demand.** New MCP tool `conflicts` returning current findings for the caller's session, filtered to those involving it.
- **Codex.** Same hooks, with the known limitation that only standalone clones load them (CC-007). The MCP tool works everywhere.
- **Dashboard.** Room shows open findings per pair with freshness; CR-03's refresh fix is a prerequisite.

Finding record (immutable; superseded, never edited):

```
finding_id, room, epoch, spec_revision
layer: L0 | L1 | L2 | L3 | L4
kind: text_conflict | same_symbol_edit | declared_shape_drift | api_break | combined_type_error | combined_test_failure | interference_risk
sessions: [{session, snapshot_hash}]        # exact inputs; any newer snapshot makes it stale
cause: {session, file, symbol, change}      # what changed
effect: {session, file, line, diagnostic}   # where it breaks
evidence: tool + version + exit + bounded output digest
authority: deterministic | advisory
state: open | stale | resolved | superseded
```

Rules inherited from the product: a finding applies only to its exact snapshot pair; a newer save marks it `stale` and schedules re-analysis; `resolved` requires a fresh run showing the effect gone, never silence; advisory findings are labelled as such.

## 5. Invariants

- R08 (no external inference): L0–L3 and L5 comply. L4 with a local model needs an owner decision on whether local inference counts; L4 with Jev needs an explicit R08 amendment, signed data terms, and the existing Jev go/no-go gates (`engineering-library/08-commercial/JEV-RESEARCH.md`).
- Findings are evidence for agents and humans; they never approve, start, block or change scope by themselves. Blocking stays with declared claims and the approved profile.
- Never write into a participant's checkout, index or branch.
- Source never leaves the private store except to an approved, isolated execution container.

## 6. Delivery plan

| Phase | Scope | Rough effort | Exit test |
|---|---|---|---|
| P0 | L0 pairwise merge-tree + same-symbol map; finding store; detail in PreToolUse; PostToolUse hook; `conflicts` MCP tool | 40–60 h | Two sessions, overlapping edit to one function: both agents receive the finding at their next tool call, p95 ≤ 2 s from save |
| P1 | L1 export delta + reference index over in-progress overlays; L2 combined type-check, A-alone/B-alone subtraction | 60–90 h | A renames an exported function that B calls in its unsaved-to-git overlay: B gets `combined_type_error` with file:line within 5 s p95, and nothing appears when B's own code is broken alone |
| P2 | L3 related tests on combined tree, load shedding, dashboard Room view | 40–60 h | "passes alone, fails together" fixture produces exactly one finding; skipped runs visible |
| P3 | Measure L0–L3 on real sessions; collect labels; decide whether L4 is needed | 16 h + owner decision | Precision/recall of the rule score on the collected labels; go/no-go record |

P0–P2 total roughly 140–210 hours. This is **not** in the 728-hour plan; it needs a change record that names displaced work or uses reserve, per the plan's scope-control rule. Natural dependency: CC-005 (verification wired into the shipped server) and CC-011 (dashboard refresh) first.

## 7. Open decisions

1. Approve the fast lane as a product capability and decide which 52-ticket work it displaces.
2. Default blocking policy: are `text_conflict` and `combined_type_error` warnings or `canStart` blockers for the affected scope?
3. Whether local inference counts under R08; whether a vendor classifier is ever acceptable.
4. Supported languages for v1 (TypeScript only is assumed).
5. Fast-lane resource budget on the shared host (CPU share relative to the approved-profile runner).

Research sources: Crystal (Brun et al., TSE 2013); Palantír; Syde; CloudStudio; Owhadi-Kareshk et al. 2019 (merge-conflict prediction); SafeMerge; Borba et al. ICSE 2024; Mergiraf; TypeScript 7 release benchmarks; Meta predictive test selection; AgenticFlict; STALE; Clash; Jev / TypeSafe AI documentation. Numbers quoted here come from those sources and were not reproduced on this repository.
