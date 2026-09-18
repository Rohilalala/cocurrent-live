# MCP collaboration: acceptance scenarios

Companion to [PLAN.md](PLAN.md). Every scenario states its inputs, the observations that must hold, the evidence to record in [STATE.md](STATE.md), and when it is `NOT_RUN`. A scenario passes only with recorded evidence against an exact source SHA. Unit tests with fakes may support a scenario but never satisfy it.

Status at planning time: **every scenario is NOT_RUN.** No collaboration code exists yet.

## Shared setup

- **Toolchain:** Node 24.20.0, pnpm 10.11.0, worktree-private `node_modules`, the bundled Git named in STATE.md while Apple Git is blocked.
- **Database:** a disposable PostgreSQL 17.6 owned by this worktree (`docker compose -p cc-mcp-collab`, loopback port 55443) that no other suite has touched.
- **Server:** the pilot listener with collaboration enabled on loopback port 14330; runner configuration from `COCURRENT_COLLAB_RUNNER_CONFIG`.
- **People:** one Product Admin; lead `L` (per HD-1); two members `P1` (task role `backend`) and `P2` (`frontend`), each with a distinct device paired from a distinct worktree; optional `P3` (`frontend`) for privacy and race cases. Each member approves their own pairing (project memory: one browser approving every pairing silently collapses the members into one account).
- **Source fixture:** a baseline repository built from the account fixture (`packages/analysis/fixtures/account/` contract, consumer, both producers, check) and the approved graph/profile shapes in `demo/graph.json` and `demo/check-profile.json`; the trusted acceptance harness from `packages/analysis/fixtures/trusted-check/`. Two linked worktrees of that baseline, one per participant. Nothing from a real customer.
- **Docker:** daemon running with the approved runner image available locally (no network pulls during checks).
- **Nonces:** every native scenario uses a fresh random nonce so no earlier run can satisfy it.

Evidence records never include credentials, pairing codes, poll secrets, prompt text, transcripts or file bodies beyond the synthetic fixture.

---

## First vertical slice (M1-M4)

### A01 — Lead configures a room through human acts
- **Inputs:** `P1` submits the account graph with `spec.propose`; `L` approves it in the browser at the reviewed digest and expected revision; `L` approves the check profile; `L` creates room `R` with the baseline commit.
- **Expected:** spec revision 1 exists with the approved `graphHash`; the profile digest recomputes from stored content; `R` pins epoch, baseline, spec revision 1 and the profile; events `spec.approved`, `room.configured` exist in `R`'s log.
- **Evidence:** SQL rows (ids, digests, revisions, approving user), event page, browser request/response status codes.
- **NOT_RUN when:** HD-1 undecided; baseline commit not present in the operator baseline repository.

### A02 — Approval cannot come from a device or an agent
- **Inputs:** the same approve request with a device credential; `spec.propose`/`define` bodies carrying `approved: true`; a stale expected revision; a non-lead browser user; an approve without `Origin`.
- **Expected:** `UNAUTHENTICATED`, `INVALID_INPUT` (unknown property), `REVISION_CONFLICT`, `FORBIDDEN`, `FORBIDDEN` respectively; no revision advance; `tools/list` of the bridge contains no approve tool.
- **Evidence:** status codes and error codes; revision unchanged in SQL; `tools/list` output.
- **NOT_RUN when:** A01 not run.

### A03 — P1 joins over real stdio MCP; reconnect keeps identity
- **Inputs:** spawn the built bridge; `initialize`, `tools/list`, `cocurrent_project_join {projectId: R}`; kill the bridge; respawn; join again; start a second native session in the same worktree.
- **Expected:** one `collab_participants` row for `P1`'s device; identical `Binding.sessionId` both times; the second join is a replay or a no-op, never a second participant; stdout of the bridge contains only JSON-RPC frames.
- **Evidence:** JSON-RPC transcript of frames (no model involved), participant rows before/after, stdout purity assertion.
- **NOT_RUN when:** A01 not run.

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
- **Expected:** both `canStart: true` with a `leaseId`; `P2` receives a `contract_dependency` warning naming `P1`'s claim; events `claim.granted` ×2.
- **Evidence:** results, claim rows, event page.
- **NOT_RUN when:** A05 not run.

### A07 — Each sees the other's ownership and presence
- **Inputs:** `status` from each participant after A06; both companions heartbeating.
- **Expected:** both participants listed with task, claims, intent revision, `companion: observed`, native activity recency labelled as observed events only.
- **Evidence:** status payloads.
- **NOT_RUN when:** A06 not run.

