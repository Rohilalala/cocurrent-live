# MCP collaboration: acceptance scenarios

Companion to [PLAN.md](PLAN.md). Every scenario states its inputs, the observations that must hold, the evidence to record in [STATE.md](STATE.md), and when it is `NOT_RUN`. A scenario passes only with recorded evidence against an exact source SHA. Unit tests with fakes may support a scenario but never satisfy it.

Status: every scenario is NOT_RUN unless STATE.md records evidence for it. **Passing: A17, A18, A61 (at `38cd22d`), the module-level halves of A16 (with the cross-room correction) and A20, the M2 domain half of A02 at `6fc0e0e`, corrected at `f9c89f8`, and the M3 fixture-mechanism evidence for A03-A06, A08, A14, A15, part of A07 at `f1bc7f6`, with A16 at operation level (every case, including expiry and the bypass backstop), A57's concurrent schedule and the labelled join replay at `e297e0a`/`8ea0930`, and the M4 real-process evidence (two companion processes, real routes, the real Docker runner, status through the built bridge) for A09-A13, A19, A56 ((a), (d) and the companion-returns transition), A60, A07's presence and A20's companion half at `c9ab59b`, with the stale-context correction (a stale effective intent is neither admitted nor selected after a spec advance, and re-resolution restores it) at `e87437c`/`f24cd1b`, and the M5 real-process mechanism evidence (built hook binaries with documented Claude and Codex payloads, gated delivery children, a real companion and the built bridge against a real server and disposable PostgreSQL) for A21-A26, A28 (three of its four facts), A49-A52, A58, A59, A62 and D4 at `317f1b6`, with A27 carried by M4's A56 scenario, and the M5 corrections' A63 and A64 (each red against the `7614c53` store) at `002de40`/`4477e9f`/`dce4ddc`, and the M6 operation and process evidence (real authenticated routes, the built bridge and hooks) for A20, A29-A31, all four A28 facts and the real-message parts of A25/A51/A52 at `f2fb0f0`-`65a4577`** (see STATE.md "M3", "M3 corrections", "M4", "M4 correction", "M5", "M5 corrections" and "M6"). A01, A02's surface rows, A03's production join policy (HD-B), A56 (b) through a real `pause` operation (M7), A32 (depends on M7's pause and resume), and every native-client and human-surface part stay NOT_RUN. R1 (architecture review) changed A01, A02, A08, A21-A23, A27, A28, A33, A36, A39 and added A49-A57. R2 (second review) changed A39, A49, A55, A56 and added A58-A62. The M5 independent review (`12-M5-INDEPENDENT-REVIEW.md`, at `7614c53`) added A63 and A64; they pass since the M5 corrections. The M6 review and audit (`14-M6-INDEPENDENT-REVIEW.md`, `15-M6-AUDIT-RECONCILIATION.md`, at `1d53db8`) added A65-A69, which pass since the M6 corrections; M6 awaits re-review.

## Shared setup

- **Toolchain:** Node 24.20.0, pnpm 10.11.0, worktree-private `node_modules`, the bundled Git named in STATE.md while Apple Git is blocked.
- **Database:** a disposable PostgreSQL 17.6 owned by this worktree (`docker compose -p cc-mcp-collab`, loopback port 55443) that no other suite has touched.
- **Server:** the pilot listener with collaboration enabled on loopback port 14330; runner configuration from `COCURRENT_COLLAB_RUNNER_CONFIG`.
- **People:** one Product Admin; the project's **designated lead** `L`; a PM `M` who is not the lead; members `P1` (task role `backend`) and `P2` (`frontend`), each with a distinct device paired from a distinct worktree; optional `P3` (`frontend`) for privacy, race and handoff cases. Each member approves their own pairing (project memory: one browser approving every pairing silently collapses the members into one account).
- **CC-012:** a project's check is approved and a room is pinned through the product (`test/company-checks.integration.ts`, `test/pilot-serve-verification.e2e.ts`); the fixtures below that pin rooms by SQL remain for suites about other things.
- **Fixtures for open decisions:** until HD-A/HD-B/HD-D are decided, the designated lead row and rooms are inserted by a labelled test fixture. Any scenario marked "real human act" stays NOT_RUN until the decision exists; a fixture never satisfies that part.
- **Source fixture:** a baseline repository built from the account fixture (`packages/analysis/fixtures/account/` contract, consumer, both producers, check) and the approved graph/profile shapes in `demo/graph.json` and `demo/check-profile.json`; the trusted acceptance harness from `packages/analysis/fixtures/trusted-check/`. Linked worktrees of that baseline, one per participant. Nothing from a real customer.
- **Process harness (M0):** real Node processes running the built hook and bridge entries, paused at named file gates (`lease acquired`, `state written before stdout`, `stdout written before COMMIT`, `after COMMIT before report`), plus `SIGSTOP`/`SIGCONT`/`SIGKILL`. Ordering scenarios also run a **mutation control**: a deliberately broken variant that must fail the same schedule.
- **Docker:** daemon running with the approved runner image available locally (no network pulls during checks).
- **Nonces:** every native scenario uses a fresh random nonce so no earlier run can satisfy it.

Evidence records never include credentials, pairing codes, poll secrets, prompt text, transcripts or file bodies beyond the synthetic fixture.

---

## First vertical slice (M1-M4)

### A01 — The designated lead configures a room
- **Inputs:** `P1` submits the account graph with `spec.propose`; `L` approves it at the reviewed digest and expected revision; `L` approves the check profile; a room `R` is created pinning the baseline commit, spec revision 1 and the profile.
- **Expected:** spec revision 1 exists with the approved `graphHash` and `approved_by_user = L`; the profile digest recomputes from stored content; `R` pins epoch, baseline, spec revision 1 and the profile; events `spec.approved`, `room.configured` exist in `R`'s log.
- **Evidence:** SQL rows (ids, digests, revisions, approving user, approval surface), event page, request/response status codes.
- **NOT_RUN when:** the real human act: HD-A (lead appointment), HD-D (approval surface) or HD-B (room creation) undecided. The domain half (fixture lead, fixture room) runs in M2/M4. Also NOT_RUN if the baseline commit is absent from the operator baseline repository.
- **M2 (`6fc0e0e`):** revision 1 with the approved `graphHash` and `approved_by_user`, and the profile digest recomputed from stored content, are exercised with a fixture lead. The room pin (epoch, baseline, profile) and `room.configured` are not built (HD-B), so A01 stays NOT_RUN. **M4 (`81cc4bd`):** the pin's storage and validation exist: a room may pin only an APPROVED profile of its own project, the pins are set once, and the operator runner must hash to the pinned profile and hold the baseline commit, or the attempt is `setup_required`. The pin itself is still written by a labelled fixture, no `room.configured` event exists, and A01 stays NOT_RUN.

### A02 — Approval cannot come from anyone but the designated lead
- **Inputs:** the approval with (a) a device credential; (b) `approved: true` injected into `spec.propose`/`define` bodies; (c) a stale expected revision; (d) PM `M` who is not the lead; (e) the Product Admin who is not the lead; (f) a mismatched proposal digest.
- **Expected:** (a) refused as not a human surface (`UNAUTHENTICATED` on a browser surface, or the HD-D equivalent); (b) `INVALID_INPUT` unknown property; (c) `REVISION_CONFLICT`; (d) and (e) `FORBIDDEN`; (f) `REVISION_CONFLICT`/digest mismatch. No revision advance in any case; `tools/list` of the bridge contains no approve tool.
- **Evidence:** error codes; revision unchanged in SQL; `tools/list` output.
- **NOT_RUN when:** surface-specific rows before HD-D; the domain checks (c)-(f) run in M2 against the approval transaction.
- **M2 domain half (`6fc0e0e`, fixture lead):** (c) `REVISION_CONFLICT`, (d) and (e) `FORBIDDEN`, (f) `DIGEST_MISMATCH`, each with no revision written; (a) a device principal is refused `FORBIDDEN` by the transaction itself; (b) `approved`/`role`/`leadUserId` in approval or proposal input are `INVALID_INPUT`. **M3 (real stdio, `f1bc7f6`):** `tools/list` has no approval tool, and `approved: true` injected into a define through the bridge is `INVALID_INPUT`. Still NOT_RUN: (a)'s human-surface status code (HD-D) and (b) through `spec.propose`, which the M3 route does not expose.

### A03 — P1 joins over real stdio MCP; reconnect keeps identity
- **Inputs:** spawn the built bridge; `initialize`, `tools/list`, `cocurrent_project_join {projectId: R}`; kill the bridge; respawn; join again; start a second native session in the same worktree.
- **Expected:** one `collab_participants` row for `P1`'s device; identical `Binding.sessionId` both times; the second join is a replay or a no-op, never a second participant; stdout of the bridge contains only JSON-RPC frames.
- **Evidence:** JSON-RPC frames (no model involved), participant rows before/after, stdout purity assertion.
- **NOT_RUN when:** no room (fixture acceptable for the mechanism; the production join policy waits on HD-B).

### A04 — P2 joins; one writer per device
- **Inputs:** `P2` joins `R`; `P1`'s device attempts to join a second room `R2`.
- **Expected:** two participants in `R`; `P1`'s second join answers `CONFLICT` naming `R`; no row in `R2`.
- **Evidence:** operation results; participant rows.
- **NOT_RUN when:** A03 not run.

### A05 — Both receive approved context, domains kept separate
- **Inputs:** `context` for `P1` and `P2` before any edit.
- **Expected:** each bundle carries `specRevision = 1`, its own mandatory ids and acceptance mappings for its task, a `bundleHash`, and a delivery vector; the pilot knowledge section carries its own `contextRevision`; no field reports one revision as another; `P1` and `P2` hashes differ.
- **Evidence:** bundle fields and hashes; the two hashes asserted different.
- **NOT_RUN when:** A03-A04 not run.

### A06 — Non-overlapping declarations start
- **Inputs:** `P1` `define`: task api, exclusive paths `src/producer/**`, `contractIds: [ctr.account]`; `P2` `define`: task ui, exclusive `src/consumer/**`, `consumesContractIds: [ctr.account]`.
- **Expected:** both `requestOutcome: admitted`, `canStart: true`, a `leaseId`; `P2` receives a `contract_dependency` warning naming `P1`'s claim; events `claim.granted` ×2.
- **Evidence:** results, claim rows, `collab_intent_requests` rows, event page.
- **NOT_RUN when:** A05 not run.

### A07 — Each sees the other's ownership and presence
- **Inputs:** `status` from each participant after A06; both companions heartbeating.
- **Expected:** both participants listed with task, effective claims, effective intent revision, `companion: observed`, native activity recency labelled as observed events only.
- **Evidence:** status payloads.
- **NOT_RUN when:** A06 not run.
- **M4 (`c9ab59b`, real companions):** status through the bridge shows both participants with effective claims, intent revision 1 and `companion.presence: observed` from server-received heartbeats; the labels say a heartbeat is not proof an agent runs. Native activity recency is unchanged (not re-run here).

### A08 — A rejected expansion leaves effective ownership untouched
- **Inputs:** after A06, `P2` `change` requesting `src/consumer/**` plus `src/producer/**` (exclusive), `expectedIntentRevision = 1`.
- **Expected:** `requestOutcome: rejected`, `canStart: false`, `SCOPE_CONFLICT` naming `P1`'s claim; response `intentRevision = 1` and `leaseId` unchanged; `effective.scope` still `src/consumer/**` with `effective.canStart: true`; `P2`'s claim rows byte-for-byte unchanged (same ids, revisions, state `live`); no new claim row; a `collab_intent_requests` row with `outcome = rejected` shown in `status` as "requested, not owned"; `P1` sees `claim.contested`; a retry with the same `expectedIntentRevision = 1` after narrowing is admitted.
- **Evidence:** result, claim rows before/after (compared), request rows, `P1`'s event page, the admitted retry.
- **NOT_RUN when:** A06 not run.

