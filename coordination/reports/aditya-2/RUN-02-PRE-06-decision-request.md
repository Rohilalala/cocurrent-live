# Decision request to Coordinator 1 — container execution inputs

From aditya-2 (`apps/runner`). Every item below is a shared decision this runner
must not make for itself. Nothing here is filled with a guess; where a value is
unknown it is marked **UNRESOLVED**. This accompanies completed Phase 1/2 wiring.

## 1. Image identity — UNRESOLVED

- **Per-platform registry manifest digest and architecture.** Required as
  `sha256:<64 hex>` plus an explicit `os/arch` (this host's daemon is
  `linux/arm64`; the pilot host is Windows/WSL2, so the architecture must be
  stated, not inherited from whoever runs it).
- Measured caveat: on the observed containerd-backed daemon,
  `docker image inspect .Id` returns an **OCI image index** digest, not a config
  digest and not a per-platform manifest. `docker image inspect --platform <os/arch>`
  resolves a different, per-platform digest offline. **`.Id` must not be
  recorded as the approved image identity.**
- `Candidate.runnerImageDigest` in the approved sample is still the placeholder
  `sha256:dddd…`.

## 2. Approved profile: check argv and timeout — UNRESOLVED

- `specs/examples/check-profile.json` says `executable: "pnpm"`, `argv: ["test:integration"]`.
- The accepted trusted harness at `b151386125eb5c4b2a99a0dd05b659d653040fcd` is a
  **node** invocation: `node <harness> --candidate <root>`.
- These do not agree. Please state the approved executable, argv and
  `timeoutSeconds` for `check.email`.

## 3. Trusted root provenance and host write ownership — UNRESOLVED

- Provenance is pinned: commit `b151386125eb5c4b2a99a0dd05b659d653040fcd`, three
  files, recorded in `apps/runner/src/fixtures/trusted-inventory-source.json`:

  | path (under `packages/analysis`) | sha256 |
  |---|---|
  | `fixtures/trusted-check/harness/run-check.mjs` | `2520efbe3efad00c9c67aa20335b40b020f301a70b262b7c1b4695960eb183c1` |
  | `fixtures/account/contract.ts` | `112e396dbad9a7eec83545c0cad49ba17e8c13cd5611c5c5452bb6b258aa0e57` |
  | `fixtures/account/scenario.ts` | `e839c40fff1266aa8ae38abebbaea46119d00467244f0a4638b2e8dc50d4637c` |

  The relative layout is load-bearing: the harness imports `../../account/contract.ts`
  and `../../account/scenario.ts`. A flattened tree breaks it (asserted by test).
- **Undecided:** which process owns writes to the trusted root on the host, and
  whether it is immutable or merely read-only at mount time. Two verification
  scans bracket a window; they do not close it. Only storage the runner
  exclusively owns, or genuinely immutable storage, closes it.

## 4. Mount roles — UNRESOLVED

- Candidate: the materialized directory, mounted where the harness's
  `--candidate <root>` points. Read-only or read-write?
- Trusted tree: **separate mount, read-only**, layout preserved.
- The harness takes a directory visible to its own process; host assembly and
  container mount are two stages of one pipeline, not two fixture formats.

## 5. Runtime isolation — UNRESOLVED

Non-root UID; `--network none`; read-only root filesystem; `--cap-drop ALL`;
`--security-opt no-new-privileges`. All verified present as flags on this
Docker 29.5.2 client, none approved as policy.

## 6. Resource limits and scratch — UNRESOLVED

CPU, memory and PID limits, plus a bounded writable scratch mount. The approved
profile example carries `timeoutSeconds 120`, `memoryMiB 2048`, `cpus 2`,
`pids 256`, `maxLogBytes 2097152`, `network "none"` — please confirm these are
the approved values rather than illustrative ones, and state the scratch size.

## 7. Cancellation and removal identity — UNRESOLVED

A container id or name that cancellation and removal target. **Killing a Docker
CLI process is not cancelling a container**; the host supervisor bounds a
process and provides nothing here.

## 8. Whole-tree `fixtureDigest` semantics — UNRESOLVED, deliberately unfilled

Per-file digests are carried verbatim and are **not** that rollup. No aggregate
formula has been invented and none should be inferred from this request.

## What is already implemented and needs no decision

Private assembly, exact-tree materialization with byte and mode fidelity,
byte-exact trusted-inventory verification, the frozen `PreparedInput`, the
execution-boundary recheck, and a bounded host process supervisor. The default
execution driver reports `setup_required` naming items 1–8 until they are
resolved.
