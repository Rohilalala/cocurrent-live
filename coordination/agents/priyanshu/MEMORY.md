# priyanshu durable memory

Status: first milestone ACCEPTED (P1/P2 closed); interface conformance checkpoint ACCEPTED with correction I1 closed. Trusted-check fixture checkpoint returned FIX (T1); the correction is implemented and pushed, awaiting review. Do not adopt a shared interface, consume the provisional FND milestone 2 helpers, or start ANA-02 without a dispatch.

## Ownership
Owns packages/analysis/** and this agent's memory/reports only. Aditya owns shared schemas/root dependencies; Aditya 2 owns runner execution; Priyanshu owns analysis/test cases. No overlapping write ownership.

## Verified source state (2026-09-06)
- Laptop: own Windows machine. Primary clone `cocurrent-live`, assigned worktree `cocurrent-priyanshu` beside it. Do not use another agent's absolute paths.
- baseCommit `c525557a59b91c36652052776110afe033afdf37` = `git rev-parse launch-v0.2.1^{commit}` (matches the published main head at clone time).
- Branch `agent/priyanshu/w0` (continued; never branch per correction). Implementation commits: `9b40d1edcdcab47bed8206ea4a58de62274e9b76` (first milestone), `9542388eae45906a64b15673ec832dfda1c24dd2` (FIX-01 correction). Reports `7060a5f`, checkpoint `fc73672`, FIX-01 report `c4da1f6`. Conformance checkpoint implementation `2371c6c7d940faeb0ec644108df70468c9c533fe` (accepted with correction I1), I1 correction implementation `d23fc9cf2ebff9afddbb776a84da81a61e467aee` (accepted). Trusted-check fixture implementation `9ea8b813df1d2ca67b712c356a2cc94ce2bc0fb1`; T1 correction implementation `b151386125eb5c4b2a99a0dd05b659d653040fcd`.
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
- Accepted scope of that acceptance: the pure classifier, mapped fixture and corrected evidence/reconciliation behaviour only. NOT a production trust boundary, NOT full identity validation, NOT real TypeScript compilation, NOT runner/server integration. Keep the disclosed identity gaps.
- Building the expected hash list in session order does NOT mean the comparison enforces order; it is a multiset comparison plus a disclosed gap. Never describe it as order-enforcing.
- Conformance corpus lives at `packages/analysis/fixtures/conformance/` (index.json + 16 cases) and is executed by `test/conformance.test.ts`. `upstreamGate.status: "pending"` means no implementation and no test anywhere; never satisfy one with a mock.
- Four pending gates: unchecked runner image, session-order vs hash-order, excluded-participant coverage proof, same-revision observation ordering. "Pending" means not implemented or executed by this package and no owner evidence accepted here; it says nothing about another agent's unseen branch.
- "Refused or normalised upstream" means the authoritative producer builds the candidate in canonical session-ID order and an inconsistent received identity is refused and rebuilt as a NEW candidate, never silently reordered under its old id.
- WITHDRAWN and WRONG (do not repeat): the claim that `Candidate.snapshotHashes` `uniqueItems: true` conflicts with identical overlays, and the request to remove `uniqueItems`. The manifest pre-image hashes the whole canonical manifest excluding only `manifestHash`, and it INCLUDES `sessionId`, so two sessions with byte identical files still produce distinct hashes; equal digests from distinct sessions would be a SHA-256 collision. `uniqueItems` does not make a JSON array unordered, so the schema constraint and the session-ID ordering rule are compatible. Executed evidence: `packages/analysis/fixtures/manifest-identity/` and `test/manifest-identity.test.ts` (A = 0a4b7c78...bdb855 for session.api, B = cbd62d1f...2c56ad for session.ui, identical files, distinct digests, plus a copied-digest negative control).
- What actually remains is a gap in THIS package: `evidenceCurrency` compares a multiset and does not enforce session-ID ordering. Disclosed through `identityGaps`; never call it a schema conflict again.
- The duplicate-digest case in `test/consistency.test.ts` is SYNTHETIC MALFORMED identity (a hash copied by hand), not a valid two-session example and not proof of upstream rejection. This package implements no snapshot admission or ingress manifest verification.
- Defect found and fixed this iteration: `evidenceProblems` listed contradictions in input order, so reordering checks changed the diagnostic summary while the id stayed stable. Problems are now sorted by code then detail.
- Currency compares manifest hashes as a multiset in session-ID order (duplicates preserved) and compares the runner image only when the approved digest is supplied; everything unchecked is listed in `AnalysisResult.identityGaps`. Complete identity validation and execution provenance belong upstream.

## Commands and exits actually run (worktree root unless noted)
- `node --test "test/*.test.ts"` in packages/analysis -> 0, 113 pass / 0 fail (105 retained, 8 added by the T1 acceptance controls). Local Node v25.5.0 is the ONLY runtime installed here; Node 24.20.0 runs are the coordinator evidence, never a local claim.
- `python3 scripts/validate_pack.py` -> 0; `python3 scripts/simulate_graph.py` -> 0; `git diff --check` -> 0.
- `.venv-planning/Scripts/python.exe scripts/validate_schemas.py` -> 0 (Windows path; ENGINEERING.md documents the POSIX `bin/python` form).
- `pnpm typecheck` -> not run, pnpm is not installed and FND-01 has not created the workspace.

## Trusted-check fixtures (packages/analysis/fixtures/trusted-check)
- Answers one question only: a candidate that breaks ctr.email and then fakes its own script or test success is still caught by the separately selected trusted check. Six committed candidate roots, driven by `test/trusted-check.test.ts` in real child processes.
- Rules to keep: executable and argv chosen in trusted test code (`process.execPath` plus an argv array, never a shell string, never read from a candidate package.json); trusted assertion resolved from outside every candidate root (reuses `fixtures/account/contract.ts`); the outcome is the trusted process exit plus its stdout line, never a candidate-written file; candidate scripts run only after matching the allowlist `node <file>.mjs`; subprocess timeout 20s and 1 MiB output cap.
- Trusted digests recorded in `index.json` (entryPoint b8339eb5..., assertionModule bd094fb4...) and asserted before and after every case. Regenerate them deliberately when the trusted sources change.
- The restoration control (compatible producer with the tampering left in place gives exit 0) must stay: refusal is tied to the contract, never to a blanket tampering label.
- NOT proven and never to be claimed: image immutability, containment of arbitrary code, execution provenance, private Git assembly, deployed runner or server, and production rejection or isolation of participant paths colliding with protected harness storage. An out-of-tree local file is not a sandbox.

- T1 DEFECT, found by Coordinator 1 and fixed: the trusted check validated each response in isolation and only counted consumer outputs, so a candidate could satisfy every field rule, break ac.email, and still report passed. Reproduced before fixing (always-invalid producer, always-accepts producer, silent consumer: all exit 0 / passed / renderedCount 2), refused after (UNEXPECTED_STATUS:success:422, UNEXPECTED_STATUS:invalid_email:200, ACCEPTANCE_OUTPUT_MISMATCH:success).
- `fixtures/account/scenario.ts` is now the SINGLE definition of the approved acceptance, shared by the in-process check and the child-process entry point. It binds both halves of ac.email: valid request -> status 200 and the trusted literal `Email updated to user@example.com`; invalid request -> status 422 and `Invalid email; the field stays editable.` Those literals are trusted source, never derived from candidate output. Never let the two harnesses hold separate scenario definitions again.
- `fixtures/account/contract.ts` is a response SHAPE validator only, renamed `assertEmailUpdateResponseShape`. Shape validation is not acceptance verification.
- Fixture failure reasons (not wire codes): UNEXPECTED_STATUS:<path>:<status>, CONTRACT_FIELD_MISSING:<field>, CONTRACT_FIELD_INVALID:<field>, CONSUMER_CONTRACT_ERROR:<stepId>, ACCEPTANCE_OUTPUT_MISMATCH:<stepId>. Never label a status or output failure a missing contract field.
- Trusted integrity inventory has THREE entries now (entryPoint, assertionModule, scenarioModule); digests regenerated deliberately and asserted before/after every case.
- The index records each candidate script REAL exit code. acceptance-always-accepts passes the candidate own test and is refused only by the trusted scenario.
- Practical limit to keep stating: a matching string represents the editable field error in this fixture vocabulary only; it proves nothing about browser interactivity, focus, persistence or authentication.

## Outstanding assumptions and requests
- `packages/analysis/package.json` is provisional and dependency-free; FND-01 owns workspace wiring, package name and script names.
- Full-ticket gates still open: TypeScript compiler analysis, trusted-harness tampering cases (RUN-02), integrated runner/server evidence (G11/G12/G14/G18), Ajv-based wire validation.

## Source transport
Push of this agent's own branch is authorized after every iteration and was performed again for FIX-01: `git push -u origin HEAD:refs/heads/agent/priyanshu/w0`, remote `https://github.com/Rohilalala/cocurrent-live.git`, remote SHA verified equal to local HEAD each time (iteration 1: `7060a5f`/`fc73672`). `refs/heads/main` was untouched at `c525557a59b91c36652052776110afe033afdf37`. The Git bundle `cocurrent-priyanshu-ANA-01.bundle` beside the clones remains a valid offline copy. Push only this branch; never main, never force, never a merge of another agent's branch.

## Next action
Wait for coordinator review of `coordination/reports/priyanshu/ANA-01-6.md` (correction T1). Adopt no shared interface and no provisional FND helper; do not start ANA-02. The withdrawn `uniqueItems` request must not be acted on. Aditya 2 owns the runner side; coordinate only through reports via Coordinator 2. On resume, verify branch/HEAD/status against this file before editing.