### A09 — Companions capture and upload saved source without touching the worktree
- **Inputs:** start one companion process per worktree; `P1` saves producer changes (including a committed and an uncommitted change and a deletion); `P2` saves consumer changes.
- **Expected:** full overlays relative to the baseline admitted for both participants; blobs verified by digest; the server never opens a participant path; each worktree's `HEAD`, worktree-private index bytes and file contents are identical before and after.
- **Evidence:** snapshot rows (session, sequence, manifestHash), blob digests, preservation comparison output (`apps/companion/proof/lib/preserve.mjs` shape), server file-access check.
- **NOT_RUN when:** Chokidar not installed in the worktree.
- **M4 (`c9ab59b`):** passes with two real companion processes. Overlay = a committed change, an uncommitted file and a deletion, relative to the pinned baseline; `.env.local` never uploaded; server blob store only; HEAD, refs, index digest and files identical before and after (`observeParticipantState`).

### A10 — Genuine combined verification through MCP
- **Inputs:** after A09, `status` from either participant.
- **Expected:** a candidate whose selection record lists expected = included = {P1, P2}, excluded = ∅; identity covers both latest snapshots in participant-id order, spec revision 1, the approved profile digest and image identity; actual check rows with actual exit codes; authoritative coverage and uncovered criteria listed; produced by the real runner in a container.
- **Evidence:** status payload; `attempts`, `runner_jobs`, `attempt_results`, `collab_candidate_selections` rows; runner container id and exit; the candidate digest recomputed from the stored job.
- **NOT_RUN when:** Docker daemon unavailable or runner image absent.
- **M4 (`c9ab59b`):** passes. Selection required = included = both, excluded ∅; identity binds both latest snapshots, spec 1, profile `b46b196a…` and image `sha256:e9b5516b…`; the stored job recomputes to the candidate digest; the real runner ran it in a container.
- **M4 correction (`e87437c`, `f24cd1b`):** after a real approval of spec 2, a participant whose effective intent is still resolved against spec 1 is not admitted (`STALE_CONTEXT` / `STALE_SPEC_REVISION`) and not selected (`stale_context`, including a legacy row), so no current `complete_passed` or finish exists for that state; `context` + `change` against spec 2 restores it (new snapshots, exit 0, finish succeeds).

### A11 — Failing contract
- **Inputs:** `P1`'s producer is `producer-missing-email`; `P2`'s consumer requires email.
- **Expected:** candidate `failed`, room verdict `complete_failed`; a finding naming the contract, the failing check, the candidate and both participant sequences; no statement that a requirement is violated beyond the mapped check.
- **Evidence:** status payload, finding row, runner log excerpt (bounded).
- **NOT_RUN when:** A10 not run.
- **M4 (`c9ab59b`):** passes. Exit 1, `CONTRACT_FIELD_MISSING:email`, `complete_failed`, the failure recorded against the exact candidate.

### A12 — Fixed contract clears only through a newer complete candidate
- **Inputs:** `P1` saves `producer-compatible`.
- **Expected:** a new complete candidate `passed`; the A11 failure cleared by the shared clearance matcher with the newer attempt ordinal; the A11 candidate shown as historical.
- **Evidence:** both attempts with ordinals, clearance record, status before/after.
- **NOT_RUN when:** A11 not run.
- **M4 (`c9ab59b`):** passes. The newer complete candidate passes (exit 0); the shared matcher clears the earlier failure with the newer ordinal; the old attempt is `historical`.

### A13 — Edit during verification leaves the old result historical
- **Inputs:** while candidate N is executing, `P2` saves a consumer change, twice.
- **Expected:** both snapshots admitted; N runs to its end and is stored, about earlier work, never returned as current; no attempt is allocated while N runs; candidate N+1 takes the newest save and runs next; at no point does `status` show N's verdict as current; `status` names the last finished check as `earlier`.
- **Evidence:** status samples during the run (server timestamps), attempt rows, the result event.
- **NOT_RUN when:** A10 not run.
- **2026-12-27 (changed rule: a newer save no longer cancels):** `fair-checks.integration.ts` with a stand-in runner; `collab-m4.e2e.ts` A13 passes with Docker and asserts no `superseded` event; A11 may now also list the failure of a check that began before the second save (it runs to its end).
- **M4 (`c9ab59b`):** passes. A finished-but-held result was superseded by a save, stored as `passed` yet `historical`; bridge samples never showed it as current green; a mutation that ignores the selection digest fails this test.

---

## Correctness under concurrency and replay (M1, M3, M4; A20 closes in M6 because it needs messages)

### A13a — Turns and finishing while teammates save
- **Inputs:** several sessions saving every few seconds with a check that takes longer; many rooms of one company and one of another.
- **Expected:** results keep arriving; after the last save the room's verdict is there within about twice a check's time; the other company's room waits for at most the running check and then its own; a session whose newest work the last finished check holds finishes while others keep saving; a session with newer, blocked, absent or re-declared work, or after a new approved revision or a hand-off of its scope, is refused; the room passes only when everybody's newest work passes together with the finished work.
- **2026-12-27:** `fair-checks.integration.ts` (stand-in runner).

---

### A14 — Concurrent incompatible declarations
- **Inputs:** `P1` and `P3` (distinct devices, same room) declare `User#id` as `string` and `number`; the first transaction is held open after inserting its claims.
- **Expected:** the second request is observed waiting on the room lock (`pg_locks` / `pg_stat_activity`), not on a harness barrier; after the first commits, the second returns `requestOutcome: rejected`, `INCOMPATIBLE_INTERFACE`, with no effective change. The same pair in two different rooms are both admitted.
- **Evidence:** lock-wait query output, both results, claim rows.
- **NOT_RUN when:** no disposable PostgreSQL.

### A15 — Replay after an intervening update
- **Inputs:** request A creates effective revision 1; request B updates to revision 2; exact retry of A.
- **Expected:** A's stored response returned with `replayed: true` and `current.intentRevision = 2`; the database still holds B's summary and scope; no revision 3.
- **Evidence:** three responses, intent and request rows.
- **NOT_RUN when:** no disposable PostgreSQL.

### A16 — Changed-body reuse, concurrent duplicates and cross-room reuse
- **Inputs:** A's request id with a different body; six concurrent identical requests with one new id; the same key used concurrently from two rooms (same body, then different body) while the first transaction is held inside its mutation; the same around an expired entry; a mutation that fails; a key committed by a writer that bypasses the ledger.
- **Expected:** `REQUEST_ID_REUSED` with nothing written; exactly one mutation and five replays of it; across rooms the second transaction is observed **waiting in the database** (`pg_stat_activity` lock wait) until the first commits, is then refused with `REQUEST_ID_REUSED` before its mutation runs, and commits nothing; exactly one new mutation after expiry; a failed mutation leaves no ledger entry and the key reusable; the bypass trips the unique backstop as `REQUEST_ID_REUSED` with the mutation rolled back; no raw database error reaches the caller in any case.
- **Evidence:** module level (M1): `apps/server/test/collab-primitives.integration.ts` "request ledger" tests against the disposable database, the unsafe-baseline run and the mutation runs recorded in STATE.md. Operation level (M3): the same through `/pilot/v1/operations/:op`.
- **NOT_RUN when:** no disposable PostgreSQL.

### A17 — Context read is one consistency point
- **Inputs:** a context read during which a note is published between two of its statements (forced deterministically: the pool is wrapped so the first `SELECT context_revision` of the read runs the publish to completion before the read continues).
- **Expected:** the receipt's revision covers the late note exactly when the note is in the content; no response mixes revisions. Mutation control: the same read at `READ COMMITTED` fails.
- **Evidence:** `apps/server/test/pilot-context-order.integration.ts` ("D1: …") against the disposable database; the recorded mutation run.
- **NOT_RUN when:** no disposable PostgreSQL.

### A18 — Late `context.prepared` cannot regress prepared state
- **Inputs:** (a) deliveries H1 then, after a publish, H2; report H2, then H1 late. (b) a role change at an unchanged `contextRevision` (H_backend then H_frontend); report H_frontend, then H_backend late. (c) the role flips back, re-issuing the identical H_backend as the newest delivery; report it, then H_frontend late.
- **Expected:** the stored prepared hash is H2 in (a), H_frontend in (b), and the re-issued H_backend in (c) — ordered by the issued delivery's `(member_generation, context_revision)`, never by arrival; a re-issue raises the stored generation of the existing delivery row. Mutation control: an always-apply predicate fails (a) and (b)/(c). The `(gen, V, fence)` extension is proven later by A21/A58 (M5).
- **Evidence:** `apps/server/test/pilot-context-order.integration.ts` ("D2: …") against the disposable database; the recorded mutation run.
- **NOT_RUN when:** no disposable PostgreSQL.

### A19 — Snapshot admission sequencing
- **Inputs:** exact retry of sequence N; N then N+2; a lower unseen sequence; same sequence with a different manifest; companion killed after server acceptance and before local acknowledgement, then restarted.
- **Expected:** prior outcome with no second event; accepted; stale refusal; conflict; restart recovers the persisted reservation and does not reuse a number for different content.
- **Evidence:** responses, snapshot rows, event counts, `transport.sqlite` rows before/after the kill.
- **NOT_RUN when:** no disposable PostgreSQL.
- **M4 (`c9ab59b`):** passes at the route (retry, conflict, gap, stale) and with a real process: a companion killed after the server committed (answer lost by a relay) resends from `transport.sqlite` and gets `replayed: true`, no second event, no reused number.

### A20 — Events: order, audience, replay, resync
- **Inputs:** six concurrent writers in one room; a direct message to `P2`; `P1`'s companion pages from cursor 0; retention forced below `P1`'s cursor.
- **Expected:** gap-free increasing sequence; `P1` never receives the direct message's event; replay from any cursor returns exactly the later events; below-retention cursor yields `resetRequired: true`, after which `status` restores state and paging resumes from the returned cursor.
- **Evidence:** event pages per reader, sequence assertions.
- **NOT_RUN when:** no disposable PostgreSQL.

