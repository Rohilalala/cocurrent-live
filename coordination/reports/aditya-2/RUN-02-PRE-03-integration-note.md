# Runner integration readiness — wiring steps tied to actual exports

From aditya-2 (`apps/runner`). Preparatory analysis, **not** an implementation claim and not a
schema proposal. Every step is marked with what exists today and what is missing.

Exports that exist right now, verified by importing each module:

| Module | Exports |
|---|---|
| `apps/runner/src/process-supervisor.ts` | `runProcess`, `SupervisorUsageError`, `MAX_TIMER_MS`, `PLATFORM_INJECTED_ENV_KEYS` |
| `apps/runner/src/trusted-inventory.ts` | `verifyTrustedInventory`, `isSafeInventoryPath`, `InventoryUsageError` |
| `apps/runner/proof/assembly.mjs` | `createPrivateStore`, `importBaseline`, `pinRunnerContext`, `readRunnerContext`, `writeSnapshotCommit`, `assemble`, `treeEntries`, `readAssembled`, `listTree`, `validateSnapshot`, `validatePath`, `comparePathsByCodePoint`, `AdmissionError` |
| `apps/runner/proof/candidate.mjs` | `candidateIdentity`, `manifestHash`, `canonicalJson`, `sha256Hex` |

## Stage 1 — server-resolved job, profile and attempt · **MISSING**

Nothing in the runner may decide its own baseline, participant set or profile. A server-created
resolved job must pin project, epoch and baseline B, spec revision, one selected immutable snapshot
per session, the approved check profile and its digest, the runner image reference and the policy
version, resolving each selected hash to a persisted record and refusing duplicate, missing or
inconsistent participants.

**Exists:** `pinRunnerContext` / `readRunnerContext` already hold a runner-controlled
`{projectId, epochId, baseCommit}` inside the private store, and `writeSnapshotCommit` refuses
`baseline_mismatch`, `project_mismatch`, `epoch_mismatch` and `no_runner_context` before any write.
That is the *consumer* half of the boundary, working today against a locally pinned context.

**Missing:** the producer. There is no job type, no attempt identity and no persistence. `RunnerJob`
and attempt remain internal coordination decisions, not accepted source. `candidateIdentity` is still
**provisional**: it sorts bare hashes while `docs/VERIFICATION.md` specifies session-ID order, and the
pre-image and golden fixture are Coordinator 1's to publish. Blocks stages 6–7 only.

## Stage 2 — private assembly path vs the path mounted in the container · **PARTIAL**

**Exists:** assembly produces a tree entirely inside a private bare store, with participant HEAD,
refs, private index and working files proven unchanged, and code-point path ordering, exact filename
bytes, modes and deletion semantics all covered.

**Missing:** materialising that tree to a host directory for mounting. `assemble` returns a tree/commit
id; nothing writes a working copy. These are **two stages of one pipeline, not two fixture formats** —
the host assembly path and the in-container mount path address the same bytes. The harness takes *a
directory visible to its own process*, so the only requirement is that the mount presents the same
relative layout; no separate fixture shape is needed or wanted.

## Stage 3 — separate read-only trusted tree with preserved imports · **PARTIAL**

The trusted tree must be mounted **read-only and separately from the candidate**, never inside the
candidate root. Its relative layout is load-bearing: `fixtures/trusted-check/harness/run-check.mjs`
imports `../../account/contract.ts` and `../../account/scenario.ts`, so
`fixtures/trusted-check/harness/` and `fixtures/account/` must keep their relative positions. A
flattened tree breaks the harness — asserted by test.

**Exists:** the three-file inventory with full digests, recorded with its source commit, and a test
proving a flattened layout fails. **Missing:** the mount itself, and read-only enforcement, which is
a container property this host primitive cannot provide.

## Stage 4 — per-file verification before execution · **EXISTS (host only)**

`verifyTrustedInventory(root, inventory)` returns `verified`, `matched`, per-file `observations` and
`bytesHashed`, refusing unsafe paths, duplicates, malformed digests, symlinked entries or
intermediate components, non-regular files and links escaping the root.

