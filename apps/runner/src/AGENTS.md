# Purpose
Runner-owned executable primitives in strict TypeScript ESM. Five modules:
`process-supervisor.ts`, a bounded host-subprocess supervisor; `trusted-inventory.ts`, a byte-exact
trusted-file inventory verifier; `materialize-tree.ts`, which writes an assembled tree from the
private bare store into a new private directory; `prepare-input.ts`, which joins those into one
preparation flow; and `execution-driver.ts`, the bounded driver boundary whose production driver is
deliberately unavailable. Both are PREPARATORY work for later runner integration,
separate from the private-assembly proof in `apps/runner/proof/`.

Since then `demo-runner.ts` (the runner), `check-harness.mjs` (the trusted harness an operator
copies; it runs inside the container as PID 1), `check-file.ts` (the harness's `check.json`: what
may be run, and the project laid out for it) and their tests.

# Ownership
Aditya 2. Read the root AGENTS.md, apps/runner/AGENTS.md and docs/REPOSITORY-MAP.md before editing.

# Run / test
From repository root, on Node 24.20.0:
```sh
node --test apps/runner/src/process-supervisor.test.mjs apps/runner/src/supervisor-lifecycle.test.mjs \
  apps/runner/src/trusted-inventory.test.mjs apps/runner/src/inventory-race.test.mjs \
  apps/runner/src/materialize-tree.test.mjs apps/runner/src/materialize-boundaries.test.mjs \
  apps/runner/src/prepare-input.test.mjs
apps/runner/proof/run-proof.sh .venv-planning/bin/python   # includes this suite
pnpm --filter @cocurrent/runner test:container   # real Docker cases in demo-runner.test.mjs; fails if Docker/image absent
```
No dependency, no package manifest, no tsconfig, no network, no installs. Node executes the `.ts`
module by type erasure at runtime; that is EXECUTION ONLY and is not a typecheck. `pnpm typecheck`,
lint and build remain unavailable until the shared workspace is accepted.

# Debug
Every failure names the actual child pid and the observed exit/signal. `ProcessResult.cleanup.detail`
carries the reason a group could not be established as gone. Synthetic child programs live in
`synthetic-children.mjs`; each test materialises them into its own fresh scratch directory.

# Landmines
- `check-harness.mjs` kills every other process (`kill -1`): never run it outside a container. Its
  test for the guard runs it under `docker run --init`; do not break that guard in a test on a host.
- With a `check.json` the project is mounted read-only; only `writable` and `produces` folders are
  tmpfs. A disk that folds case or `ſ` can take two names for one: ask the disk, not a folding table.
- A result is stored for good. What Docker does wrong (gone, a start it refuses, a time limit while it
  answers nothing) is THROWN, never returned; the thrown words hold no `docker start` output unless
  the container never started (that output is also what the project printed).
- A refusal's reason reaches customers: never pass Git's, Node's or Docker's words into it
  (`refuse(status, reason, detail)`; `detail` is for the log). `refusal-reasons.test.mjs` checks.
- A returned refusal is stored as the run's result. A fault of the server (Git, the disk, Docker) is
  THROWN (`serverFault`), so the work stays pending and is tried again.
- This is NOT a sandbox and NOT candidate isolation. Bounding a host process proves nothing about
  container isolation. It may later launch the Docker CLI, but killing a Docker CLI is not
  cancellation of a container. Never present it as either.
- It is trusted-caller-only. Do not expose it as a participant command API, and never run participant
  source, candidate check scripts or anything read from a candidate `package.json`.
- `shell: false` always, argv arrays only, never a shell command string. The executable and cwd must
  be absolute and the cwd must exist.
- The child environment is exactly what the caller supplies; ambient `process.env` is never merged.
  The one measured exception is `PLATFORM_INJECTED_ENV_KEYS`: on darwin the OS adds
  `__CF_USER_TEXT_ENCODING` to the child even with `env: {}`. That is injection in the child, not
  propagation by this module, and the distinction is asserted by test.