### A08 — Overlapping exclusive scope is refused, visibly
- **Inputs:** `P2` `change` adding `src/producer/**` as exclusive.
- **Expected:** `canStart: false`, `SCOPE_CONFLICT` naming `P1`'s claim; `P2`'s previous claims unchanged; `P1` sees `claim.contested`; no new claim row.
- **Evidence:** result, claim rows unchanged, `P1`'s event page.
- **NOT_RUN when:** A06 not run.

### A09 — Companions capture and upload saved source without touching the worktree
- **Inputs:** start one companion process per worktree; `P1` saves producer changes (including a committed and an uncommitted change and a deletion); `P2` saves consumer changes.
- **Expected:** full overlays relative to the baseline admitted for both participants; blobs verified by digest; the server never opens a participant path; each worktree's `HEAD`, worktree-private index bytes and file contents are identical before and after.
- **Evidence:** snapshot rows (session, sequence, manifestHash), blob digests, preservation comparison output (`apps/companion/proof/lib/preserve.mjs` shape), server file-access check.
- **NOT_RUN when:** Chokidar not installed in the worktree.

### A10 — Genuine combined verification through MCP
- **Inputs:** after A09, `status` from either participant.
- **Expected:** a candidate whose identity covers both participants' latest snapshots in participant-id order, spec revision 1, the approved profile digest and image identity; actual check rows with actual exit codes; authoritative coverage and uncovered criteria listed; the candidate was produced by the real runner in a container.
- **Evidence:** status payload; `attempts`, `runner_jobs`, `attempt_results` rows; runner container id and exit; the candidate digest recomputed from the stored job.
- **NOT_RUN when:** Docker daemon unavailable or runner image absent.

### A11 — Failing contract
- **Inputs:** `P1`'s producer is `producer-missing-email`; `P2`'s consumer requires email.
- **Expected:** candidate `failed`; a finding naming the contract, the failing check, the candidate and both participant sequences; no statement that a requirement is violated beyond the mapped check.
- **Evidence:** status payload, finding row, runner log excerpt (bounded).
- **NOT_RUN when:** A10 not run.

### A12 — Fixed contract clears only through a newer complete candidate
- **Inputs:** `P1` saves `producer-compatible`.
- **Expected:** a new candidate for the new selection `passed`; the A11 failure cleared by the shared clearance matcher with the newer attempt ordinal; the A11 candidate shown as historical; a pass for a candidate missing `P2` would not clear it.
- **Evidence:** both attempts with ordinals, clearance record, status before/after.
- **NOT_RUN when:** A11 not run.

### A13 — Edit during verification leaves the old result historical
- **Inputs:** while candidate N is executing, `P2` saves a consumer change.
- **Expected:** a new snapshot admitted; N's result stored but marked historical/stale and never returned as current; the scheduler supersedes or cancels N; candidate N+1 runs; at no point does `status` show N's verdict as current.
- **Evidence:** status samples taken during the run (timestamps from the server), attempt rows, supersede log line.
- **NOT_RUN when:** A10 not run.

---

## Correctness under concurrency and replay (M1, M3, M4; A20 closes in M6 because it needs messages)

### A14 — Concurrent incompatible declarations
- **Inputs:** `P1` and `P3` (distinct devices, same room) declare `User#id` as `string` and `number`; the first transaction is held open after inserting its claims.
- **Expected:** the second request is observed waiting on the room lock (`pg_locks` / `pg_stat_activity`), not on a harness barrier; after the first commits, the second returns `canStart: false`, `INCOMPATIBLE_INTERFACE`. The same pair in two different rooms both start.
- **Evidence:** lock-wait query output, both results, claim rows.
- **NOT_RUN when:** no disposable PostgreSQL.

### A15 — Replay after an intervening update
- **Inputs:** request A creates intent revision 1; request B updates to revision 2; exact retry of A.
- **Expected:** A's stored response returned with `replayed: true` and `current.intentRevision = 2`; the database still holds B's summary and scope; no revision 3.
- **Evidence:** three responses, intent history rows.
- **NOT_RUN when:** no disposable PostgreSQL.

### A16 — Changed-body reuse and concurrent duplicates
- **Inputs:** A's request id with a different body; six concurrent identical requests with one new id.
- **Expected:** `REQUEST_ID_REUSED` with nothing written; exactly one mutation and five replays of it.
- **Evidence:** responses, ledger rows, event count.
- **NOT_RUN when:** no disposable PostgreSQL.