**Limit to carry forward:** it observes one moment. A pre/post pair detects a change *between* the two
observations; it is not a lock and not proof against transient tampering inside either window.
Read-only or immutable mounting supplies that boundary, and this helper must not be described as
supplying it. **Do not** use these per-file digests as an aggregate `fixtureDigest` — that pre-image is
undecided, and per-file digests are not the rollup.

## Stage 5 — bounded execution via the supervisor · **EXISTS (host only)**

`runProcess({ executable, argv, cwd, env, timeoutMs, graceMs, pipeSettleMs, cleanupConfirmMs,
maxOutputBytes, signal })` with an absolute executable, argv array, `shell: false`, an explicit
environment, an owned POSIX process group, SIGTERM→grace→SIGKILL with bounded confirmation, and
settlement bounded independently of stdio close.

**Limits, stated not implied.** This is **not a sandbox and not candidate isolation.** A process that
escapes the owned group is never signalled and never claimed contained. When it later launches the
Docker CLI, **killing that CLI is not cancelling a container** — container cancellation needs the
Docker API or `docker stop`/`kill` against the container id, which is unimplemented. Only controlled
trusted synthetic programs have been run; **no arbitrary candidate code has ever been executed on the
host**, and none should be.

## Stage 6 — measured output, exit, signal and termination · **EXISTS as facts, unmapped**

`ProcessResult` carries `started`, `exitCode`, `signal`, `durationMs`, `terminationReason`,
`output { stdout, stderr, retainedBytes, observedBytes, truncated, pipesSettled }`,
`cleanup { groupSignalled, escalatedToKill, confirmedGone, failed, confirmMs, detail }`, `pid` and
`leaderExited`.

**Missing and deliberately so:** `TerminationReason` is local process lifecycle only and must **never**
be mapped onto candidate `passed/failed/incomplete/superseded`. A process exiting 0 has satisfied no
acceptance criterion; a process killed for flooding is not a failed check. When output is incomplete,
`pipesSettled: false` must reach the evidence rather than be dropped. Mapping to `Finding` is
Priyanshu's.

## Stage 7 — evidence ingestion with identity and current-attempt checks · **MISSING**

Evidence must be bound to exact candidate identity, snapshot set, spec revision, profile digest,
image identity, policy version and attempt, and a result must be refused as current when a newer
snapshot supersedes it.

**Missing entirely:** no attempt identity, no persistence, no supersession logic, no freshness gate
(G12), no excluded-participant visibility (G13).

**Provenance rule:** the harness's own trusted stdout line and exit code are the result channel.
**Candidate stdout and candidate-written files are not trusted provenance** — the accepted fixtures
include a candidate that writes a fake `claimed-result.json` precisely to make that point.

## Image identity · **UNRESOLVED, do not assume**

From the earlier read-only preflight, not repeated here: on the observed containerd-backed daemon,
`docker image inspect .Id` returned an **OCI image index** digest — not universally a config digest,
and not a per-platform manifest. Per-platform resolution must stay **explicit**
(`docker image inspect --platform <os/arch>` resolved a different digest offline). No image was pulled,
built or run, and none may be. The approved profile's `runnerImageDigest` is still a placeholder and
the whole-tree `fixtureDigest` pre-image is undecided; both are Coordinator 1's.

## Concrete next steps, smallest first

1. Materialise an assembled tree to a host directory, byte-for-byte, with a preservation test. Needs
   nothing shared.
2. Define a runner-internal resolved-job type consumed by `pinRunnerContext`, still with no wire
   schema. Needs nothing shared.
3. Container stage: mount candidate and trusted tree separately, trusted read-only, verify the
   inventory **inside** the container before execution, and run the harness through a container
   invocation rather than a host one. Needs an image decision and a Docker dispatch.
4. Evidence ingestion and freshness. Needs the job/attempt decision and Priyanshu's `Finding` boundary.

Nothing above claims deployed end-to-end success. No Docker preflight was repeated, no image pulled,
built or run, no candidate executed on the host and no substitute sandbox created.
