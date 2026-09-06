# aditya-2 — demo execution bound to the selected job, and non-blocking — READY_FOR_REVIEW

Ticket RUN-02. Branch `agent/aditya-2/w0`. Foundation `c525557a59b91c36652052776110afe033afdf37`.

**Implementation SHA actually tested: `db102d2608933ff184c3669bc8195aee6cf42a2a`.**
The report HEAD is a later commit that adds only this file, its JSON and the
agent-local memory, status and journal. No source file differs between them.

This is the first report covering the demo runner, so it spans everything since
the last reported head `c2f37300abf270a26478956276f616bfc7988002`:

| commit | what |
|---|---|
| `33a0a61` | M1b BOM filename bytes, and the demo candidate executing in a real container |
| `7eb47fc` | the three corrections below |
| `db102d2` | the lint gate and three static defects |

`33a0a61` is listed for provenance only. That work was already complete; it was
not restarted, and no acknowledgment-only milestone was created. The narrative
below is the three dispatched corrections plus the lint and static-check gates.

## Correction 1 — an exact bijection, not a membership test

Before: the job's participants were collected into a loose map and each
submitted snapshot was checked for membership. A job could select three
participants, two could be submitted, and the run would execute anyway on
whatever arrived.

Now the job's selection and the submitted snapshots must be a bijection over
`(sessionId, manifestHash, sequence)`. The tuple is joined with NUL so no value
can spell another tuple by containing the separator. Outstanding selections are
consumed as they are matched, so a second identical submission is an extra
rather than a re-match, and any selection still outstanding after the loop is a
refusal. Each manifest must additionally agree with the job on `projectId`,
`epochId`, `baseCommit` and `specRevision`.

Refused: an omitted participant, an extra submission, a duplicate submission, a
contradictory session or sequence, and a contradicting spec revision. Accepted:
a complete selection submitted in a different order, since order is not
identity. Every refusal happens before any container is created, proven with a
`containerRunner` spy that throws if invoked.

## Correction 2 — the profile digest is recomputed, not trusted

Before: the profile was used as supplied; the job's `checkProfileDigest` was
carried but never checked against it. A profile could claim the published
identity while carrying different limits.

`demoCheckProfileDigest(profile)` now recomputes the digest from the profile's
own canonical pre-image — schema version, profile id, runner image digest,
fixture digest, each command's check id, executable, argv in order, cwd and
code-point-sorted acceptance ids, and the limits — and it must equal the digest
the job pins. Separately `demoProfileViolation()` enforces the closed demo
shape: exactly one check, the agreed executable and argv order, both mounts
read-only, `network=none`, non-root user, read-only rootfs, all capabilities
dropped, no new privileges, and numeric ceilings on timeout, output bytes,
memory, cpus, pids and tmpfs.

Both are needed: the digest alone would let an unpublished profile through if it
were self-consistent, and the shape alone would let a published-looking profile
carry a different fixture. A self-consistent but weakened profile is refused by
the digest check; an all-zero job digest is refused rather than treated as
absent.

I reproduced the published `b46b196a0ef9d922727b9ae1c7979e0d48b395a7f7af009a529e34f61395ce89`
independently from the profile, and the fixture digest
`d97dc1f5124c7461715eec62548f4b3331820b9804bfc2091db5303e02fedb43` from the
trusted tree. Those two are agreements with the coordinator's published values,
not evidence I generated alone.

## Correction 3 — non-blocking execution and real mid-run cancellation

Before: `spawnSync` held the event loop for the whole container run. Nothing
else in the process could make progress and a cancellation could not be
observed, so a cancel took effect only after the container deadline.

Docker invocation is now asynchronous and honours an `AbortSignal` in three
windows, because a cancellation can land in any of them:

1. **Before the container exists** — the flag is armed at function entry, so an
   abort during candidate assembly returns `cancelled` with no container created
   and no checks, rather than starting one that must then be torn down.
2. **While `docker create` is in flight** — this was a real leak I found and
   fixed. The listener had been registered *after* the create await, so an abort
   arriving during creation was never delivered: the container was created and
   then run to the deadline. The flag is now armed before create, and a
   container created inside that window is stopped and removed.
3. **During the run** — the owned container id is stopped with the agreed grace
   spent once, its actual running state inspected, killed only if still running,
   and removed. Signalling the docker CLI alone would leave the container up,
   which is why the id is what gets signalled.

The test aborts on the owned container *actually existing*, probed
asynchronously so the probe cannot corrupt the responsiveness it runs alongside,
and asserts `sawContainer` so a cancellation that lands before creation cannot
silently pass as a mid-run cancellation. A backstop fires at 6s so a container
that never appears fails the test rather than letting it run to the deadline.

## Commands and exits