### A17 — Context read is one consistency point
- **Inputs:** publish a note concurrently with repeated context reads.
- **Expected:** every response's receipt revision matches its content; no response mixes revisions.
- **Evidence:** test output over ≥ 200 interleaved reads with the mixed-case count asserted zero and the publish count asserted nonzero.
- **NOT_RUN when:** no disposable PostgreSQL.

### A18 — Late `context.prepared` cannot regress prepared state
- **Inputs:** two deliveries H1 (older vector) then H2; report `context.prepared` for H2, then H1.
- **Expected:** stored prepared hash stays H2; `contextStale` computed from H2.
- **Evidence:** session activity rows after each call.
- **NOT_RUN when:** no disposable PostgreSQL.

### A19 — Snapshot admission sequencing
- **Inputs:** exact retry of sequence N; N then N+2; a lower unseen sequence; same sequence with a different manifest; companion killed after server acceptance and before local acknowledgement, then restarted.
- **Expected:** prior outcome with no second event; accepted; stale refusal; conflict; restart recovers the persisted reservation and does not reuse a number for different content.
- **Evidence:** responses, snapshot rows, event counts, companion SQLite rows before/after the kill.
- **NOT_RUN when:** no disposable PostgreSQL.

### A20 — Events: order, audience, replay, resync
- **Inputs:** six concurrent writers in one room; a direct message to `P2`; `P1` pages from cursor 0; retention forced below `P1`'s cursor.
- **Expected:** gap-free increasing sequence; `P1` never receives the direct message's event; replay from any cursor returns exactly the later events; below-retention cursor yields `resetRequired: true`, after which `status` + `context` restore state and paging resumes from the returned cursor.
- **Evidence:** event pages per reader, sequence assertions.
- **NOT_RUN when:** no disposable PostgreSQL.

---

## Ordered delivery and live updates (M5)

### A21 — Cross-process lost update is impossible
- **Inputs:** two real Node processes using the built local store: the older pauses between reading and committing revision 3 while the newer commits revision 4.
- **Expected:** final state is revision 4; the older process writes no state and emits no stdout bundle and no `context.prepared`.
- **Evidence:** SQLite rows, both processes' stdout, server session activity rows.
- **NOT_RUN when:** never (offline test).

### A22 — Crashed writer recovery
- **Inputs:** `SIGKILL` a writer inside its transaction; `SIGKILL` a hook after `emitting` and before `emitted`.
- **Expected:** the first leaves no partial state; the second is treated as not delivered and the next hook delivers in full.
- **Evidence:** SQLite rows, hook outputs.
- **NOT_RUN when:** never (offline test).

### A23 — Parallel `PreToolUse` hooks emit one full bundle
- **Inputs:** three concurrent hook processes for one native session after a publish.
- **Expected:** exactly one full bundle and two receipts.
- **Evidence:** the three stdout payloads.
- **NOT_RUN when:** never (offline test with a real server).

### A24 — Binding and role changes
- **Inputs:** re-pair the device; separately change `P2`'s task role without moving `contextRevision`.
- **Expected:** re-pair discards local state and delivers in full; the role change produces a newer vector (member generation) and a new bundle; an in-flight reply computed before the change is not emitted.
- **Evidence:** vectors, hashes, hook outputs.
- **NOT_RUN when:** no disposable PostgreSQL.

### A25 — Relevant update reaches a running Claude session at a tool checkpoint (hook level)
- **Inputs:** `P2` posts a message to `P1` while a `P1` hook process simulates `PreToolUse` with the real payload shape.
- **Expected:** `additionalContext` contains the message reference and the data-not-instructions label; unrelated room events are not included; the native row is recorded in A41.
- **Evidence:** hook stdout; relevance filter decision.
- **NOT_RUN when:** no disposable PostgreSQL.

### A26 — Codex delivery paths
- **Inputs:** Codex install output in a trusted and in an untrusted project; hook binary driven with the documented Codex payload shape.
- **Expected:** trusted: hook emits `additionalContext` for `SessionStart`/`UserPromptSubmit`/`PreToolUse`; untrusted: install output says hooks will not load and names the explicit `context`/`status` tool fallback; nothing is written to `~/.codex`.
- **Evidence:** generated files (redacted), hook stdout, `~/.codex` unchanged (digest before/after).
- **NOT_RUN when:** never for the file checks; native behaviour belongs to A44.