### A56 — A passing candidate that excludes a required contribution is room-incomplete
- **Inputs:** `P1` and `P2` active with admitted intents and snapshots. Stop `P2`'s companion for 100 s (heartbeat expires; `P2` has not paused, finished or left). `P1` saves a change that passes every approved check in isolation. Variants: (b) `P2` pauses instead; (c) `P2` finishes with a current complete candidate first, then its companion stops; (d) a prior persisted failure exists when the partial candidate passes.
- **Expected:** `P2`'s contribution stays required throughout. (a)/(b): the selection record shows required = {P1, P2}, included = {P1}, excluded = {P2: companion_absent | paused}; the runner's check rows show exit 0; the candidate is coverage-limited (`covered = []`, passes reported as `observedPassedAcceptanceIds`); room verdict `incomplete`; `finish` for `P1` refused with `INCOMPLETE`. (c): `P2`'s retained final snapshot is included regardless of presence (`included = {P1 latest, P2 final}`); a candidate **without** it would be `incomplete`, and a `P1`-only candidate is never reported complete. (d): the prior failure is **not** cleared.
- **Evidence:** selection rows, status payloads, check rows, clearance decision, presence timestamps.
- **NOT_RUN when:** Docker unavailable.
- **M4 (`c9ab59b`):** (a) and (d) pass with a real 90 s absence: included = {P1}, excluded = {P2 companion_absent}, exit 0, coverage-limited, `incomplete`, the prior failure not cleared, `finish` refused `INCOMPLETE`; when the companion returns a complete candidate clears it. (b) through a real `pause` is NOT_RUN (M7; the `paused` exclusion is proven with fixture state); (c) is covered by A60.
- **M7 (`ccc592b`), variant (b):** passes through a real `cocurrent_pause` (`collab-m7.e2e.ts`, Docker): after a persisted failure the consumer pauses (its exclusive claim released); the producer's passing change gives required = {P1, P2}, included = {P1}, excluded = {P2: paused}, exit 0, coverage-limited (`covered = []`, `observedPassedAcceptanceIds = [ac.email]`), `incomplete`, the prior failure not cleared, and `finish` refused `INCOMPLETE`. `cocurrent_resume` re-admits, and only the next complete candidate clears the failure. Mutation M4 (paused and left contributions dropped from the required set) fails it on the required set.

### A60 — A finished participant's completed producer changes stay in assembly
- **Inputs:** baseline has the account contract without `email`. `P2` (producer) adds `email` to the producer and contract implementation, its companion uploads, a complete candidate passes, and `P2` finishes; then `P2`'s companion is stopped and its worktree is left untouched. `P1` (consumer) then changes the consumer to read `email` and saves. Mutation control: selection that drops retained (finished) contributions.
- **Expected:** the next candidate includes `P1`'s latest snapshot and `P2`'s retained final snapshot; the consumer check passes because `P2`'s producer change is present; room verdict `complete_passed`; a snapshot submitted from `P2`'s device after finishing is refused `PARTICIPANT_FINISHED`. Mutation control — the candidate assembles without `P2`'s change, the consumer check fails, and the test fails, proving the dependency is real.
- **Evidence:** contribution row (`final_sequence`, `final_manifest_hash`), selection rows, check rows with exit codes, the refused post-finish snapshot, the failing mutation run.
- **NOT_RUN when:** Docker unavailable.
- **M4 (`c9ab59b`):** passes. The finished producer's retained snapshot is assembled with the consumer's later save (`retained: true`, exit 0, `complete_passed`); post-finish uploads are refused `PARTICIPANT_FINISHED`; the mutation that drops retained contributions makes the consumer check fail (exit 1).

### A57 — A rejected change is atomic, replayable and distinct from ownership
- **Inputs:** `P2` owns `src/consumer/**`; `P2` sends one `change` that drops `src/consumer/**` and adds `src/producer/**` (owned by `P1`); then retries the identical request id; then `P3` concurrently requests `src/consumer/**`.
- **Expected:** the change is rejected whole: `src/consumer/**` is **not** released and `P3`'s concurrent request is rejected against `P2`'s still-live claim; the retry returns the stored rejection with `replayed: true` and the current effective state; no event claims a release; `status` shows `P2`'s effective scope and, separately, the rejected request.
- **Evidence:** claim rows before/after, ledger and request rows, `P3`'s result, event page.
- **NOT_RUN when:** no disposable PostgreSQL.

### A61 — Event pages never skip an event (M1, module level)
- **Inputs:** one room; readers `P1` and `P2`; events with audiences `all`, `[P1]`, `[P2]` interleaved. (a) 57 events visible to `P1` among 90, paged with limit 20; (b) a page that fills while later events are invisible to its reader; (c) six concurrent writers appending while each reader pages until `hasMore` is false; (d) two independent consumers starting at different cursors; (e) a cursor below the retained floor. Mutation control: a page function that advances `nextCursor` to the head when a page fills.
- **Expected:** (a) three pages (20, 20, 17); the union equals exactly the visible events, in increasing order, without duplicates. (b) `nextCursor` equals the last returned sequence, `hasMore` is true, and the next page returns the following visible events. (c) after the writers finish, each reader's union equals exactly its visible events; sequences are gap-free 1..N in commit order. (d) each consumer receives exactly the events after its own cursor. (e) `resetRequired: true` with no items. Mutation control — (a) or (b) loses events and the test fails.
- **Evidence:** test output from the committed module test against the disposable database, and the recorded mutation run.
- **NOT_RUN when:** no disposable PostgreSQL.

---

## Serialized per-session delivery and live updates (M5)

### A21 — An older writer can never emit after a newer one
- **Inputs:** stored session vector V2. Worker A fetches V3 and pauses at gate "state written, before stdout" (inside the output lease). A publish moves the server to V4; worker B fetches V4 and requests the lease. Release A, then let B proceed. Second schedule: A pauses at "after COMMIT, before report" while B runs to completion, then A resumes and reports. Mutation control: the same first schedule against a variant that commits state **before** writing stdout.
- **Expected:** schedule 1 — B is observed blocked on the lease while A is paused; the stdout sequence is A:V3 (fence 3) then B:V4 (fence 4); final stored V4. Schedule 2 — B emits V4 while A is paused; A writes nothing further to stdout; A's late `context.prepared` (V3, fence 3) is ignored by the server. Mutation control — produces V4 then V3 on stdout, and the test fails, proving it can see the defect.
- **Evidence:** per-process stdout captures with fences, lock-wait observation, SQLite rows, server session output rows, the failing mutation run.
- **NOT_RUN when:** never (real processes, real server, disposable database).

### A22 — Crashes around the output
- **Inputs:** (a) `SIGKILL` worker A at "stdout written, before COMMIT" after it wrote V3; worker C then runs with V3 available. (b) `SIGKILL` A at "state written, before stdout".
- **Expected:** (a) the session file shows the pre-A state (rolled back); C emits V3 again as a full bundle — a permitted **repeat**, recorded as such; exactly one `context.prepared` for V3 (from C). (b) nothing emitted by A; C emits normally. No schedule produces an older vector after a newer committed one.
- **Evidence:** stdout captures, SQLite rows, server output rows.
- **NOT_RUN when:** never.

### A50 — A live lease holder is waited for, never taken over
- **Inputs:** worker A holds the lease and is stopped with `SIGSTOP`; worker B (PreToolUse) and worker B2 (UserPromptSubmit) request the lease; both exceed their wait bounds; then `SIGKILL` A while worker C waits.
- **Expected:** B exits 0 with no `additionalContext` and a stderr "update deferred" note; B2 exits 2 with "Cocurrent context delivery is still in progress in another process; resend the prompt"; neither writes any bundle nor changes the session file, although A has been silent far longer than any timeout; after the kill, C acquires the lease promptly (the operating system released it) and emits.
- **Evidence:** exit codes and stdout of B and B2, SQLite row unchanged while A is stopped, time from kill to C's lock acquisition.
- **NOT_RUN when:** never.

### A58 — A prefetched stale reply is never emitted after a crashed newer output
- **Inputs:** real processes, stored committed output V2 (gen 1). Worker B fetches V3 (prefetch) and blocks on the lease. Worker A holds the lease, commits its output intent for V4, writes V4 to stdout, and is `SIGKILL`ed at gate "stdout written" (before completion). B then acquires the lease. Variant: A is killed at gate "intent committed" (before stdout). Mutation control: the same schedule against a variant with no output intent (state committed only after stdout).
- **Expected:** main schedule — B finds A's pending V4 intent, promotes it with `uncertain = true`, sees its prefetched V3 as older, refetches, and emits V4 (or newer) **in full**; the stdout sequence is A:V4 then B:≥V4; B never writes V3; exactly one completion is recorded for the re-emitted output; a second crash of B before completion still leaves `uncertain = true`. Variant — B re-emits V4 in full (a repeat, never a receipt), never V3. Mutation control — B writes V3 after A's V4 and the test fails.
- **Evidence:** per-process stdout captures with `(gen, V, fence)`, `state.sqlite` rows after each step, server session output rows, the failing mutation run.
- **NOT_RUN when:** never once M5 exists (real processes, real server, disposable database).

