# Source capture and snapshot protocol

## Identity and baseline
A project epoch names a full Git baseline commit B shared by all participants. A snapshot represents the complete saved overlay of one participating worktree relative to B, including changes already committed on its descendant branch and changes still unstaged/staged/untracked. Comparing only `git diff HEAD` would silently lose committed branch work and is forbidden. The current branch must descend from B and the baseline objects must be available; otherwise return baseline_mismatch and request an explicit epoch transition.

A worktree's .git can be a file, not a directory. Resolve roots with Git, canonicalize the filesystem path and distinguish worktree-private state from the shared common Git directory. Never put per-session state in a common .git directory. Store local SQLite/logs/socket under ignored .cocurrent-local in that worktree or a unique external runtime directory. This is critical for Aditya and Aditya Jee's shared laptop.

## Capture
Chokidar v5 reports saved-file events. Watch the actual repository root; filter .git, node_modules, .env variants, caches, build output, local state and source paths excluded by the lead's allowlist. Handle atomic saves and wait for writes to settle. Debounce target 300ms quiet period with 2s maximum delay. Reconcile on startup/reconnect, each HEAD or branch transition, and every 30 seconds so dropped events cannot permanently hide changes.

Read the baseline tree and bounded allowed text paths. Hash files with SHA-256 and collect executable mode. Verify size/mtime before and after reads; if changed during capture retry the affected file. This yields a best-effort stable saved snapshot, not an OS-wide atomic transaction; record capture sequence and reschedule after concurrent edits. Refuse symlinks, submodules, binary files and >1MB files in the pilot. Report unsupported files explicitly rather than claiming their absence is safe. Default overlay cap 20MB; enforce caps before and during reads.

Manifest files describe all differences from B, not just the latest event batch. Upserts include digest, byte size and 100644/100755 mode; deletions have sha256=null and size=0. Sorted normalized POSIX paths, no duplicates, no absolute/parent/NUL paths. Hash the canonical manifest excluding manifestHash itself using the canonicalization contract in CONTRACTS.md. Blob contents must match the declared hash/size, and upload must finish before snapshot acceptance. Example manifest hashes are illustrative only.

## Network and sequencing
Authenticated project-scoped blob PUT is idempotent by digest. A digest is not authorization to read another project's source. The snapshot submission has monotonic per-session sequence. Same sequence+same manifest is idempotent; same sequence+different content conflicts; lower sequences do not replace latest. Accept only current project epoch and authorized session. Spec/intent revisions are recorded for context correctness; stale captures may be retained historically but excluded from current verification until refreshed.

## Epoch transition
The lead/coordinator selects a new baseline after accepted Git integration. Pause candidate selection, confirm the new baseline's availability in the server's private Git store, mark old evidence historical and require each session to reconcile against the new epoch. Do not silently advance B because one developer pulled main. Multiple laptops may transition at different times; show which participants are still on the old epoch.

## Local safety
Use Git subprocess argument arrays with timeout/output limits and sanitized environment. Never execute source-controlled hooks or change the user's index/refs. Snapshot assembly uses private indexes and Git objects. Agent source transport for developing Cocurrent is distinct from this product's runtime blob transport; see coordination/WORKTREES.md for branches/bundles.