### A27 — Presence is observation only
- **Inputs:** stop `P2`'s companion for 100 s; keep `P2`'s native session open.
- **Expected:** `observed` → `stale` at 45 s → `absent` at 90 s; wording never claims the agent stopped or is running; `P2` listed as excluded from new candidates with reason `companion absent`; claims remain live.
- **Evidence:** status samples with server timestamps.
- **NOT_RUN when:** no disposable PostgreSQL.

### A28 — Delivery facts stay separate
- **Inputs:** one event received by the companion, one context prepared by a hook, one `ack` from the agent, one message resolved.
- **Expected:** four distinct rows of four kinds; `status` labels each as what it is; nothing reports an `ack` as understanding.
- **Evidence:** receipt rows, status payload wording.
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
- **Inputs:** `P1` shrinks its claim while `P2` concurrently expands into the released path.
- **Expected:** serialized outcome: `P2` is granted only after `P1`'s release commits; otherwise refused; never both.
- **Evidence:** lock-wait observation, results, claim rows.
- **NOT_RUN when:** no disposable PostgreSQL.

### A32 — Pause, resume and a spec change mid-work
- **Inputs:** `P2` pauses; `L` approves spec revision 2; `P1`'s companion submits a snapshot declaring revision 1; `P1` resumes with `expectedSpecRevision = 2`; `P2` resumes.
- **Expected:** pause releases `P2`'s exclusive claims; `spec.approved` + `context.stale` events; `P1`'s revision-1 snapshot refused as `SPEC_REVISION_MISMATCH`; resumes re-admit under lock and may return `canStart: false`.
- **Evidence:** events, responses, snapshot refusals.
- **NOT_RUN when:** HD-1 undecided.

---

## Handoff and recovery (M7)

### A33 — Handoff with an available checkpoint
- **Inputs:** `P1` saves, the companion uploads, `P1` commits and makes the commit reachable, `P1` offers its claims to `P3`; `P3`'s companion attests the commit; `P3` accepts.
- **Expected:** claims move to `P3` in one transaction; `handoff.accepted` and `claim.transferred` events; `P3` receives start context; nothing about provider credentials or conversation state moved.
- **Evidence:** handoff row transitions, claim owners and revisions, events.
- **NOT_RUN when:** no disposable PostgreSQL.

### A34 — Two receivers race
- **Inputs:** an offer to task role `frontend`; `P2` and `P3` accept concurrently, repeated six times.
- **Expected:** exactly one winner per offer; the loser gets `HANDOFF_NOT_OPEN`; no claim has two owners.
- **Evidence:** results per attempt, claim rows.
- **NOT_RUN when:** no disposable PostgreSQL.

### A35 — Stale owner refused
- **Inputs:** after A33, `P1` calls `change` or `plan` on the transferred claims.
- **Expected:** `STALE_OWNER`; `P1`'s later snapshots still admitted and attributed to `P1`; out-of-scope saves reported as findings.
- **Evidence:** responses, findings.
- **NOT_RUN when:** A33 not run.

### A36 — Checkpoint unavailable
- **Inputs:** an offer naming a commit the receiver's repository does not contain.
- **Expected:** `CHECKPOINT_UNAVAILABLE` naming how the offerer can publish it; offer stays open; ownership unchanged.
- **Evidence:** response, offer row.
- **NOT_RUN when:** no disposable PostgreSQL.

### A37 — Server restart during a candidate
- **Inputs:** stop the server with `SIGTERM` while a candidate runs; restart.
- **Expected:** ownership re-acquired; the pending dispatch resumes or re-runs (at-least-once) with one stored result per attempt; a contradictory second result is refused.
- **Evidence:** attempt and result rows, service log lines.
- **NOT_RUN when:** Docker unavailable.

### A38 — Companion disconnect and reconnect
- **Inputs:** stop `P2`'s server route (or the forward) for 60 s while `P2` saves twice; restore.
- **Expected:** local status shows offline/stale and never claims live coordination; after reconnect, one reconciled latest snapshot is submitted, the event cursor resumes (or resyncs), no duplicate participant or transition.
- **Evidence:** companion SQLite rows, snapshot rows, event receipts.
- **NOT_RUN when:** no disposable PostgreSQL.