- `TerminationReason` is LOCAL PROCESS LIFECYCLE ONLY. Never map it onto shared candidate
  passed/failed/incomplete/superseded, and never infer a verdict from output text.
- Preserve the ACTUAL exit code and signal even when cancellation or a timeout raced a normal exit.
  Never synthesise exit 137 from a SIGKILL.
- Only the POSIX process group this invocation created (`detached: true`, signalled as `-pid`) is ever
  signalled. Never signal a caller-supplied pid and never locate a process by name. A descendant that
  deliberately escapes the group is outside this primitive's guarantee.
- Resolve once, on `close` — after termination AND stdio teardown. A successful spawn, a stdout EOF or
  a delivered SIGTERM are none of them completion. Clear every timer and listener on every path.
- Parameter properties, enums and other non-erasable TypeScript are rejected by Node's strip-only
  mode. Keep the module erasable.
- Settlement is bounded INDEPENDENTLY of `close`. A process that escapes the owned group can hold the
  inherited pipe open forever, so waiting only on `close` is unbounded. The leader's exit is tracked
  separately; after it, stdio gets `pipeSettleMs` and then the owned handles are destroyed and the
  result carries `output.pipesSettled: false`. Never wait on a process this invocation does not own.
- A successful SIGKILL is DELIVERY, not reaping. Probing `kill(-pid, 0)` once immediately reports a
  false cleanup failure. Confirm disappearance by polling within `cleanupConfirmMs`; only a genuinely
  expired budget sets `cleanup.failed`.
- Every timer input must be a safe integer in `[1, MAX_TIMER_MS]`. Node coerces anything larger to 1ms
  with only a warning, turning a huge timeout into an immediate kill. Reject; NEVER clamp, because
  clamping substitutes a bound the caller did not ask for. `maxOutputBytes` must be a positive SAFE
  integer: `Number.isInteger` alone accepts values above 2^53.
- Worst-case settlement is about `timeoutMs + graceMs + pipeSettleMs + cleanupConfirmMs` plus
  scheduling slack. These are Node timers on one event loop, not real-time guarantees.
- Out of scope here on purpose: queueing, concurrency, retries, attempt/candidate identity,
  persistence, trusted-harness import, images and shared evidence mapping.

## trusted-inventory.ts

Answers exactly one question: do the files at these relative paths under this root currently have
these raw-byte SHA-256 digests?

- It is NOT an aggregate `fixtureDigest` pre-image — that shared contract is undecided, and per-file
  digests are not the rollup. It is not image identity, provenance or authorization: a matching digest
  says the bytes are what was expected, not who put them there or that anyone approved them.
- Bytes, never normalized text. A line-ending change is a mismatch, by design.
- Refuses empty, absolute, parent-traversing, NUL-bearing, backslash-bearing and drive-qualified
  paths, duplicate inventory paths and malformed digests. Backslash is refused rather than treated as
  a separator, because a path meaning different things on POSIX and Windows cannot be compared
  byte-for-byte.
- Refuses a symlinked entry AND a statically symlinked intermediate directory, and never follows a
  link out of the root. Every component is `lstat`ed; the leaf is opened with
  `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` composed from `fs.constants`, and read from that descriptor.
  Regular files only, decided by `fstat` on the descriptor rather than by the earlier `lstat`.
- NEVER pass a numeric literal as open flags. A bare `0` is `O_RDONLY` alone and silently provides no
  symlink protection at all; that was a real defect, and a comment claiming otherwise made it worse.
  `O_NONBLOCK` is not decoration: without it a leaf swapped for a FIFO blocks the open forever with no
  writer, hanging the verification. Any FIFO probe must run in a BOUNDED child process, never inline.
- BOUNDARY: `O_NOFOLLOW` protects only the FINAL path component. `lstat`-ing intermediate components
  before the open does NOT make the walk atomic — an intermediate directory replaced between its
  `lstat` and the open is still an open race, and there is no portable atomic walk here. Never
  describe this as race-free containment. An immutable or read-only trusted root is the prerequisite
  that actually supplies that property.
- The scan is sequential: it does NOT observe the whole tree at one instant, and an entry verified
  early can change while a later one is still being read.
