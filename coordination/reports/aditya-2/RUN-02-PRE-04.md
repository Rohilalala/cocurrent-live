# aditya-2 — trusted inventory correction I1 — READY_FOR_REVIEW

**Scope: `PREPARATORY_INTEGRITY_CORRECTION_ONLY`.** Targeted correction, **not** acceptance of the
runner milestone. Ticket is `RUN-02` because AgentReport permits only existing IDs.

| | SHA |
|---|---|
| Original foundation (`baseCommit`) | `c525557a59b91c36652052776110afe033afdf37` |
| Prior source under review | `c249955d07647139833adaeefa1c524dd36995a2` |
| Prior final/report HEAD | `1b57effad579f6bfd7b41e130de0e78411f2b163` |
| **Correction implementation (tested)** | **`86239e763a225d812ad0c0cd3c3a33c9319586c6`** |

Clean tree at start; guides and memory read first. Untouched by this commit: `process-supervisor.ts`,
`proof/assembly.mjs` and the accepted assembly `da24543f`. All earlier reports preserved.

## I1 — the claimed `O_NOFOLLOW` was absent

`readEntry` documented that a leaf swapped for a symlink after the `lstat` could not be read, but
called `openSync(absolute, 0)`. **Zero is `O_RDONLY` alone** — no `O_NOFOLLOW`. The protection never
existed, and the comment asserting it made the gap harder to notice. That is the worse half of the
defect: a false claim in source is more dangerous than a missing feature.

**Reproduced before fixing**, Node 24.20.0, controlled **same-root** symlink — an outside-root target
would have been caught by the later escape check and would have hidden whether the open itself
refused anything.

| | before (`c249955`) | after (`86239e7`) |
|---|---|---|
| barrier ran | `true` | `true` |
| `flagsObserved` | **`0`** | **`260`** |
| includes `O_NOFOLLOW` (256) | **`false`** | `true` |
| includes `O_NONBLOCK` (4) | `false` | `true` |
| leaf is a symlink afterwards | `true` | `true` |
| `verified` | **`true`** ← forbidden follow | **`false`** |
| observations | `[]` | `[{ problem: 'symlink', detail: 'entry became a symlink between the stat and the open' }]` |

Flags are now composed from `fs.constants` (`O_RDONLY | O_NOFOLLOW | O_NONBLOCK`), never a platform
numeric literal.

## Proven non-regular-file correction — `O_NONBLOCK`

A **bounded child-process** probe (never inline on this process) established:

| open flags | outcome |
|---|---|
| `O_RDONLY \| O_NOFOLLOW` on a FIFO with no writer | **blocked**, killed at the 4 s timeout (`exit 124`) |
| `+ O_NONBLOCK` | returned immediately; `fstat` reports `isFIFO`, so the regular-file check refuses it |

So a leaf swapped for a FIFO between the `lstat` and the open would have hung the verification
indefinitely. `O_NONBLOCK` is inert for regular files, which are the only thing that reaches the read,
and the descriptor — not the earlier `lstat` — decides.

## Regressions (6 new)

Same-root symlink race refused; **an unchanged regular file still verifies with the identical barrier
installed**, so the control is not vacuous; a swap to different regular-file content is caught as a
digest mismatch from the descriptor's bytes; static leaf-symlink and intermediate-symlink refusals
retained; the FIFO swap refused as `not_regular_file` inside a bounded child; and a guard that
`mkfifo` exists so that probe cannot silently degrade into a no-op.

Every race test **asserts the interception barrier actually matched the canonical path** — a test
whose barrier never ran would pass while proving nothing. The scratch root is canonicalised with
`realpathSync`, because on macOS `/var` aliases `/private/var` and an uncanonicalised root makes every
barrier comparison miss.

## Remaining boundary — stated, not overclaimed

- `O_NOFOLLOW` protects the **final path component only**.
- `lstat`-ing intermediate components before the open **does not make the walk atomic**. An
  intermediate directory replaced between its `lstat` and the open remains an open race, and there is
  no portable atomic directory walk here. Static intermediate symlinks are still honestly detected.
- The scan is **sequential**: it does not observe the whole tree at one instant, and an entry verified
  early can change while a later one is still being read.
- **Prerequisite:** an immutable or read-only trusted root is what actually supplies race-free
  containment. This module does not, and must not be described as doing so.

No native `openat` helper, sandbox, aggregate `fixtureDigest` formula or portable atomic guarantee was
invented.

## Preserved controls

Static leaf/intermediate symlink, outside-root refusal, digest mismatch, tamper-and-restore, the exact
three-source layout (`b151386125eb5c4b2a99a0dd05b659d653040fcd`; harness entry
`2520efbe…83c1`, contract `112e396d…0e57`, scenario `e839c40f…637c`), the flattened-layout failure,
binary/NUL/multibyte/empty content, line-ending sensitivity, mode-insensitivity, unsafe paths,
malformed digests, duplicates and root usage errors.

## Commands and exits

Node **v24.20.0** (`/Users/adityarohilla/.nvm/versions/node/v24.20.0/bin/node`), git 2.50.1
(Apple Git-155), Python 3.14.7 / jsonschema 4.26.0 from this worktree's `.venv-planning`. Isolated
`TMPDIR`, offline, no installs. Suite run once after the final source change.

| Command | Exit | Result |
|---|---|---|
| `apps/runner/proof/run-proof.sh .venv-planning/bin/python` | 0 | **170/170** (164 retained + 6 new); parity 39/38 |
| `node --test apps/runner/src/inventory-race.test.mjs` | 0 | 6/6 |
| `python3 scripts/validate_pack.py` | 0 | passed |
| `python3 scripts/simulate_graph.py` | 0 | passed |
| `.venv-planning/bin/python scripts/validate_schemas.py` | 0 | passed |
| `git diff --check c525557… HEAD` | 0 | passed (repeated after the report commit) |
| bounded FIFO probe, `O_NOFOLLOW` only | 124 | **blocked** — intentional evidence, in a child |
| bounded FIFO probe, `+ O_NONBLOCK` | 0 | returned immediately |
| `pnpm typecheck` / lint / build | — | **not_run** — no workspace, manifest, lockfile or tsconfig; **type stripping is execution, not typechecking**; no static check of either `.ts` module exists |
| Candidate execution, Docker/image work, shared adoption, dependency/schema edits, supervisor refactor, assembly change | — | **not_run** — none performed |

## Pending production gates

Immutable or read-only trusted-root mounting (the prerequisite above); container execution and
isolation; approved-check execution and trusted-harness invocation; image identity and the undecided
aggregate `fixtureDigest` pre-image; the candidate-identity pre-image and golden fixture
(`candidateIdentity` remains provisional); server-resolved job, attempt identity, persistence,
evidence ingestion, freshness (G12) and excluded participants (G13); queueing, concurrency and
retries; static typecheck once a workspace is accepted; `Finding` mapping, which stays with
Priyanshu.

New observations here are **mine, not coordinator acceptance**.

## Status

**READY_FOR_REVIEW.** Stopping — no polling, no recurring task, no message to the other session.
