# priyanshu durable memory

Status: ANA-01 first milestone plus coordinator correction FIX-01 implemented, pushed and awaiting review. Do not start ANA-02 without a dispatch.

## Ownership
Owns packages/analysis/** and this agent's memory/reports only. Aditya owns shared schemas/root dependencies; Aditya 2 owns runner execution; Priyanshu owns analysis/test cases. No overlapping write ownership.

## Verified source state (2026-09-06)
- Laptop: own Windows machine. Primary clone `cocurrent-live`, assigned worktree `cocurrent-priyanshu` beside it. Do not use another agent's absolute paths.
- baseCommit `c525557a59b91c36652052776110afe033afdf37` = `git rev-parse launch-v0.2.1^{commit}` (matches the published main head at clone time).
- Branch `agent/priyanshu/w0` (continued; never branch per correction). Implementation commits: `9b40d1edcdcab47bed8206ea4a58de62274e9b76` (first milestone), `9542388eae45906a64b15673ec832dfda1c24dd2` (FIX-01 correction). Reports `7060a5f`, checkpoint `fc73672`.
- Toolchain actually present: Node v25.5.0 (runs .ts directly, `node --test`), python3 3.10.11, git. pnpm and tsc are NOT installed; `pnpm typecheck` cannot run until FND-01.

## Verified decisions and facts
- `AnalysisService.classify(candidateInputs, approvedGraph) -> typed findings` is the frozen internal contract (docs/CONTRACTS.md); the implementation keeps that exact signature.
- Findings are emitted as `protocol.schema.json#/$defs/Finding`. That object has no session field, so sessions are named in `summary` only; a contract request for an optional `sessionIds` array is filed in the ANA-01 report.
- Finding identity = `<prefix>.<32 hex of sha256(canonical subject)>`; the approved revision is deliberately NOT part of the key so one risk keeps one identity across recomputations (R17).
- Evidence currency = epoch + approved revision + check-profile digest + exact set of current snapshot manifest hashes. Anything else lands in `ignoredEvidence` and changes nothing.
- An executed-check finding is `resolved` only when a candidate matching the current source passes the same check; otherwise it becomes `historical`, never resolved. A risk finding is recomputed and resolves on absence at an equal or newer revision.
- Pilot path grammar: exact relative POSIX path or trailing `/**` subtree only. Everything else is refused (`UNSAFE_PATH` / `UNSUPPORTED_PATTERN`) rather than guessed.
- Real defect found and fixed while testing: the first path-safety regex never matched a backslash. Keep the explicit character-code scan in `src/paths.ts`.
- FIX-01 P1: shape validation is not result validation. `src/consistency.ts` holds the candidate-status / check-result / exit-code matrix; classify applies it before trusting any outcome. A pass needs exit 0; pre-execution statuses cannot carry completed checks; checking/cancelled/superseded are not results; contradictory records go to `rejectedEvidence` with a blocking coverage finding and verify nothing. An `incomplete` or session-excluding candidate no longer verifies: a subset pass cannot clear a wider failure, and the missing attempt/coverage identity is a contract request, not an assumption.
- FIX-01 P2: `reconcileFindings` applies revision freshness BEFORE same-id replacement and before state transitions. An older observation can neither replace, resolve nor downgrade a newer record. `atRevision` does not order two observations inside one revision; the server must serialise reconciliation until an ordering token is approved. No wall-clock timestamp was invented.
- Currency compares manifest hashes as a multiset in session-ID order (duplicates preserved) and compares the runner image only when the approved digest is supplied; everything unchecked is listed in `AnalysisResult.identityGaps`. Complete identity validation and execution provenance belong upstream.

## Commands and exits actually run (worktree root unless noted)
- `node --test "test/*.test.ts"` in packages/analysis -> 0, 71 pass / 0 fail (47 retained, 24 added, 1 strengthened). Local Node v25.5.0; target runtime Node 24.20.0.
- `python3 scripts/validate_pack.py` -> 0; `python3 scripts/simulate_graph.py` -> 0; `git diff --check` -> 0.
- `.venv-planning/Scripts/python.exe scripts/validate_schemas.py` -> 0 (Windows path; ENGINEERING.md documents the POSIX `bin/python` form).
- `pnpm typecheck` -> not run, pnpm is not installed and FND-01 has not created the workspace.

## Outstanding assumptions and requests
- `packages/analysis/package.json` is provisional and dependency-free; FND-01 owns workspace wiring, package name and script names.
- Full-ticket gates still open: TypeScript compiler analysis, trusted-harness tampering cases (RUN-02), integrated runner/server evidence (G11/G12/G14/G18), Ajv-based wire validation.

## Source transport
Push of this agent's own branch is authorized after every iteration and was performed again for FIX-01: `git push -u origin HEAD:refs/heads/agent/priyanshu/w0`, remote `https://github.com/Rohilalala/cocurrent-live.git`, remote SHA verified equal to local HEAD each time (iteration 1: `7060a5f`/`fc73672`). `refs/heads/main` was untouched at `c525557a59b91c36652052776110afe033afdf37`. The Git bundle `cocurrent-priyanshu-ANA-01.bundle` beside the clones remains a valid offline copy. Push only this branch; never main, never force, never a merge of another agent's branch.

## Next action
Wait for coordinator review of `coordination/reports/priyanshu/ANA-01-2.md`. On resume, verify branch/HEAD/status against this file before editing.