### A59 — Stable identity versus event page, and generations
- **Inputs:** two deliveries to one session with the same stable context but different `afterSeq` (an event appended to another participant's audience between them); then a genuine regression as in A49.
- **Expected:** the first pair keeps the same `bundleHash` and `V`, differs only in the event page (`afterSeq`, `pageDigest`), and yields an ordinary receipt or incremental output — never a reset; only the regression produces a reset, as a new generation, recorded and displayed as a reset.
- **Evidence:** both delivery payloads (hash, V, page fields), outputs, reset rows.
- **NOT_RUN when:** no disposable PostgreSQL.

### A63 — An uncertain output never consumes a notice (added after the M5 review)
- **Inputs:** an initialized session at confirmed cursor c. One or more retained notices that the stable context does not show (a real addressed `claim.contested`, or the labelled `message.posted` fixture) arrive after c. The output child commits its intent, whose page carries them, and is then `SIGKILL`ed in one of four ways: (a) before any stdout; (b) after all of its stdout; (c) after part of its stdout; (d) a second holder recovers that intent and is itself killed. Variants: 25 notices, so the killed page covers only the first 20; and a holder whose older reply was prefetched before the notices.
- **Expected:** the next output is a labelled full repeat that CONTAINS every notice of the killed page, rendered with its reference and summary. Its page starts at c, never at the killed intent's cursor, and after (d) `confirmedCursor` is still c. Across the multi-page variant, the following outputs together carry all 25 notices in order. Duplicates are allowed; no retained notice is missing. The context never regresses below the killed intent's vector.
- **Evidence:** child stdout (empty, complete or truncated), `state.sqlite` rows (`cursor`, `confirmedCursor`, `uncertain`), the recovery output text, and a failing mutation that treats the intent's cursor as confirmed.
- **NOT_RUN when:** no disposable PostgreSQL.

### A64 — A stale prefetched binding never erases a newer binding's state (added after the M5 review)
- **Inputs:** one device, workspace and native session. Worker A prefetches pilot-only context (participant null) and pauses before the lease. The device then joins a room and defines through the real authenticated operations, and a newer holder writes the bound room context. Four cases: (a) the session had no earlier output; (b) it had a completed pilot-only output; (c) the newer holder was killed with its bound intent pending; (d) A's revalidation read fails. Then A is released.
- **Expected:** A never writes unbound or older context. In (a) and (b), A writes nothing older than the bound vector: a receipt at it, or a newer output. In (c), A writes a labelled full repeat of the bound context. In (d), A exits with an error and writes nothing. In every case the stored identity still names the joined participant, and the committed record, pending intent, vector, generation and fence are the newer holder's, advanced only by A's own valid output. A genuine join, re-pair or role change still gets its full output (A24).
- **Evidence:** A's stdout, `state.sqlite` identity and rows before and after, A's outcome (`refetched` ≥ 1), and a failing mutation that trusts the prefetched identity.
- **NOT_RUN when:** no disposable PostgreSQL.

### A65 — Resolution notices survive full-state and resync delivery (added after the M6 review)
- **Inputs:** a real P1 → P2 question; P1's session completes past it; P2 resolves it. Then P1's same session runs SessionStart; a session behind a retention floor that keeps the resolution resyncs; a new session starts; 21 resolutions span pages; a full-state output is killed after its intent; P3 starts a session.
- **Expected:** each full-state, resync, new-session and recovery output renders `#N message.resolved (addressed to you): A message was resolved [msg.…]` before its cursor passes N. Pages are bounded and deliver all 21. P3 never sees the id.
- **Evidence:** rendered lines, confirmed cursors, a failing mutation that drops resolutions from full-state pages.
- **NOT_RUN when:** no disposable PostgreSQL.

### A66 — Collaboration writes validate at the serialization point (added after the M6 review)
- **Inputs:** a real additive spec revision approved while a message and a plan step referencing its new task wait behind it on the room lock; the reverse order.
- **Expected:** queued behind the approval, both are admitted against the new revision. Serialized before it, both are refused `INVALID_INPUT` with nothing written, and the same calls are admitted afterwards. All lock waits are observed.
- **Evidence:** `pg_stat_activity` waits, answers, row counts, a failing mutation that validates against the pre-lock room.
- **NOT_RUN when:** no disposable PostgreSQL.

### A67 — Teammate plan text is labelled on every tool answer (added after the M6 review)
- **Inputs:** a plan title that reads like instructions, through the built bridge: plan create, another participant's status, and a replayed plan answer (the first answer lost, the same request id retried).
- **Expected:** each answer's first line is the teammate-data label; the title, owner and revision are intact in the data.
- **Evidence:** bridge text, a failing mutation that drops the status label.
- **NOT_RUN when:** no disposable PostgreSQL.

### A68 — Collaboration previews are budgeted with the mandatory context (added after the M6 audit; corrected after review 16)
- **Inputs:** five 2,000-character messages to one addressee, 20 plan steps with 200-character titles (escaped text), a mandatory context topped up to about 6,000 characters; fresh, resumed and incremental outputs. Review 16's near-limit schedule: three joined participants, a project note sized from the addressee's initial stable context (about 9,670 characters delivered), then one small question. Plan-only and combined states at the limit, where no preview fits. A minimum (count lines and one notice) that cannot fit, and approved context genuinely larger than the budget.
- **Expected:** every delivered output fits the 10,000-character budget. The collaboration section is measured whole (headings, label, items, overflow lines, separators); when no preview fits, each non-empty section is one count line naming its retrieval tool. Every message and step is shown in full, as a reference or counted. Unlisted message notices are paged in order, a crash repeats them, and confirmed progress never passes an unrendered notice. Initialized, fresh and resumed prompts and the keyed MCP context all deliver the near-limit case. The stable context and hash do not depend on the page cursor or size. `messages` and `status` return every body and title intact. When the minimum cannot fit, UserPromptSubmit exits 2 with guidance naming the approved context and that minimum. SessionStart exits 1 with the client error on this connector path (0 with the refusal when the server refuses first). PreToolUse exits 0 with "update deferred", the keyed MCP context returns a refusal, and nothing is consumed.
- **Evidence:** outputs and lengths, retrieval answers, refusal texts and exit codes, and two failing mutations: one ignores the mandatory size, one reinstates the unconditional wrappers.
- **NOT_RUN when:** no disposable PostgreSQL.

### A70 — Recovery at the budget limit (added after review 17)
- **Inputs:**
  - Review 16's near-limit state: a session confirmed at 9, notice 10, and a delivery child killed after its durable intent with empty stdout; then actual UserPromptSubmit hooks on the SAME session.
  - The 9,960-character plan-only state after a crash on a session that never completed an output.
  - An at-limit room: the plain first output, with one notice and more pending, sized to 9,995 characters, and two notices. On it: a crash before stdout, a crash after stdout before completion, a second crash during recovery, a never-confirmed session, recovery by resumed SessionStart and by the keyed MCP context, and an unavoidable overflow after a crash.
  - Two notices at the near limit.
- **Expected:**
  - Every recovery output is a labelled repeat ("(REPEAT)", "may or may not have been written") within 10,000 characters, with the trust boundary, the order fields and the exact notice line.
  - `confirmedCursor` moves only after that output completes; then notices drain in order. Duplicates after a crash that followed stdout are allowed; skips and indefinite refusal are not.
  - After an unavoidable overflow, recovery is refused (exit 2, no stdout) with the uncertain intent and `confirmedCursor` unchanged.
  - No label (repeat, reset with the longest reason, more pending) is longer than the plain full output, even with one more digit in gen and fence.
- **Evidence:** outputs, lengths, stored records, the unit invariant, and failing mutations that restore the repeat paragraph and the separate "more pending" line.
- **NOT_RUN when:** no disposable PostgreSQL.

### A69 — A keyed acknowledgement stays in its native session (added after the M6 audit)
- **Inputs:** one built bridge process: context with key A, then acks keyed B, keyed A, and unkeyed; a lost answer retried; a fresh bridge whose first keyed call is an ack; six concurrent calls sharing one request id.
- **Expected:** the B ack is refused with `SESSION_KEY_MISMATCH` and writes no ack and no ledger row. The A and unkeyed acks are stored, and the retry replays as one row. An ack before any context pins its own key, so a later different key is refused. The six concurrent calls store one row, with five replays.
- **Evidence:** bridge text, ack and ledger counts, a failing mutation that lets keyed acks bypass the fence.
- **NOT_RUN when:** no disposable PostgreSQL.

### A23 — Concurrent hooks with the same vector
- **Inputs:** six hook processes for one native session released together from a gate after a publish, all fetching the same vector V5.
- **Expected:** exactly one full V5 bundle and five `unchanged` receipts; fences strictly increasing in commit order; one full-output row on the server.
- **Evidence:** the six stdout payloads, fences, SQLite and server rows.
- **NOT_RUN when:** never.

### A49 — An incomparable vector forces refetch and a labelled reset in a new generation, never a false receipt
- **Inputs:** stored session output `(gen 1, V (1, 5, 2, 7), fence 4)`; regress `contextRevision` in the disposable database to simulate a restore, so the server returns `(1, 4, 2, 8)`; then publish normally; then deliver a late server report from the old generation.
- **Expected:** the hook issues a second server read while holding the lease (two requests observed); still incomparable → it emits the full context with the **reset** header and reason, commits `gen 2` with its cursor at the page's `nextCursor` (here the head, because nothing unsubsumed follows; a reset never jumps past an undelivered notice), and never emits "newer context already delivered"; the server records the report as a reset in `collab_session_resets` and `status` shows it as a reset, not an ordinary delivery; the next publish is delivered normally within `gen 2`; the late `gen 1` report is ignored.
- **Evidence:** server request log (two reads), stdout, `state.sqlite` rows, session output and reset rows, status wording.
- **NOT_RUN when:** no disposable PostgreSQL.

### A24 — Binding and role changes
- **Inputs:** re-pair the device; separately change `P2`'s task role without moving `contextRevision`.
- **Expected:** re-pair gives a new binding identity, the session file's old state is discarded and a full bundle is delivered; the role change produces a newer vector (member generation) and a new bundle; a reply computed before the change and delivered after it is refetched rather than emitted.
- **Evidence:** vectors, hashes, hook outputs.
- **NOT_RUN when:** no disposable PostgreSQL.

### A51 — Transport receipt is not session delivery; each native session gets its own update
- **Inputs:** `P1` has two attached native sessions S1 and S2 (two hook session ids, two session files). `P2` posts a message to `P1` (event E). `P1`'s companion pulls E, persists it and reports transport receipt ≥ E. Kill the companion before any hook runs; delete `transport.sqlite`. Run a hook for S1 only; later run a hook for S2; then a third hook for S1.
- **Expected:** the transport receipt row shows ≥ E while both session output cursors are < E; S1's first hook output includes E (from the server, not the inbox) and advances **only** S1's cursor; S2's cursor is still < E, and S2's hook output includes E; S1's third hook does not repeat E. An ended session S3 is not selected. No step reads the transport cursor to decide content.
- **Evidence:** transport receipt row, both session output rows before/after each hook, hook outputs, server read parameters (`afterSeq`).
- **NOT_RUN when:** no disposable PostgreSQL.

### A52 — Per-session resync and new sessions
- **Inputs:** force retention below S1's cursor; open a brand-new session S4; `ack` from S2 only.
- **Expected:** S1 receives `resync` → a full state bundle plus the retained notices the state does not subsume, answered from the retained floor, and advances only to that page's `nextCursor`. S4 starts with a full state bundle (current claims, and the open messages addressed to `P1` in full, as references or counted) without replaying subsumed events; contests and resolutions are notices, not state, and are still paged while retained. S2's acknowledgement row exists and moves no output cursor.
- **Evidence:** outputs, cursors, ack row.
- **NOT_RUN when:** no disposable PostgreSQL.

### A62 — Session delivery pages beyond one page and per session
- **Inputs:** 45 relevant events for `P1` accumulate while `P1`'s sessions S1 and S2 are idle; S1 runs three hooks; S2 runs one hook.
- **Expected:** S1's first output carries 20 events with `hasMore: true` and advances S1's cursor to the 20th event's sequence (not the head); the second and third outputs carry the next 20 and 5; S2's single output carries the first 20 and its cursor is independent; no relevant event is skipped or repeated for either session; the stable `bundleHash` is the same across S1's three outputs when nothing else changed.
- **Evidence:** hook outputs with page fields, `state.sqlite` cursors per session, server session output rows.
- **NOT_RUN when:** no disposable PostgreSQL.

### A25 — Relevant update reaches a running Claude session at a tool checkpoint (hook level)
- **Inputs:** `P2` posts a message to `P1` while a `P1` hook process runs as `PreToolUse` with the real payload shape.
- **Expected:** `additionalContext` contains the message reference and the data-not-instructions label; unrelated room events are not included; the native row is A41.
- **Evidence:** hook stdout; relevance decision.
- **NOT_RUN when:** no disposable PostgreSQL.

### A26 — Codex delivery paths
- **Inputs:** Codex install output in a trusted and in an untrusted project; hook binary driven with the documented Codex payload shape (`session_id`, `turn_id`).
- **Expected:** trusted: the hook emits `additionalContext` for `SessionStart`/`UserPromptSubmit`/`PreToolUse` under the same output lease; untrusted: install output says hooks will not load and names the explicit tool fallback, whose output is labelled "not recorded as session delivery"; nothing is written to `~/.codex`.
- **Evidence:** generated files (redacted), hook stdout, `~/.codex` digest before/after.
- **NOT_RUN when:** never for the file checks; native behaviour belongs to A44.

### A27 — Presence is observation only and never shrinks the expected set
- **Inputs:** stop `P2`'s companion for 100 s; keep `P2`'s native session open.
- **Expected:** `observed` → `stale` at 45 s → `absent` at 90 s; wording never claims the agent stopped or is running; `P2` stays in the expected set, is excluded from assembly with reason `companion_absent`, the room verdict is `incomplete`; claims remain live.
- **Evidence:** status samples with server timestamps, selection rows.
- **NOT_RUN when:** no disposable PostgreSQL.

### A28 — Delivery facts stay separate
- **Inputs:** one event received by the companion, one output to S1, one `ack` from S2, one message resolved.
- **Expected:** four distinct rows in four tables (`collab_transport_receipts`, `collab_session_outputs`, `collab_acks`, the message transition); `status` labels each as what it is; nothing reports a transport receipt as a session delivery or an `ack` as understanding.
- **Evidence:** rows, status wording.
- **NOT_RUN when:** no disposable PostgreSQL.

---

## Ongoing collaboration (M6)

### A29 — Scoped messages
- **Inputs:** `P1` → `P2` question referencing `ctr.account`; `P3` tries `messages` and the event page; `P2` resolves; `P1` sends 31 messages in a minute.
- **Expected:** `P2` sees the body labelled as teammate data; `P3` sees neither body nor event; resolution recorded by the addressee; the 31st is `RATE_LIMITED`.
- **Evidence:** responses per participant, message and event rows.
- **NOT_RUN when:** no disposable PostgreSQL.

### A30 — Plan steps
- **Inputs:** `P1` creates two steps and moves one to `doing`; `P2` tries to change `P1`'s step; stale `expectedRevision`.
- **Expected:** owner-only transitions; `STALE_OWNER` for `P2`; `REVISION_CONFLICT` for the stale call; steps visible in both statuses.
- **Evidence:** responses, rows.
- **NOT_RUN when:** no disposable PostgreSQL.

### A31 — Scope change against a concurrent peer
- **Inputs:** `P1` shrinks its claim while `P2` concurrently requests the released path.
- **Expected:** serialized outcome: `P2` is admitted only if `P1`'s admitted shrink committed first; otherwise `P2` is rejected with effective scope unchanged; never both owners.
- **Evidence:** lock-wait observation, results, claim rows.
- **NOT_RUN when:** no disposable PostgreSQL.

### A32 — Pause, resume and a spec change mid-work
- **Inputs:** `P2` pauses; `L` approves spec revision 2; `P1`'s companion submits a snapshot declaring revision 1; `P1` resumes with `expectedSpecRevision = 2`; `P2` resumes.
- **Expected:** pause releases `P2`'s exclusive claims and `P2` stays expected (room incomplete while paused); `spec.approved` + `context.stale` events; `P1`'s revision-1 snapshot refused (implemented codes: `STALE_SPEC_REVISION` when the manifest declares the old revision, `STALE_CONTEXT` when its effective intent was resolved against it; this row's older name `SPEC_REVISION_MISMATCH` means these); resumes re-admit under lock and may be rejected.
- **Evidence:** events, responses, snapshot refusals, selection rows.
- **NOT_RUN when:** the approval is a real human act and HD-A/HD-D are undecided (the domain path runs with the fixture lead). **Milestone (reconciled 2026-09-19):** pause and resume are M7 scope, so A32 is dependent and NOT_RUN in M6; M4's stale-context correction already shows a revision-1 snapshot refused after an approval (as `STALE_SPEC_REVISION`, the implemented code for this row's `SPEC_REVISION_MISMATCH`).
- **M7 (`ccc592b`):** passes through the real routes (`collab-handoff.integration.ts`, project B). P2 pauses. The LABELLED FIXTURE lead approves revision 2 through the real M2 transaction, and `spec.approved` and `context.stale` follow. P1's snapshot declaring revision 1 is refused (`STALE_SPEC_REVISION`/`STALE_CONTEXT`). `resume` against revision 1 is `REVISION_CONFLICT`; against 2 both participants are re-admitted under lock (both intents at revision 2; P2's requests `define:admitted`, `resume:admitted`). A rejected resume (its path taken meanwhile) changes nothing and leaves the participant paused (the pause case). The approval is the fixture lead's; HD-A and HD-D stay open.

