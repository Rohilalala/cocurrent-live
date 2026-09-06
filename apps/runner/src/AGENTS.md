# Purpose
Runner-owned executable primitives in strict TypeScript ESM. Two modules:
`process-supervisor.ts`, a bounded host-subprocess supervisor, and `trusted-inventory.ts`, a
byte-exact trusted-file inventory verifier. Both are PREPARATORY work for later runner integration,
separate from the private-assembly proof in `apps/runner/proof/`.

# Ownership
Aditya 2. Read the root AGENTS.md, apps/runner/AGENTS.md and docs/REPOSITORY-MAP.md before editing.

# Run / test
From repository root, on Node 24.20.0:
```sh
node --test apps/runner/src/process-supervisor.test.mjs apps/runner/src/supervisor-lifecycle.test.mjs \
  apps/runner/src/trusted-inventory.test.mjs apps/runner/src/inventory-race.test.mjs
apps/runner/proof/run-proof.sh .venv-planning/bin/python   # includes this suite
```
No dependency, no package manifest, no tsconfig, no network, no installs. Node executes the `.ts`
module by type erasure at runtime; that is EXECUTION ONLY and is not a typecheck. `pnpm typecheck`,
lint and build remain unavailable until the shared workspace is accepted.

# Debug
Every failure names the actual child pid and the observed exit/signal. `ProcessResult.cleanup.detail`
carries the reason a group could not be established as gone. Synthetic child programs live in
`synthetic-children.mjs`; each test materialises them into its own fresh scratch directory.

# Landmines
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

# Last updated
2026-09-06
