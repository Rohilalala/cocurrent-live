# CMP-01 milestone 1: baseline-relative capture proof

Scope classification: **LOCAL_CAPTURE_PROOF_ONLY**. Synthetic fixtures, offline, no server, no
network, no native client. It is not product end-to-end evidence.

## What this proves

| Behaviour | Where |
|---|---|
| A linked worktree's `.git` FILE resolves to a private git dir distinct from the shared common dir | `lib/worktree.mjs` |
| Two worktrees of one clone get distinct bindings, branches, indexes and ignored local state dirs | `test/capture.test.mjs` |
| The overlay is computed against baseline B, so a change committed on the descendant branch appears | `lib/capture.mjs` |
| `git diff HEAD` alone misses that change (negative control asserts it) | `test/capture.test.mjs` |
| A committed change later undone in the saved file produces no overlay entry | `test/capture.test.mjs` |
| Staged, unstaged, new, deleted and mode-only changes all appear with correct semantics | `lib/capture.mjs` |
| Deletions carry `sha256: null`, `size: 0` and the baseline mode | `lib/capture.mjs` |
| Unsupported inputs (symlink, oversize, binary, submodule) are reported, never silently dropped | `lib/capture.mjs` |
| Baseline-tracked excluded paths (`.env.local`, `dist/`) are refused even though `.gitignore` cannot help | `lib/capture.mjs` |
| Manifest paths are safe, normalized POSIX, sorted and unique | `lib/capture.mjs` |
| `manifestHash` is the SHA-256 of the canonical snapshot excluding `manifestHash` itself | `lib/capture.mjs` |
| Capture leaves HEAD, refs, index bytes and working files byte-identical, including when a capture hits an injected fault | `lib/preserve.mjs` |
| A symlinked ancestor is refused: no descendant is read, and none becomes an upsert or a deletion | `lib/capture.mjs` |
| Reads go through an `O_NOFOLLOW` descriptor that `fstat` validated, not a re-resolved pathname | `lib/capture.mjs` |
| Only `ENOENT` is a deletion; `EIO`/`EACCES` refuse and mark the capture ineligible | `lib/capture.mjs` |
| The overlay budget charges only included changed bytes, so an unchanged file costs nothing | `lib/capture.mjs` |
| An ineligible overlay cannot be turned into a wire snapshot at all | `lib/capture.mjs` |
| Output validates against `specs/protocol.schema.json#/$defs/Snapshot`, with a negative control | `validate_snapshot.py` |

## Two skip classes, deliberately not interchangeable

`limitations` are deterministic policy refusals — binary, oversize, leaf symlink, submodule, excluded
build artefacts. We know exactly what was skipped and why, so the capture stays complete and eligible;
an excluded `dist/` must not condemn an otherwise usable project.

`refusals` mean the saved state could not be determined at all — a symlinked or unreadable ancestor, an
I/O or permission error, a file that changed under us. They make the capture incomplete and ineligible,
and `buildSnapshot` throws rather than emitting a wire snapshot. Refused required source must never
become an unqualified green result.

## Known remaining race

Reads use `openSync(..., O_RDONLY | O_NOFOLLOW)` and take their bytes from the descriptor that `fstat`
validated, so a leaf swapped for a symlink after the check cannot be read. The ancestor chain is
re-verified by `dev`/`ino` after the read. Node exposes no portable `openat`/`O_RESOLVE_BENEATH`, so a
*directory* swapped between the ancestor check and the open remains a narrowed, not eliminated, window;
a capture caught in it is classified `changed_during_capture` and is never emitted as source. Fully
race-safe during-read resource enforcement is still outstanding.

## What this does NOT prove

Chokidar saved-event delivery and debounce timing, atomic-save and dropped-event recovery, the 30s
reconciliation loop, blob upload, sequence/idempotency on the wire, durable reconnect cursors, the
SQLite local cache, IPC socket handshake, native client hooks, and any product end-to-end behaviour.
Those remain open CMP-01/CMP-02 work.

## Why plain `.mjs` and not TypeScript

FND-01 has not landed, so there is no pnpm workspace, root manifest, lockfile or TypeScript build.
Rather than create a competing root toolchain (Aditya's ownership), this milestone uses Node built-ins
only — `node:test`, `node:crypto`, `node:child_process`, `node:fs` — with zero dependencies. The
production companion is TypeScript + Chokidar; `lib/capture.mjs` is written so its pure functions port
directly once the shared bootstrap is accepted.

## Reproduce

```sh
apps/companion/proof/run-proof.sh
```

Recorded environment: node v26.3.0, git 2.50.1 (Apple Git-155), Python 3.14.7 with jsonschema 4.26.0
from `requirements-planning.txt` in this worktree's `.venv-planning`.