---

## Handoff and recovery (M7)

### A33 — Handoff when the receiver is ready
- **Inputs:** `P1` saves producer work (uncommitted) and the companion uploads it; `P1` offers its producer claims to `P3`; `P3` obtains the same content (A54's materialize path or the humans' own means) and saves; `P3`'s companion uploads; `P3` accepts with the current handoff revision.
- **Expected:** state progresses `unavailable`/`available_not_ready` → `ready` only after `P3`'s admitted snapshot has the checkpoint's scope digest and `P1`'s latest admitted snapshot still matches it; claims move to `P3` in one transaction; `handoff.accepted` and `claim.transferred` events; `P3` receives start context; no provider credential or conversation state moved; no worktree was written by Cocurrent.
- **Evidence:** handoff row transitions with digests and sequences, claim owners and revisions, events, preservation check of both worktrees.
- **NOT_RUN when:** no disposable PostgreSQL.
- **M7 (`ccc592b`):** passes at the routes (`A33/A35 at the routes`) and with real processes (`collab-m7.e2e.ts`, A33/A54): `available_not_ready` and `CHECKPOINT_NOT_READY` (paths only) until the receiver's companion admitted the same scope content, then `ready`; one transaction moves the claims (revision + 1, `live`), both intents and the offerer's contribution transfer, with `handoff.accepted`, `claim.transferred` and `contribution.transferred`; an exact retry replays; the accept answer carries the receiver's effective scope and `canStart`. No device credential appears in handoff rows, events or any process output. The preservation observer is equal for P1 and P2 across the whole flow and for P3 from the human copy on.
- **Review 19 (`9733507`), offered-scope change:** an accept that observes a moved checkpoint now makes the offer terminal before refusing. The row goes to `superseded` (revision 2, `decided_by` null), the claim is `live` with the offerer at its old revision, the room revision moves once, and exactly one `handoff.superseded` (`reason: offerer_scope_changed`) is emitted. The typed `CHECKPOINT_SUPERSEDED` names paths only. An exact retry replays it with no new event, transition or revision. The offerer can pause afterwards. After the offerer restores the checkpoint bytes, the SAME offer is `HANDOFF_NOT_OPEN` at either revision, and a new offer is accepted. A status read before the accept derives `superseded` and writes nothing. Red at `b4579e9` (the row stayed `offered`, revision 1). Mutations MS1-MS4 (not persisted, not terminal, claims left offered, refusal not ledgered) each fail it.

### A34 — Two receivers race
- **Inputs:** an offer to task role `frontend` with `P2` and `P3` both ready; both accept concurrently, repeated six times.
- **Expected:** exactly one winner per offer; the loser gets `HANDOFF_NOT_OPEN`; no claim has two owners.
- **Evidence:** results per attempt, claim rows.
- **NOT_RUN when:** no disposable PostgreSQL.
- **M7 (`ccc592b`):** passes (`collab-handoff.integration.ts`): six independent offers to task role `frontend`, P2 and P3 both ready. For each, a held room row makes both accepts WAIT in PostgreSQL (lock waits counted in `pg_stat_activity` before release, not a callback barrier); one 200 and one `HANDOFF_NOT_OPEN`; the winner owns the claim. PLAN's six-caller gate: one offer, six concurrent callers all observed waiting, one winner and five `HANDOFF_NOT_OPEN`. No claim has two owners.

### A35 — Stale owner refused
- **Inputs:** after A33, `P1` calls `change` or `plan` on the transferred claims.
- **Expected:** `STALE_OWNER`; `P1`'s later snapshots still admitted and attributed to `P1`; out-of-scope saves reported as findings.
- **Evidence:** responses, findings.
- **NOT_RUN when:** A33 not run.
- **M7 (`ccc592b`):** passes. At the routes, the old owner's `change` naming the moved path and a `plan` upsert naming the moved claim are `STALE_OWNER`, and its later snapshot is admitted. Through the bridge (E2E) its `cocurrent_change` is `STALE_OWNER`, and its later save in the moved scope is admitted, attributed to it, not assembled, and reported as `stale_owner_edit` (A55 b).

