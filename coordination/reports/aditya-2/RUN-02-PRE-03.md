# aditya-2 — final unattended continuation, phases 1–3 — READY_FOR_REVIEW

**Scope: `PREPARATORY_PROCESS_PRIMITIVE_AND_INTEGRITY_ONLY`.** Not RUN-02 acceptance, not container
work, not shared adoption. Ticket is `RUN-02` because AgentReport permits only existing IDs.

| | SHA |
|---|---|
| Original foundation (`baseCommit`) | `c525557a59b91c36652052776110afe033afdf37` |
| Starting HEAD for this assignment | `78c4c9201b88389f89c77b6bbb13b83857720e13` |
| Phase 1 implementation | `d370543bb3452190cf829c7ee06cd3329025b4e3` |
| **Phase 2 implementation (final tested source)** | **`c249955d07647139833adaeefa1c524dd36995a2`** |

Report-only commit follows and touches no runner source. Preserved untouched: accepted assembly
`da24543f0bc3a350efa448dc16b1ce1b882f0fa5` and its mode/byte/preservation guarantees, and
RUN-01-01…05, RUN-02-PRE-01 and RUN-02-PRE-02.

## Phase 1 — supervisor correction closed, one real defect found

Audited the final implementation against the FIX-01 specification rather than re-running suites for
activity. **Audited and found already correct, so deliberately unchanged:** bounded settlement with
accurate `pipesSettled`, abort-before-spawn launching nothing, output overflow, timer range
validation, and a later independent invocation surviving earlier timers.

**One reproducible defect found and fixed.** When a leader exited **normally** but left a same-group
descendant alive, no shutdown signal had been sent during the run, so post-settlement cleanup went
straight to `SIGKILL`. The descendant got no chance to clean up, and `escalatedToKill` was reported
`true` although no `SIGTERM` had ever been sent — a misdescription. Leftover cleanup now sends
`SIGTERM`, waits a bounded grace that exits early once the group is gone, then escalates only if the
group is still present. `escalatedToKill` now means a `SIGKILL` that actually followed a `SIGTERM`.

Reproduced before the fix: descendant received no SIGTERM, `escalatedToKill=true`.
After: SIGTERM marker written, `escalatedToKill=false`, `confirmedGone=true`.

**Fixing it exposed a second problem in my own existing test.** The TERM-resistant fixture installed
its handler inline while the leader exited immediately, so `SIGTERM` usually arrived before the
handler existed and the default action killed it. That test passed only because the old code escalated
*unconditionally* — it had stopped exercising escalation at all. The descendant now declares readiness,
the leader waits for it, and the test asserts that precondition. Also corrected a `confirmMs === 0`
assertion: `confirmMs` is a real hrtime measurement, so it is small rather than zero.

Escaped processes remain outside the owned-group guarantee: never signalled, never claimed contained.
Termination facts stay separate from semantic check failure. This is not a sandbox.

## Phase 2 — trusted-file inventory verification

`apps/runner/src/trusted-inventory.ts`, Node builtins only.

```ts
verifyTrustedInventory(root: string, inventory: readonly { path, sha256 }[]): InventoryVerification
isSafeInventoryPath(candidate: unknown): candidate is string
class InventoryUsageError { code }
```

Returns `{ verified, root, matched, observations, bytesHashed }`; each observation carries
`{ path, problem, expected, actual, detail }` with `problem` one of `invalid_path`, `duplicate_path`,
`invalid_digest`, `missing`, `not_regular_file`, `symlink`, `symlink_in_path`, `escapes_root`,
`digest_mismatch`, `unreadable`. A bad **entry** is an observation; a bad **root** throws, because the
question cannot be asked at all.

Raw bytes, never normalized text. Refuses empty, absolute, parent-traversing, NUL-bearing,
backslash-bearing and drive-qualified paths, duplicate inventory paths and malformed digests.
Backslash is refused rather than treated as a separator: a path meaning one thing on POSIX and another
on Windows cannot be compared byte-for-byte. Every path component is `lstat`ed, so a symlinked
intermediate directory is refused rather than followed; a symlinked entry is refused even when its
target holds the right bytes; a link out of the root is refused **before** its bytes are read. Files
are opened `O_NOFOLLOW` and hashed from that descriptor. Regular files only.

**Atomicity limit, documented in source, guide and a dedicated test:** a verification observes one
moment. A pre/post pair detects a change *between* the two observations. It is **not a lock** and not
proof against transient tampering inside either window; immutable or read-only storage supplies that
boundary later.

**Explicitly not:** an aggregate `fixtureDigest` pre-image (undecided shared contract — per-file
digests are not the rollup), image identity, provenance, authorization, a wire schema or an execution
engine. No public schema, manifest or lockfile changed; no provisional shared branch borrowed.

### Trusted source provenance

Priyanshu's accepted implementation `b151386125eb5c4b2a99a0dd05b659d653040fcd`, read **read-only** out
of Git without merging or checking out. Full digests recomputed from the raw bytes at that commit and
cross-checked against `packages/analysis/fixtures/trusted-check/index.json` — not transcribed from a
truncated report value:

| Path (under `packages/analysis`) | SHA-256 |
|---|---|
| `fixtures/trusted-check/harness/run-check.mjs` | `2520efbe3efad00c9c67aa20335b40b020f301a70b262b7c1b4695960eb183c1` |
| `fixtures/account/contract.ts` | `112e396dbad9a7eec83545c0cad49ba17e8c13cd5611c5c5452bb6b258aa0e57` |
| `fixtures/account/scenario.ts` | `e839c40fff1266aa8ae38abebbaea46119d00467244f0a4638b2e8dc50d4637c` |

`apps/runner/src/fixtures/trusted-inventory-source.json` records commit, owner, index path and the
layout note, and is explicitly a **copied test expectation kept separate from production approval**. A
test re-derives every digest from the source commit, so the copy fails loudly if it ever drifts, and
another asserts the harness really does import `../../account/...`.

### Controls exercised

Untouched inventory verifies; a single appended byte is caught per file while the other two still
match, and restoration clears it; a missing file reports `missing`, not a mismatch; a **flattened**
layout fails because the relative layout is load-bearing; binary, NUL, multibyte, astral and empty
content verify exactly; a line-ending change is a mismatch; a mode-only change is not; every unsafe
path shape, malformed digest, duplicate identity, symlinked entry, symlinked intermediate directory,
root-escaping symlink and directory-declared-as-file is refused; root-level usage errors throw; and a
pre/post pair records what it does and does not prove. Synthetic trees only, fresh scratch
directories, no unrelated file read, participant data untouched, nothing executed.

## Phase 3 — integration readiness

Full note: `RUN-02-PRE-03-integration-note.md`, tied to verified module exports.

| Stage | State |
|---|---|
| 1 server-resolved job / profile / attempt | **missing** producer; consumer half exists via pinned context |
| 2 private assembly path vs container mount path | **partial** — assembly exists; materialising a host directory does not. Two stages of one pipeline, **not** two fixture formats |
| 3 separate read-only trusted tree, imports preserved | **partial** — inventory and layout test exist; the mount and read-only enforcement do not |
| 4 per-file verification | **exists**, host only, with the atomicity limit |
| 5 bounded execution | **exists**, host only, trusted synthetic programs only |
| 6 measured output / exit / signal / termination | **exists as facts**, deliberately unmapped to candidate outcomes |
| 7 evidence ingestion, identity, current-attempt | **missing** entirely |

Recorded: the harness takes a directory visible to its own process; candidate stdout and
candidate-written files are **not** trusted provenance; image `.Id` is not universally a config digest —
the observed containerd-backed daemon returned an OCI index and platform resolution stays explicit.

## Commands and exits

Node **v24.20.0** (`/Users/adityarohilla/.nvm/versions/node/v24.20.0/bin/node`), git 2.50.1
(Apple Git-155), Python 3.14.7 / jsonschema 4.26.0 from this worktree's `.venv-planning`. Isolated
`TMPDIR`, offline, no installs. Full suite run once after the final source change.

| Command | Exit | Result |
|---|---|---|
| `apps/runner/proof/run-proof.sh .venv-planning/bin/python` | 0 | **164/164** (143 retained + 3 phase-1 + 18 phase-2); parity 39/38 |
| `node --test apps/runner/src/supervisor-lifecycle.test.mjs` | 0 | 16/16 |
| `node --test apps/runner/src/trusted-inventory.test.mjs` | 0 | 18/18 |
| `node --test apps/runner/src/process-supervisor.test.mjs` | 0 | 15/15 retained |
| `python3 scripts/validate_pack.py` | 0 | passed |
| `python3 scripts/simulate_graph.py` | 0 | passed |
| `.venv-planning/bin/python scripts/validate_schemas.py` | 0 | passed |
| `git diff --check c525557… HEAD` | 0 | passed (repeated after the report commit) |
| `pnpm typecheck` / lint / build | — | **not_run** — no workspace, manifest, lockfile or tsconfig; shared adoption has not happened. **Type stripping is execution, not type checking**; no static check of either `.ts` module exists |
| Docker preflight, image pull/build/run, container isolation, candidate execution, native clients, end-to-end | — | **not_run** — none performed; no substitute sandbox created |

No failure count is inflated with missing-export assertions. Both new suites use namespace imports
where they touch new exports, so API-shape differences are distinguishable from observed behaviour.

## Remaining limits and blockers

Container execution and isolation; approved-check execution inside a container; the trusted-harness
invocation; image identity and the undecided `fixtureDigest` pre-image; the candidate identity
pre-image and golden fixture (`candidateIdentity` remains **provisional**, sorting bare hashes while
the doc specifies session-ID order); attempt identity, persistence, freshness (G12) and excluded
participants (G13); queueing, concurrency and retries; adapting the assembly callers, which would
become an unrelated async migration; static typecheck once a workspace is accepted.

Unresolved shared decisions block only their dependent stages; every phase above proceeded without
them. Nothing was imported, no shared branch borrowed, foundation preserved.

## Status

New work is **READY_FOR_REVIEW**. Stopping here — no polling, no recurring task, no message to any
other agent. New self-checks are not coordinator acceptance.