- A bad ENTRY is an observation; a bad ROOT throws, because the question cannot be asked at all.
- ATOMICITY LIMIT: a verification observes one moment. A pre/post pair detects a change BETWEEN the
  two observations. It is not a lock and not proof against transient tampering inside either window;
  immutable or read-only storage supplies that boundary later. Do not describe it as one.
- `fixtures/trusted-inventory-source.json` is a copied TEST expectation recording its source commit
  and paths. The source of truth is Priyanshu's `packages/analysis` index at that commit. A copy is
  not a production approval.

## materialize-tree.ts

`materializeTree({ store, tree, destinationParent, destinationName, limits })` copies one assembled
tree's raw blob bytes and modes into a NEW private directory.

- NOT a participant checkout, NOT a process executor, NOT isolation, NOT a read-only mount and NOT
  approval. A directory suitable for mounting is still just a directory, and a clean materialization
  is not semantic verification.
- Requires a FULL hex object id of a tree. Symbolic names — a branch, a tag, `HEAD^{tree}`, an
  abbreviated id — are refused, because they can move underneath a job between selection and
  materialization. The object type is verified before anything is written, and the input tree identity
  is returned verbatim.
- The destination is created EXCLUSIVELY under a caller-supplied parent. An existing directory is
  never overwritten, reused or removed, and no participant worktree, index or ref is touched.
- The COMPLETE entry inventory is validated before the destination exists, so a refusal cannot leave a
  half-written directory: safe relative POSIX paths, no control-directory segment anywhere, duplicates,
  path-prefix conflicts, unsupported modes and types, and caller-supplied positive safe limits on file
  count, per-file bytes and total bytes. Those limits are explicit and LOCAL; they are not the 20MB
  overlay cap and not a wire-policy change.
- Only `100644` and `100755`. A symlink lists as type `blob` with mode `120000`, so the MODE check
  refuses it; a gitlink lists as type `commit`, so the TYPE check does. Do not conflate the two.
- Raw blob bytes only: no filter, hook, checkout script, shell archive extraction or candidate
  program. Git runs through the existing bounded argv/env helper.
- A mid-write failure THROWS with `partialDirectory` naming the half-written directory for operator
  cleanup. It is never reported as materialized and never silently deleted, and nothing outside it is
  removed.
- Measured, not assumed: `git update-index` prints "Ignoring path .git/..." and silently drops such an
  entry, so a tree cannot carry a control-directory path by that route. The `unsafe_path` guard is
  defence in depth and is covered directly by the predicate test.
- Caller-owned private storage must not be mutated by a participant during materialization. There is
  no portable atomic openat sandbox here and none is claimed.

## prepare-input.ts and execution-driver.ts

`prepareInput()` runs materialization then trusted-inventory verification and returns a FROZEN
`PreparedInput` carrying the selection identity and the per-file trusted digests verbatim.

- A `PreparedInput` is not evidence, not a passing check and not coverage.
- No aggregate `fixtureDigest` is computed or invented; per-file digests are not that rollup.
- There is NO caller-supplied `verified: true` shortcut. Verification happens here or not at all.
- Any refusal, conflict or partial-directory failure stops the flow; a failed preparation reaches no
  driver, asserted by a spy that counts probe and run invocations.
- `recheckAtExecutionBoundary()` re-verifies before execution. LIMIT, tested explicitly: two scans
  BRACKET a window, they do not close it. A change-and-restore between them passes both. Neither the
  recheck nor a read-only mount stops another host writer from touching the backing tree; only storage
  the runner exclusively owns, or genuinely immutable storage, does.
- `unavailableContainerDriver` is the default and reports `setup_required`, naming every unresolved
  input. Its `run()` throws if invoked. A driver's exit code is a DRIVER FACT and must never be mapped
  into shared passed/failed coverage.
- Orchestration is tested with a clearly labelled FAKE driver that executes nothing. Never run a
  candidate, participant script or the acceptance harness on the host; the real supervisor is exercised
  separately against repository-authored synthetic control programs.

# Last updated
2026-12-29