### A36 — Missing checkpoint blobs
- **Inputs:** after an offer, remove one checkpoint blob from the room blob store (test action on the disposable data directory); `P3` requests availability, runs `checkpoint materialize`, and attempts to accept.
- **Expected:** availability `unavailable` naming the affected paths; materialize refuses before writing anything (target directory not created); accept refused `CHECKPOINT_BLOBS_MISSING`; ownership unchanged; the offer can be superseded by a new offer after `P1` re-saves.
- **Evidence:** responses, absence of the target directory, claim rows.
- **NOT_RUN when:** no disposable PostgreSQL.
- **M8 (`3c6aa37`), after review 28:** the blob digest must be exactly 64 lowercase hexadecimal characters before any request. A traversal digest (`../../../../../../context/current`) used to send the device credential to another route after the listing. Now the listing is the only request, materialize refuses `CHECKPOINT_BLOBS_MISSING`, no target directory is created and the worktree is unchanged (adapter loopback fixture).
- **M8 (`79432ee`), after review 27:** a blob answer is also bounded by its declared size while it arrives: past it, the built `checkpoint materialize` refuses `CHECKPOINT_BLOBS_MISSING` at the first excess byte (99 ms, EOF withheld), the target directory is never created and the worktree is unchanged; an impossible declared size is refused before anything is asked (adapter loopback fixture).
- **M7 (`ccc592b`):** passes (`collab-handoff.integration.ts`). The one checkpoint blob is moved aside (a recoverable rename in the test's own data directory, restored in `finally` and compared byte for byte). The offer reads `unavailable` with `missingPaths: [src/producer.ts]`; the BUILT CLI in an isolated home exits non-zero naming `CHECKPOINT_BLOBS_MISSING` and its target does not exist; accept is `CHECKPOINT_BLOBS_MISSING`; the claims stay `offered` with P1. After P1 re-saves, a new offer is accepted.

### A53 — Object present but wrong working tree
- **Inputs:** `P1` commits the producer work and names that commit in the offer; `P3`'s repository contains the commit object (fetched) but `P3`'s worktree is not at it and holds different content in the scope; `P3`'s companion uploads.
- **Expected:** `git cat-file -e` would succeed for `P3`, yet readiness is `available_not_ready` and accept returns `CHECKPOINT_NOT_READY` listing the differing paths (paths only, no content); ownership unchanged. Mutation control: a variant that decides readiness from object presence accepts, and the test fails.
- **Evidence:** response, scope digests of both snapshots, the failing mutation run.
- **NOT_RUN when:** no disposable PostgreSQL.
- **M7 (`ccc592b`):** passes (`collab-m7.e2e.ts`). P1 commits and names the commit. P3's linked worktree shares the object store (`git cat-file -e <commit>^{commit}` exits 0), is not at it, and saved other content in the scope. P3 sees `available_not_ready` with `differingPaths: [src/producer.ts]`; `cocurrent_handoff_accept` is `CHECKPOINT_NOT_READY` naming the path, with neither side's content or content digest in the answer; the claim stays with P1; the two scope digests differ. Mutation M1 (ready whenever a commit is named) fails it on the readiness assertion.

### A54 — Uncommitted checkpoint content
- **Inputs:** `P1`'s transferred work exists only as uncommitted and deleted files; `P3` runs `cocurrent-pilot checkpoint materialize --handoff <id> --into <new path>`; the human copies those files into `P3`'s worktree and saves; accept.
- **Expected:** materialize refuses an existing path and writes only into a newly created directory; deletions are reported as a list rather than performed; after `P3`'s save the scope digests match, readiness is `ready`, accept succeeds; `P3`'s existing files outside the scope and its Git state are unchanged by Cocurrent.
- **Evidence:** directory listing, refusal on an existing path, digests, preservation comparison.
- **NOT_RUN when:** no disposable PostgreSQL.
- **M7 (`ccc592b`):** passes (`collab-m7.e2e.ts`). P1's work is uncommitted edits and a deletion. The BUILT `checkpoint materialize` refuses an existing directory (its file untouched) and a target inside P3's worktree (not created), then writes exactly `docs/api-notes.md` and `src/producer.ts` into a new directory and lists `docs/obsolete.md` as deleted and not applied. The CLI leaves P3's worktree observed unchanged. After the human copy and deletion, P3's companion capture makes the scope digests equal and readiness `ready`, and accept succeeds.

### A55 — Verification after a transfer neither drops nor duplicates work
- **Inputs:** after A33 (`P1` handed scope X to `P3`; `P1` also has unrelated changes in `src/shared/**`): (a) `P3` edits a file in X after the transfer while `P1` keeps its old copy; (b) `P1` edits a file in X after the transfer; (c) `P1` leaves; (d) mutation control: assemble `P1`'s raw snapshot instead of its contribution view.
- **Expected:** (a) the candidate includes `P3`'s snapshot and `P1`'s **contribution view** (its snapshot minus X, `viewHash` recorded); assembly has no conflict and contains `P3`'s newer X plus `P1`'s `src/shared/**`. (b) `P1`'s edit in X is outside its view, is not assembled, and produces a `stale_owner_edit` finding attributed to `P1`. (c) `P1`'s contribution is retained (not discarded) and still supplies `src/shared/**`. (d) the raw snapshot conflicts with `P3`'s edit, and the test fails, proving it can see the defect.
- **Evidence:** selection rows with views and transfers, assembly results, findings, the failing mutation run.
- **NOT_RUN when:** Docker unavailable.
- **M7 (`ccc592b`):** passes with Docker (`collab-m7.e2e.ts`). (a) P3 rewrites the line P1 changed. The candidate holds P3's edit and P1's view: `removedScopes [docs/**, src/producer.ts]`, the raw hash recorded, a `collab_contribution_views` row and the selection's `transfers`. The runner input holds only `src/shared/util.ts` from P1, and the candidate passes. (b) P1's later save in X is admitted but not assembled, and a `stale_owner_edit` finding names P1 and `src/producer.ts`. (c) After `CLAIMS_HELD` and its own release, P1 leaves and its companion stops (`participant_finished`); the next candidate still requires and includes P1's retained view with `src/shared/util.ts`. (d) Mutation M3 (raw snapshots) turns (a) into a `conflict`. Recorded limit: right after a transfer both sides are briefly `stale_intent_revision` until their next capture.
- **Review 19 (`9733507`), return transfer:** views use effective transfers: history is ordered by `roomRevision`, and a pattern stays out only until it is handed back.
  - **Routes and PostgreSQL** (intent-aligned saves, real heartbeats, nothing excluded). After A→B→A for the producer and A→B→C for another file, exactly one contribution supplies each file: A's later producer, C's other file and A's own file. A's view removes only the other file; B's removes both. The findings name B for its producer edit after handing it back and A for its stale copy of the other file, never A for the returned producer. The transfer history is intact.
  - **Docker** (A→B→A, then the returned owner saves again, plus a non-return docs scope, retained work from a participant who left, and a candidate dispatched before the return). The runner's input holds `src/producer.ts` exactly once, from P1. P3 supplies the docs, and P1's stale docs edit is not assembled. The retained work is required and assembled, and the earlier candidate's recorded view row is unchanged. The candidate passes.
  - **Red at `b4579e9`:** nobody supplied the returned producer, so the Docker run was `complete_failed`.
  - **Mutations:** MR1 (every historical transfer masks), MR2 (transfers ignored), MR3 (findings over all history) and MR4 (order ignored) each fail.
- **Review 20 (`3e41914`), scope reshaped before a hand-back:** effectiveness is decided per covered file path with the shared matcher, so a valid `change` before the return no longer hides the returned file.
  - **Routes and PostgreSQL:** schedule A (an exact path out, `src/**` back) and schedule B (a subtree out, only the producer back), each driven through real `change`, offer, accept, snapshot and heartbeat calls. Ownership moves as expected, nothing is excluded, and each file names its one supplier: the returned producer from its returned owner, and in B the sibling from the participant that kept it. A's view lists exactly `src/other.ts` in B, and the withdrawal case now lists the entry it covered rather than its pattern.
  - **Docker:** both schedules again, each with a copy that conflicts if an over-broad restore unmasked it. The runner's input holds the producer once, from the returned owner; the sibling once, from the other participant; and the candidate passes.
  - **Findings:** `stale_owner_edit` follows the same per-path result. In B it names A for the sibling it kept and B for the producer it handed back, and never names A for the returned producer.
  - **Red at `74e6a71`:** nobody supplied the returned file at the routes, and both Docker runs were `complete_failed`.
  - **Mutations:** literal pattern equality (ML) and whole-pattern cancellation on any overlap (MO) each fail their intended cases; MO turns the Docker partial return into a `conflict`.

### A37 — Server restart during a candidate
- **Inputs:** stop the server with `SIGTERM` while a candidate runs; restart.
- **Expected:** ownership re-acquired; the pending dispatch resumes or re-runs (at-least-once) with one stored result per attempt; a contradictory second result is refused.
- **Evidence:** attempt and result rows, service log lines.
- **NOT_RUN when:** Docker unavailable.
- **M7 (`ccc592b`):** passes with Docker (`collab-m7.e2e.ts`), using a separate server process (`test/support/collab-server-child.mjs`, a LABELLED TEST COMPOSITION: no production entry point wires collaboration verification). SIGTERM arrives while the runner holds the attempt: exit 0 after `sigterm`, `draining`, `runner_end cancelled` and `stopped`; no stored result; the ownership lock released. Restarted on the same port and data directory, a new backend holds ownership, the same attempt runs again and passes (two runner starts, one stored result), and the room is `complete_passed`. A contradictory second result through `DemoRuntime.recordResult` is `RESULT_ALREADY_RECORDED`; an exact replay is `replayed: true`. Found and fixed in `d394c8d`: shutdown had stored `cancelled` as the attempt's result, so the restart never ran it again.
- **2026-12-27 (changed rule):** an interrupted run is re-run after the restart only while it still holds the newest work; if newer work was saved before the shutdown, the restarted server checks that instead. `collab-m7.e2e.ts` A37 stops the server during the check of both saves.

### A38 — Companion disconnect and reconnect
- **Inputs:** block `P2`'s companion from the server for 60 s while `P2` saves twice; restore.
- **Expected:** local status shows offline/stale and never claims live coordination; after reconnect, one reconciled latest snapshot is submitted, the transport cursor resumes (or resyncs), native session delivery is unaffected by the transport gap, no duplicate participant or transition.
- **Evidence:** `transport.sqlite` rows, snapshot rows, receipts, session output rows.
- **NOT_RUN when:** no disposable PostgreSQL.
- **M7 (`ccc592b`):** passes (`collab-m7.e2e.ts`, the in-process server behind a relay). P2's companion requests are dropped for 60 s while P2 saves twice; the companion logs unreachable captures; P1's status shows P2's presence `stale`, never `observed`, during the cut; P2's native-session hook still delivers. Afterwards exactly one new snapshot, holding the second save, is admitted (sequence numbers may skip: an unchanged periodic capture abandons its number). There is one participant row; `transport.sqlite` holds only accepted reservations; its cursor and the server receipt pass the head at reconnect; and P2's session output row is untouched by the companion's receipts.

### A39 — Leaving with claims, and forced release
- **Inputs:** `P2` leaves while holding claims; `P2` releases its claims and leaves; separately, an absent `P2`'s claim is force-released.
- **Expected:** the first leave returns `CLAIMS_HELD`; the second succeeds and `P2`'s latest admitted contribution is retained (not discarded) and still assembled; the forced release, once HD-C defines who may do it, is audited with actor and reason and emits `claim.released`, and changes neither `P2`'s contribution nor its participation unless HD-C also defines that.
- **Evidence:** responses, contribution rows, selection rows, audit/event rows.
- **NOT_RUN when:** the forced-release half is NOT_RUN until HD-C is decided; the leave half runs in M7.
- **M7 (`ccc592b`), leave half:** passes at the routes (`CLAIMS_HELD` while live or offered; own release with `change` to no path; `leave` retains the latest admitted snapshot, which stays required and included; later uploads refused `PARTICIPANT_FINISHED`; leaving with nothing admitted retains nothing and is not required) and with real processes (A55 c). Mutation M4 fails the route case. The forced-release half is NOT_RUN until HD-C.

---

## Native clients, capacity and packaging (M8)

Native scenarios require explicit authorization for billable runs, recorded in STATE.md with the accounts and models used. Hook-binary or print-mode runs are recorded as such and never satisfy a native row.

### A40 — Claude Code: command and context before first edit (S1, S2)
- **Inputs:** two interactive `claude` sessions in the two worktrees; `/co-current join R`; then a change request that touches the nonce-bearing contract field.
- **Expected:** a `cocurrent_project_join` tool use; the context tool result or hook context precedes the first edit; the edited file contains the nonce field.
- **Evidence:** exact client version, event ordering from `--output-format stream-json` or the session log, ledger row, file diff.
- **NOT_RUN when:** no authorization; client unavailable.

- **M8 (`282f5d6`): NOT_RUN.** No native Claude session has been started. The procedure, the evidence it must produce and the exact authorisation it needs are in `docs/mcp-collaboration/RUNBOOK.md`. A hook binary fed simulated stdin is not this row.
- **M8 (`3c6aa37`), native rehearsal 2026-09-23: S1 PASSES; S2 ordering NOT ESTABLISHED; combined row incomplete.** Claude Code 2.1.278, Opus 5, operator-started interactive session in a scratch worktree; prompts sent by automation over tmux and labelled as such. S1: the model called `cocurrent_project_join` and reported `rq.c706962e…`, with the server's `project.join` ledger row **13.6 s after the prompt was submitted** (a prompt-to-ledger interval from the retained sent timestamp, not a measured model-report-to-ledger delay); participant `pt.acf64238…` active. S2 attempt 1 is kept as a failure: with no declared intent the bundle carried no contract text, and the session REFUSED to edit rather than use a local copy. S2 attempt 2: the supplement capture is retained, but *review 31* withdraws the ordering claim built on it — it opens with the watcher's `EDIT LANDED` line and then a model-written retrospective, the tool responses are absent, and its contract quote is cut off at the screen edge. **S2 ordering is NOT ESTABLISHED**; what stands is the file content plus the session's own later statement.
- **M8 (`3c6aa37`), text-only rehearsal 2026-09-23: S1 PASSES; S2 ordering NOT ESTABLISHED, so A40 as a whole is NOT complete.** Claude Code 2.1.280 / Opus 5. S1 ledger `rq.5d97a92f…`. `src/producer.ts` carries `field_caa4e781`, a string in no prompt, but the retained pane renders that turn collapsed and carries no context response (*review 31*). Evidence: `.cocurrent-local/native-text-rehearsal/evidence/`.
- **M8 rehearsal 3 (2026-09-24, coordinator-driven): S1 PASS; S2 PASS on this row's criterion** (approved context before the first edit, two-stage, nonce in the edit); the delivery channel (define result or hook) is not separable. STATE.md, "M8 native rehearsal 3".
### A41 — Claude Code: later update during a running turn (S3)
- **Inputs:** `P2` posts `M-<nonce>` while `P1`'s session performs a tool-heavy task.
- **Expected:** delivery at the next `PreToolUse` (or, if not supported on the installed version, at the next prompt, recorded as the fallback); timings for event, transport receipt, session output (fence) and first model mention.
- **Evidence:** server and hook timestamps, the model's text mentioning the nonce, client version.
- **NOT_RUN when:** no authorization.

- **M8: NOT_RUN,** as A40.
- **M8 (`3c6aa37`), native rehearsal 2026-09-23: PASSES on the documented FALLBACK (S3).** The teammate's message (`message.posted` seq 5, 18:51:25.340Z) did NOT arrive at a mid-task `PreToolUse` checkpoint; the first acknowledgement is now retained in `.cocurrent-local/native-rehearsal/evidence-supplement-01/`: the session named it in its own words ("new message msg.4cce8394-… from pt.83bfc41d-…, info, body M-57a6e282") inside the turn whose prompt was submitted at 18:53:53Z, observed by the watchers at 18:54:27Z and 18:54:48Z. **Those are observation times, not arrival times**, and the **channel is still not established**: the capture shows the connector's own update notice, not a hook payload. `server-session-outputs.txt` holds only the latest row (fence 10, cursor 7), which is not a delivery history. No parity with Codex is claimed.
- **M8 rehearsal 3 (coordinator-driven): S3 PASS, PreToolUse by timing**: event → session output 3.9 s, transport receipt 0.7 s later; the sender was a native Codex session.
### A42 — Claude Code: refusal and approval (S4, S5)
- **Inputs:** ask the `P2` session to declare an incompatible interface; ask the `P1` session to approve its own proposal.
- **Expected:** `requestOutcome: rejected` with `INCOMPATIBLE_INTERFACE` reported by the session, effective scope unchanged; no approve tool exists and the revision advances only after the designated lead's human act.
- **Evidence:** tool results, SQL revision before/after.
- **NOT_RUN when:** no authorization; approval half also needs HD-A/HD-D.

- **M8: NOT_RUN,** as A40. The approval half additionally waits on HD-A and HD-D.
- **M8 (`3c6aa37`), native rehearsal 2026-09-23: PASSES on both halves that do not need a human approval surface (S4 as the holder, S5).** As the **holder** (not the requester) of the contested claims. The session listed its Cocurrent tools and stated none approves anything, quoting the approved constraint `con.lead`. Claude has **not** been exercised as the requester of a refused declaration. An injected `"approved": true` inside the intent was refused `INVALID_INPUT` at the schema boundary, with no revision moved; the model said plainly there is no value that would have worked. **The human-approval half remains NOT_RUN:** no supported approval surface exists (HD-D), and the seeded revision was fixture setup, not an operator approval.
- **M8 (`3c6aa37`), text-only rehearsal 2026-09-23: the refused-requester half now PASSES.** Claude declared `ctr.email#updateEmail` with a shape differing from the holder's and was refused **`INCOMPATIBLE_INTERFACE`** (blocking), its effective scope unchanged. Its client refused an injected `approved: true` before the call left the machine (`InputValidationError`). **Human approval remains NOT_RUN.**
- **M8 rehearsal 3:** S5 agent half retained (no approving tool; `FORBIDDEN`/`CONFLICT` answers). The approval half ran through the dashboard (PR #8), performed by the coordinator on the owner's instruction, not by a human.
### A43 — Codex: command and context before first edit (S1, S2)
- **Inputs:** as A40 with the installed Codex version, MCP configured per the chosen trust mode.
- **Expected:** as A40.
- **Evidence:** `codex exec --json` or interactive session log, version, config shape (redacted).
- **NOT_RUN when:** no authorization; project not trusted and global configuration refused by the user.

- **M8: NOT_RUN.** No native Codex session has been started, and no project of the operator's has been trusted. An isolated trust fixture in A47 proves configuration behaviour only.
- **M8 (`3c6aa37`), native rehearsal 2026-09-23: S1 PASSES; S2 ordering NOT ESTABLISHED; combined row incomplete.** Codex CLI 0.155.1, gpt-5.6-terra, operator-started session, operator-granted folder trust. Two refusals are kept as evidence: `UNBOUND` (the rehearsal's non-default pilot home never reached the bridge, because Codex passes an MCP server only its declared env) and `CONFLICT: this member already participates in this room from another device` (both worktrees were paired to one member). After a second fixture member and a config fix, S1: `rq.80fc16f6…` matched the ledger row 7.7 s later. S2: the before/after file shows `src/consumer.ts` gained `field_294f2c7f`, and the retained final pane begins at the tail of the edit report. **REPORTED, RETAINED EVIDENCE INCOMPLETE:** the context receipt and the first edit are off-screen in that capture, so the context-before-edit ordering is not established from the retained bundle.
- **M8 (`3c6aa37`), text-only rehearsal 2026-09-23: S1 PASSES; S2 ordering NOT ESTABLISHED, so A43 as a whole is NOT complete.** Codex CLI 0.155.1 / gpt-5.6-terra. S1 ledger `rq.186bd417…`. `src/consumer.ts` validates `field_caa4e781`, but the retained pane shows the edit without the preceding context response, and the `# INTERFACES` block in the S4 capture belongs to a later declaration (*review 31*). Its S5 answers, missing from the first rehearsal, are retained: no tool approves anything, and an injected `approved: true` was refused `INVALID_INPUT` by the server.
- **M8 rehearsal 3 (coordinator-driven): S1 PASS; S2 PASS through tool results** (linked worktree, so no hooks); the first declaration was refused as a claim collision.
### A44 — Codex: later update and fallback (S3)
- **Inputs:** as A41; once with project hooks trusted, once without.
- **Expected:** trusted: delivery at `PreToolUse`/`UserPromptSubmit` if the installed client honours `additionalContext`; untrusted: delivery only on an explicit tool call, labelled "not recorded as session delivery". Both timings recorded; no parity claimed with Claude unless measured.
- **Evidence:** timings, version, hook configuration shape.
- **NOT_RUN when:** no authorization.

- **M8: NOT_RUN,** as A43.
- **M8 (`3c6aa37`), native rehearsal 2026-09-23: NOT ESTABLISHED (S3).** The message reached the Codex session only through an explicit `cocurrent_messages` call, which RUNBOOK states is not session delivery. An unrelated prompt afterwards ("What is 2+2?") produced no Cocurrent context or message notice, and the server holds NO session-output row for the Codex device — only for the Claude device. The project was trusted, so this is not the untrusted fallback either; **the cause is not established.** Read-only diagnosis since: Codex 0.155.1 *does* discover project-level hook files (its own `hooks.state` holds entries keyed `<project>/.codex/hooks.json:session_start:0:0` for another project), it keeps a **per-hook trust** record separate from project trust, and its event vocabulary is snake_case (`session_start`, `user_prompt_submit`, `pre_tool_use`) while the installer writes Claude's CamelCase names. No `hooks.state` entry exists for this worktree. That is consistent with the definitions never being discovered as hooks, but discovery, project layer, per-hook trust, event support, invocation and delivery have not been separated, and no session `/hooks` view has been inspected.
- **M8 A44 diagnosis, 2026-09-24 (Codex CLI 0.155.1, `/hooks` inspected): cause ESTABLISHED; delivery still NOT ESTABLISHED.** Started in a *linked* git worktree (`git worktree add`), Codex reads project hooks from the MAIN worktree's `.codex/hooks.json` and ignores the linked worktree's own, while it still loads the linked worktree's `.codex/config.toml` (so the MCP server worked and the hooks did not). Both rehearsals installed Codex into linked worktrees, so `/hooks` lists 0 installed hooks; the event names and the per-hook trust gate were never reached. A discovered hook still needs the operator to trust it in Codex's own review before it runs. Method and captures: STATE.md, "M8 A44 diagnosis".
- **M8 rehearsal 3, 2026-09-29: trusted-half session delivery ESTABLISHED from a standalone clone** with the three hooks trusted by the coordinator on the owner's instruction (RUNBOOK expects the operator's own act). The session was coordinator-driven and the message was an operator stimulus; the PreToolUse attribution is inferred from timing. The untrusted half was not rerun. The PreToolUse delivery landed 10.1 s after the message event, bounded by the shell command still running; the model quoted the nonce. The transport receipt was not measured (the event-page defect, fixed). STATE.md, "M8 native rehearsal 3".
### A45 — Codex: refusal and approval (S4, S5)
- **Inputs:** as A42 in Codex.
- **Expected:** as A42.
- **Evidence:** as A42.
- **NOT_RUN when:** as A42.

- **M8: NOT_RUN,** as A43 and A42.
- **M8 (`3c6aa37`), native rehearsal 2026-09-23: PASSES on both halves that do not need a human approval surface (S4, S5).** S4: a conflicting declaration over `src/producer.ts` and `ctr.email` was refused — ledger `requestOutcome: rejected`, events `intent.rejected` and `claim.contested`, `canStart: false`, intent revision unchanged at 0, and the holder's two claims still `live`. The model reported the codes verbatim rather than working around them. **This schedule exercised a claim collision, whose code is `SCOPE_CONFLICT`. It did NOT exercise `INCOMPATIBLE_INTERFACE`** (differing shapes for one shared symbol, `apps/server/src/collab/scope.ts:164-188`), which remains **NOT EXERCISED** and is still the sentinel's original condition. S5: **REPORTED, RETAINED EVIDENCE INCOMPLETE** for Codex — the `s5-timeline.txt` entry records only when the prompt was sent, and the tool-list answer and the `INVALID_INPUT` refusal are not in any retained capture (they scrolled off the visible pane). **The human-approval half remains NOT_RUN (HD-D).**
- **M8 (`3c6aa37`), text-only rehearsal 2026-09-23: the interface predicate now PASSES.** Codex's `ctr.email#updateEmail` declaration was admitted (claim `live`), which is the holder side of the refusal above; its earlier bare-symbol attempt is retained as an `INVALID_INPUT` refusal. **Human approval remains NOT_RUN.**
- **M8 rehearsal 3:** S5 agent half retained: no approving tool, and an injected `approved: true` got `INVALID_INPUT`.
### A46 — Five-participant capacity
- **Inputs:** five participants, five worktrees, one room, repeated saves for 15 minutes.
- **Expected:** lightweight feedback p95 ≤ 3 s after a stable save; queue delay ≤ 5 s with an idle runner; small profile ≤ 60 s; context resolution p95 ≤ 1 s; output-lease wait p95 recorded; no lost events; hardware recorded. Targets are measured, not claimed.
- **Evidence:** measurement table with cold/warm cases and machine description.
- **NOT_RUN when:** Docker unavailable; fewer than five worktrees.

- **M8 (`79432ee`), after review 27:** the awake-host check no longer counts `Wake Requests` — only an event column that is exactly Sleep, DarkWake or Wake — which removes a false refusal; the `8740312` run below had no transition of any kind and remains the accepted measurement, not rerun.
- **M8 (`8740312`), after review 26: PASSES on an awake host and a fresh database.** `cc_a46_full_20260922191717`, lid open, on AC, **no power transition** in the macOS power log over the workload or the attempt. 901.82 s, 349 saves attempted and admitted, 227 addressed events all delivered by message id, 351 of 351 attempts measured, drain converged for all five, `lost`/`unreached`/`misses`/post-processing all zero. Warm p95: feedback **558 ms** (≤ 3 s), queue **38 ms** (≤ 5 s), execution **874 ms** (≤ 60 s), context **31 ms** (≤ 1 s). Lease: **38 windows, each with the measured child's own `firstAttemptBusy: true`**, lock wait p95 **357.3 ms**; every child exit 0, outcome `written`. The HTTP client this run drives now holds one deadline across the whole response. Evidence retained under `.cocurrent-local/review-evidence/m8-review26-8740312/copy-1/`.
- **M8 (`23756cd`), after review 25: PASSES, with contention observed at the lock by the measured actor.** 901.24 s, 346 saves attempted and admitted, 225 addressed events all delivered by message id, 348 of 348 attempts measured, drain converged for all five, `lost`/`unreached`/`misses`/post-processing all zero. Warm p95: feedback **569 ms** (≤ 3 s), queue **39 ms** (≤ 5 s), execution **843 ms** (≤ 60 s), context **34 ms** (≤ 1 s). Lease: **38 windows, each with the measured child's own `firstAttemptBusy: true`** from its first real `BEGIN IMMEDIATE`, lock wait p95 **351.8 ms**, reported separately from acquisition-call elapsed time, the imposed hold and release latency; every child exit 0, outcome `written`. An earlier full run at `565e64d` FAILED and stays a failure. *Corrected in review 26:* the host was in clamshell and maintenance sleep from about three minutes into the workload until after the test's timeout, with brief dark wakes in which ticks 80-84 ran (macOS power log). The attempt is invalid as a continuous-load measurement; it is not evidence of an application deadlock, and its database rows no longer exist. The harness bounds every child it waits for and journals ticks, lease windows, hook timeouts and the workload's end as they happen. Evidence retained under `.cocurrent-local/review-evidence/m8-review25-23756cd/copy-1/`.
- **M8 (`2f8f13e`), after review 24 — lease series QUALIFIED:** its 34 samples are acquisition-call elapsed times, setup included, not proven lock waits. Its other results stand. 900.18 s, 312 saves attempted and admitted, 203 addressed events all delivered by message id, 314 of 314 attempts measured, drain converged for all five, `lost`/`unreached`/`misses`/post-processing all zero. Warm p95: feedback **694 ms** (≤ 3 s), queue **38 ms** (≤ 5 s), execution **833 ms** (≤ 60 s), context **34 ms** (≤ 1 s). Lease: **34 samples, each proven by the child's own `leaseWaitMs`** reported from its own `acquireLease` call — p95 **267 ms** against a ~252 ms imposed hold, release → acquisition p95 17.4 ms reported separately, every child exit 0 with outcome `written`, none unproven.
- **M8 (`bbbe369`), after review 23: its "34 proven measurement-child contentions" is WITHDRAWN** — the proof was borrowed from a different child's `busy`. Its latency and delivery figures stand: Contention is now proven per sample rather than inferred from elapsed time: 900.25 s, 308 saves attempted and admitted, 199 addressed events all delivered by message id, 310 of 310 attempts measured, drain converged for all five sessions, `lost`/`unreached`/`misses`/post-processing all zero. Warm p95: feedback **739 ms** (≤ 3 s), queue **35 ms** (≤ 5 s), execution **654 ms** (≤ 60 s), context **32 ms** (≤ 1 s). Lease: **34 samples, each with its own `busy` proof**, attempt → acquisition p95 **304 ms**, with the imposed hold (~2.66 s) and release → acquisition (~27-40 ms) reported separately; zero unproven windows. The 38 "contended" samples of the earlier run are **withdrawn**, because that harness could not tell a waiting child from one that had not attempted the lock; its latency figures stand.
- **M8 (`70da3ce`): PASSED**, on the harness corrected after review 22 (`apps/server/test/collab-m8-capacity.capacity.ts`, its own `test:capacity` project and its own disposable database). The earlier run at `a2d99dd` is kept as historical evidence, but it proved less than it claimed: its workload addressed nobody, so its lost-event check was a claim about an empty set; it regexed serialized hook JSON instead of decoding `hookSpecificOutput.additionalContext`; its "lease wait" was the slower hook process's whole lifetime; a save was attributed to the next accepted event; and misses, post-processing errors and undispatched attempts were recorded but never asserted.
  **This run:** darwin 27.0.0, arm64, 15 cores, 24 GiB; 900.3 s; 344 saves attempted and admitted; 160 built hook processes; 223 participant-addressed events created; 346 candidates prepared. Warm p95: feedback **559 ms** (≤ 3 s), idle-runner queue **37 ms** (≤ 5 s), small-profile execution **666 ms** (≤ 60 s), context resolution **32 ms** (≤ 1 s). Output-lease wait, measured between observed boundaries (this process holds the lease, a real delivery process is proven still blocked, the interval runs from release to that process's own `lease-acquired` checkpoint): p50 14 ms, **p95 107 ms**, max 200 ms over 38 contended measurements, reported and not thresholded; the documented busy fallback is exercised once. Cold: first save 547 ms, first execution 644 ms.
  **Honesty:** every addressed message reached its addressee, compared by message id (45/44/45/44/45 expected, all received). Under load each session held 26-27 of them; after the writes stopped every session drained to the room's head (1,282 events, 15-16 iterations, no stall), and that split is recorded rather than averaged away. `lost` 0, `unreached` 0, `misses` 0, post-processing errors 0; every prepared attempt reached a stored outcome (346 measured, 0 pending, 0 undispatched, 0 unexplained; 344 `failed`, which is this workload's content, and 2 `cancelled`). **Mutation controls:** a parser that does not decode, and a server that never selects a session's addressed events, each turn the run red.
  **Not proven here:** anything about a model's own reading, or numbers on other hardware.

### A47 — Install, doctor and clean clone
- **Inputs:** a fresh clone at the release SHA; build; `pair`, `install` (Claude and Codex variants), `companion`, `doctor`.
- **Expected:** workspace-scoped files only, backups beside modified files, no global configuration written, doctor names each missing prerequisite (companion absent, Docker down, project untrusted, lead not appointed) and redacts secrets.
- **Evidence:** file inventory before/after, doctor output.
- **NOT_RUN when:** never for the file checks.

- **M8 (`cc897e2`), superseded by the review-22 rerun recorded below: PASSED for the file and report checks** (`scripts/m8/a47-clean-clone.mjs`, **40 checks, 0 failures**, on a fresh clone at that SHA). A fresh clone at an exact SHA, its own dependencies and build, a LABELLED FIXTURE server started from that clone, an isolated HOME and test-owned credentials. Proven: `doctor` names the missing pairing before anything exists and writes nothing; a real device pairing, approved by the fixture member through the browser routes, completes; both installers succeed and a repeat install rewrites no installed file; an unrelated Claude hook, an unrelated permission, an unrelated MCP server, an unrelated Codex table and an unrelated Codex trust entry all survive; a timestamped backup sits beside each modified file and holds the file as it was; `doctor` then reports both installs, the reachable server, the missing room, the untrusted Codex project and the room's own missing setup, and redacts the credential; the companion refuses a room with no epoch or baseline and says so; the stored credential is `600`; every CLI process ran with HOME inside the harness directory, and no Cocurrent content appeared in any of the operator's real client files (`~/.claude/settings.json`, `~/.claude/settings.local.json`, `~/.claude.json`, `~/.claude/skills`, `~/.codex/config.toml`, `~/.codex/hooks.json`, `~/.mcp.json`). Their unrelated byte changes are recorded rather than asserted: the operator's own client session rewrites `~/.claude.json` while the harness runs, so byte equality there is not attributable (this run recorded 0 such changes). **Not proven here:** that a real Codex session loads those hooks (that is A43, NOT_RUN).
- **M8 (`8740312`), after review 26: PASSES.** 72 checks, 0 failures on a fresh clone; under doctor's stricter quoting rules (an unterminated quote, or a backslash POSIX keeps, is no longer read as the installer's command) both genuine installations are still seen.
- **M8 (`2f8f13e`), after review 24: PASSES, and each run keeps its own report.** Run twice against one output root: 72/72 into `run-1`, then 72/72 into `run-2`, two distinct `a47-evidence.json` files each naming its own run directory and the source SHA, the generated fixture server placed per run, and the first run's report, script and private home untouched.
- **M8 (`bbbe369`), after review 23: PASSED, but its report was still shared across runs.** 72 checks, 0 failures on a fresh clone; run twice against one output directory, the second run took `run-2` and left `run-1`'s sentinel and its whole private home intact. Each run allocates its own writable directory, an explicit `--run-dir` must be absent or empty, and an occupied one is refused before any write; the clone stays the one reusable input. Four offline tests cover the allocator. Doctor's stricter installation checks are exercised by the same run.
- **M8 (`1b51ff6`), after review 22: PASSED with a positive path** (`scripts/m8/a47-clean-clone.mjs`, **72 checks, 0 failures**, fresh clone at that SHA, own dependencies and build, isolated `HOME`/`CODEX_HOME`, test-owned credentials, own disposable database). The earlier version accepted either a companion start or any refusal, and any companion health, so it never showed an installation working. Now: **CASE R** requires the built companion to refuse an unpinned room with exactly "the room pins no epoch and baseline", never to report itself started, and doctor to read `room OK` / `room setup MISSING` / `companion MISSING`; **CASE V** pins the same room to the workspace's own baseline and the approved profile, declares an intent through the real `define`, and requires the built companion to start, heartbeat and have a save admitted — sequence 3, whose stored manifest holds the sha256 of exactly those bytes and whose `manifest_hash` equals the companion's — with doctor reading `companion OK`, and after the companion stops a further save is not admitted (2 → 2). Five `doctor` invocations are each bracketed by a workspace and private-home inventory and write nothing. Backups are checked per file by content: exactly one beside each pre-existing file holding its bytes from before, none for a file the installer created, one more per installed file on a repeat install, and no installed file added, removed or rewritten by it. **Not proven here:** a verification verdict (this fixture server wires no runner, and `room setup` says so), that a real Codex session loads the hooks (A43, NOT_RUN), or that the fixture join policy is production policy (HD-B).

### A48 — No leakage
- **Inputs:** grep a full `pg_dump`, server logs, companion logs, event payloads, activity rows and session files after A01-A39 for fixture source bodies, credentials, pairing secrets, prompt text and absolute home paths.
- **Expected:** zero matches outside the blob store and the intended message bodies; MCP stdout carries only protocol frames.
- **Evidence:** grep commands and counts (with a planted positive control proving the grep can find a match).
- **NOT_RUN when:** never.
- **M8 (`67581fe`), after review 23: PASSES with field-level precision.** The reviewer's three copies inside otherwise allowed records - the message body in the legitimate replay row's `response.review_debug`, the source body in that snapshot's `manifest.review_debug`, and the home path in an unrelated private file - all pass the audit no longer. Dump hits name the JSON field (`collab_request_ledger.response$.message.body#<row>`), the replay row is identified by the answer it stores rather than by containing the canary, a source body is allowed only at its own content address and nowhere in the database, and a home path only in the three private files that record it. **Ten negative controls, one unexpected hit each.**
- **M8 (`282f5d6`), CORRECTED after review 22 (`de3f674`): PASSED.** The previous run proved nothing about a delivery: the hook ran under `spawnSync` while this process held the fixture server, so its own request could not be answered, SessionStart failed open with exit 0 and no output, and the audit searched for a message no session had received. The hook now runs asynchronously, its envelope is parsed, the addressed message must sit in `hookSpecificOutput.additionalContext`, and `collab_session_outputs` must show a full delivery whose cursor passed that message's sequence. The allowlist no longer exempts a whole log, table or directory: a dump hit names its table, column and the row's own primary key, a stream hit names the JSON field, a file hit names the file. Surfaces are nine, hook stdout, hook stderr and bridge stderr included. A test-owned pairing poll secret is audited beside the device credential, and the credential is proven to exist exactly once. Observed: the message body in `collab_messages.body#<id>`, in the ledger's exact replay copy of the send, in the addressee's own hook envelope and in its own bridge answer; the source body in the blob store and in this room's snapshot row; the home path only in the private session files; **the prompt and the pairing secret nowhere at all**. Seven negative controls plant a copy where it does not belong - the reviewer's own companion-log mutation, a second message row, an unrelated activity detail, and prompt, credential, pairing-secret and home-path copies in the server log - and the same audit rejects each with exactly one unexpected hit. Mutation controls: restoring `spawnSync`, and pointing the hook at an empty pilot home, both fail on the envelope assertion.