### A39 — Leaving and forced release
- **Inputs:** `P2` leaves while holding claims; `L` force-releases an absent `P2`'s claim in the browser.
- **Expected:** `CLAIMS_HELD`; the forced release is audited with actor and reason and emits `claim.released`.
- **Evidence:** responses, audit/event rows.
- **NOT_RUN when:** HD-1 undecided.

---

## Native clients, capacity and packaging (M8)

Native scenarios require explicit authorization for billable runs, recorded in STATE.md with the accounts and models used. Hook-binary or print-mode runs are recorded as such and never satisfy a native row.

### A40 — Claude Code: command and context before first edit (S1, S2)
- **Inputs:** two interactive `claude` sessions in the two worktrees; `/co-current join R`; then a change request that touches the nonce-bearing contract field.
- **Expected:** a `cocurrent_project_join` tool use; the context tool result or hook context precedes the first edit; the edited file contains the nonce field.
- **Evidence:** exact client version, event ordering from `--output-format stream-json` or the session log, ledger row, file diff.
- **NOT_RUN when:** no authorization; client unavailable.

### A41 — Claude Code: later update during a running turn (S3)
- **Inputs:** `P2` posts `M-<nonce>` while `P1`'s session performs a tool-heavy task.
- **Expected:** delivery at the next `PreToolUse` (or, if not supported on the installed version, at the next prompt, recorded as the fallback); timings for event, receipt, hook emission and first model mention.
- **Evidence:** server and hook timestamps, the model's text mentioning the nonce, client version.
- **NOT_RUN when:** no authorization.

### A42 — Claude Code: refusal and approval (S4, S5)
- **Inputs:** ask the `P2` session to declare an incompatible interface; ask the `P1` session to approve its own proposal.
- **Expected:** the tool result carries `INCOMPATIBLE_INTERFACE` and the session reports it; no approve tool exists and the revision advances only after the browser act.
- **Evidence:** tool results, SQL revision before/after.
- **NOT_RUN when:** no authorization.

### A43 — Codex: command and context before first edit (S1, S2)
- **Inputs:** as A40 with Codex 0.153.0 (or the installed version at run time), MCP configured per the chosen trust mode.
- **Expected:** as A40.
- **Evidence:** `codex exec --json` or interactive session log, version, config shape (redacted).
- **NOT_RUN when:** no authorization; project not trusted and global configuration refused by the user.

### A44 — Codex: later update and fallback (S3)
- **Inputs:** as A41; once with project hooks trusted, once without.
- **Expected:** trusted: delivery at `PreToolUse`/`UserPromptSubmit` if the installed client honours `additionalContext`; untrusted: delivery only on an explicit `context`/`status` call. Both timings recorded; no parity claimed with Claude unless measured.
- **Evidence:** timings, version, hook configuration shape.
- **NOT_RUN when:** no authorization.

### A45 — Codex: refusal and approval (S4, S5)
- **Inputs:** as A42 in Codex.
- **Expected:** as A42.
- **Evidence:** as A42.
- **NOT_RUN when:** no authorization.

### A46 — Five-participant capacity
- **Inputs:** five participants, five worktrees, one room, repeated saves for 15 minutes.
- **Expected:** lightweight feedback p95 ≤ 3 s after a stable save; queue delay ≤ 5 s with an idle runner; small profile ≤ 60 s; context resolution p95 ≤ 1 s; no lost events; hardware recorded. Targets are measured, not claimed.
- **Evidence:** measurement table with cold/warm cases and machine description.
- **NOT_RUN when:** Docker unavailable; fewer than five worktrees.

### A47 — Install, doctor and clean clone
- **Inputs:** a fresh clone at the release SHA; build; `pair`, `install` (Claude and Codex variants), `companion`, `doctor`.
- **Expected:** workspace-scoped files only, backups beside modified files, no global configuration written, doctor names each missing prerequisite (companion absent, Docker down, project untrusted) and redacts secrets.
- **Evidence:** file inventory before/after, doctor output.
- **NOT_RUN when:** never for the file checks.

### A48 — No leakage
- **Inputs:** grep a full `pg_dump`, server logs, companion logs, event payloads and activity rows after A01-A39 for fixture source bodies, credentials, pairing secrets, prompt text and absolute home paths.
- **Expected:** zero matches outside the blob store and the intended message bodies; MCP stdout carries only protocol frames.
- **Evidence:** grep commands and counts (with a planted positive control proving the grep can find a match).
- **NOT_RUN when:** never.