All in this worktree, offline, isolated `TMPDIR`, no installs during the run.
Node v24.20.0, git 2.50.1 (Apple Git-155), Docker 29.5.2, image pinned by digest
`node@sha256:e9b5516b06baeaea9a8e65a7aec6a85fbb960a30b52b66968f2c8092b3e2a3eb`,
`--pull never`.

| command | exit | result |
|---|---|---|
| `apps/runner/proof/run-proof.sh` ×5 | 0 | 234 tests, 234 pass, 0 fail, each run; schema parity `allPassed: true` |
| `node --test apps/runner/src/demo-runner.test.mjs` | 0 | 24/24, 9.34s |
| `oxlint --deny-warnings apps packages` (composite) | 0 | was 52 findings, now 0 |
| `pnpm -r --sequential typecheck` (composite) | 0 | was 3 errors, now 0 |
| `pnpm -r --sequential build` (composite) | 0 | — |
| `docker ps -aq --filter name=cc-demo-` | — | 0 survivors after every run |

The suite was run five times because the mid-run cancellation test failed once
under full-suite load while passing in isolation. That is reported below rather
than smoothed over.

## Evidence provenance

- **Real container evidence** (a container was created, ran and was reaped):
  the pass, the different-file failure and its restore, tampering not turning a
  break into a pass, the deadline case, and the mid-run cancellation.
- **Pre-execution spy evidence** (no container, by design): all six original
  refusals, the five bijection cases, and the four profile-binding cases. The
  dispatch requires a spy rather than a live container for deliberately invalid
  isolation settings, so no network-enabled control was ever run.
- **Agreement with coordinator-published values**: the fixture digest and the
  check-profile digest, each recomputed here independently and compared.
- **Agent-only evidence**: everything else, including the bijection and profile
  shape rules, which are my design and have not been reviewed.

## Defects I found in my own work this round

1. **A leaked container.** The abort listener was registered after `docker
   create`, so an abort during creation was dropped and the container ran to the
   deadline. This is the defect that produced the intermittent full-suite
   failure; it was a real leak, not a flaky test.
2. **A wrong assertion.** `assert.equal(result.checks[0].result === 'passed',
   false)` read `checks[0]` of an empty array when cancellation correctly landed
   before execution. The code was right and my assertion was wrong; it is now
   `!result.checks.some((c) => c.result === 'passed')`, which holds in both cases.
3. **A racing test.** Aborting on a fixed 300ms timer raced assembly, so under
   load the test was not exercising mid-run cancellation at all even when green.
   It now waits for the container to exist and asserts that it did.
4. **Two stale imports** left unused by the move off `spawnSync` — real lint
   errors, not stylistic.

## Static defects the composite typecheck caught

Type stripping executes; it does not typecheck. Two of the three could not have
been found by running the tests.

- An earlier `signal?.aborted === true` guard narrowed the flag to `false` for
  the remainder of the function, so the compiler judged both later re-checks
  dead code. They are not: the signal is mutated externally by the caller, which
  is precisely why they are re-checked. Reading through `isAborted()` keeps each
  narrowing local. **The compiler was wrong about the program, and had I
  "fixed" the warning by deleting the checks I would have removed mid-run
  cancellation entirely.**
- A conflict's `messages` is typed `object[]`, so the callback's parameter
  annotation was not assignable.

## Lint changes, and why they are behaviour-preserving

Every `unicorn/no-array-sort` site sorted a fresh array — `[...x]`, `map`,
`filter`, `split`, `readdirSync`, `Object.keys` — and used the return value, so
`toSorted` changes nothing; the explicit code-point comparators are byte
identical and no source array is mutated where mutation mattered. The one
`no-array-reverse` site already copied first. Helpers capturing nothing moved to
module scope, including the independent code-point reference comparator in
`admission.test.mjs`, copied verbatim so it remains an independent check of the
production comparator. The root gate was not disabled and no file outside
`apps/runner/**` was touched.

## Limits

- The bijection constrains *identity*, not authenticity: it proves the submitted
  set is exactly the selected set, not that a participant authored its snapshot.
- The profile constraints are a closed allow-list for this demo shape. A second
  check or a different executable is refused rather than generalized.
- Cancellation covers the three windows above. A cancel arriving between
  `docker stop` returning and the reap is still reaped, but I have not proven
  behaviour if the docker daemon itself dies mid-run.
- This is isolation, not a sandbox.

## State

Clean tree, correct origin `Rohilalala/cocurrent-live`, remote
`agent/aditya-2/w0` equals local HEAD, all worktrees preserved, no pre-existing
container or file deleted, no peer path touched, no main or force push, no
history rewrite, no AI trailers. Candidate code was never executed on the host:
it only ever ran inside a container with no network, no Docker socket and no
participant checkout mounted.
