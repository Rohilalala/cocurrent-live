# CMP-01 milestones 1 and 2: baseline-relative capture and repeat-capture recovery proof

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
| Tracked source turned binary, oversized or a symlink blocks emission instead of vanishing from an eligible manifest | `lib/capture.mjs` |
| A policy-excluded build artifact still leaves the capture eligible | `lib/capture.mjs` |
| Paths and canonical keys sort by Unicode code point, not UTF-16 code unit | `lib/capture.mjs` |
| Output validates against `specs/protocol.schema.json#/$defs/Snapshot`, with a negative control | `validate_snapshot.py` |
| A temp-file-then-rename atomic replacement lands in the next explicit capture with its FINAL bytes and mode | `test/recapture.test.mjs` |
| Repeating a capture with nothing changed yields a byte-identical overlay and the same `manifestHash` | `test/recapture.test.mjs` |
| One explicit full scan after an entirely unobserved stretch recovers two edits, a deletion AND an earlier descendant commit | `test/recapture.test.mjs` |
| An event-list-driven reconciler misses changes the full scan finds (negative control) | `test/recapture.test.mjs` |
| Committing a dirty edit keeps it in the overlay; restoring B's bytes removes it while the commit stays on the branch | `test/recapture.test.mjs` |
| Supported -> unsupported -> restored source refuses emission in the middle and emits the ACTUAL final bytes after | `test/recapture.test.mjs` |
| A committed baseline symlink (mode 120000) and a committed gitlink (mode 160000) are unsupported source, never deletions | `test/recapture.test.mjs` |
| A capture that refuses an ancestor mutates nothing, and the next explicit scan recovers fully | `test/recapture.test.mjs` |
| Every capture interval preserves HEAD, refs, private index bytes and saved files, refusing intervals included | `test/recapture.test.mjs` |

## Three skip classes, deliberately not interchangeable

`excluded` — policy-excluded artifacts outside captured scope: `.env*`, `node_modules/`, `dist/`,
`coverage/`. Their omission carries no source meaning, so the capture stays complete and eligible. An
excluded `dist/` must not condemn an otherwise usable project.

`unsupported` — relevant source inside captured scope that the pilot cannot represent: binary, oversize,
symlink, submodule. Its state is *known*, so the capture is complete. But the v0.2.0 Snapshot has no field
to record the omission, and an omitted path is indistinguishable from an unchanged one, so the capture is
**not eligible** for wire emission. A tracked source file turned binary must not silently keep its old
baseline meaning.

`refusals` — the saved state could not be determined at all: a symlinked or unreadable ancestor, an I/O or
permission error, a file that changed under us. Neither complete nor eligible.

`complete` and `eligible` are **not synonyms**. `complete` means the state was determined everywhere we
looked; `eligible` means a wire Snapshot can carry this capture's full meaning. Never read `complete` as
verification coverage. `buildSnapshot` throws `overlay_ineligible` for the latter two classes rather than
emitting a snapshot, and adds no unapproved wire field, encodes no omission as a deletion and never
touches the sequence.

## Known remaining race

Reads use `openSync(..., O_RDONLY | O_NOFOLLOW)` and take their bytes from the descriptor that `fstat`
validated, so a leaf swapped for a symlink after the check cannot be read. The ancestor chain is
re-verified by `dev`/`ino` after the read. Node exposes no portable `openat`/`O_RESOLVE_BENEATH`, so a
*directory* swapped between the ancestor check and the open remains a narrowed, not eliminated, window;
a capture caught in it is classified `changed_during_capture` and is never emitted as source. Fully
race-safe during-read resource enforcement is still outstanding.

## What this does NOT prove

Chokidar saved-event delivery and debounce timing, the 30s reconciliation loop, blob upload,
sequence/idempotency on the wire, durable reconnect cursors, the SQLite local cache, IPC socket
handshake, native client hooks, and any product end-to-end behaviour. Those remain open CMP-01/CMP-02
work.

Milestone 2 covers recovery by an **explicit full scan only**. There is no watcher in this harness, so
its "missed observations" case works by simply not calling capture at all — a strictly stronger gap than
a dropped event, but evidence about the full scan, not about event delivery. It is not a Chokidar timing
claim, a 30-second reconciliation claim, a real network reconnect or a durable-cursor claim. Likewise the
atomic-replacement case proves the settled state after a rename is captured correctly; it does not test a
concurrent capture racing a non-atomic writer. The committed gitlink is written with
`update-index --cacheinfo`, so it is evidence about the tree mode, not about a checked-out submodule.
A JS proof passing is not a TypeScript typecheck.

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

Recorded environment for the milestone 2 run: node v24.20.0, git 2.50.1 (Apple Git-155), Python 3.14.7
with jsonschema 4.26.0 from `requirements-planning.txt` in this worktree's `.venv-planning`. The
milestone 1 run was recorded on node v26.3.0; milestone 2 re-ran the whole suite on v24.20.0 before
adding anything, because an inherited green result is not evidence on a different interpreter.

Set an isolated `TMPDIR` before running, so concurrent sessions cannot overwrite each other's fixed
snapshot output basename:

```sh
TMPDIR="$(mktemp -d)" apps/companion/proof/run-proof.sh
```
