# Source capture and snapshot protocol

## Identity and baseline

A project epoch names a full Git baseline commit B shared by all participants. A snapshot represents the complete saved overlay of one participating worktree relative to B, including changes already committed on its descendant branch and changes still unstaged/staged/untracked. Comparing only `git diff HEAD` would silently lose committed branch work and is forbidden. The current branch must descend from B and the baseline objects must be available; otherwise return baseline_mismatch and request an explicit epoch transition.

A worktree's .git can be a file, not a directory. Resolve roots with Git, canonicalize the filesystem path and distinguish worktree-private state from the shared common Git directory. Never put per-session state in a common .git directory. Store local SQLite/logs/socket under ignored .cocurrent-local in that worktree or a unique external runtime directory. This is critical for Aditya and Aditya Jee's shared laptop.

## Capture

Chokidar v5 reports saved-file events. Watch the actual repository root; filter .git, node_modules, .env variants, caches, build output, local state and source paths excluded by the lead's allowlist. Handle atomic saves and wait for writes to settle. Debounce target 300ms quiet period with 2s maximum delay. Reconcile on startup/reconnect, each HEAD or branch transition, and every 30 seconds so dropped events cannot permanently hide changes.

Read the baseline tree and bounded allowed text paths. Hash files with SHA-256 and collect executable mode. Verify size/mtime before and after reads; if changed during capture retry the affected file. This yields a best-effort stable saved snapshot, not an OS-wide atomic transaction; record capture sequence and reschedule after concurrent edits. Refuse symlinks, submodules, binary files and >1MB files in the pilot. Report unsupported files explicitly rather than claiming their absence is safe. Default overlay cap 20MB; enforce caps before and during reads.

Manifest files describe all differences from B, not just the latest event batch. Upserts include digest, byte size and 100644/100755 mode; deletions have sha256=null and size=0. Sorted normalized POSIX paths, no duplicates, no absolute/parent/NUL paths. Hash the canonical manifest excluding manifestHash itself using the canonicalization contract in CONTRACTS.md. Blob contents must match the declared hash/size, and upload must finish before snapshot acceptance. Example manifest hashes are illustrative only.

## Manifest identity, made concrete

Coordinator clarification 01 (2026-09-06) resolves how the rule above is applied; it adds no new semantics.

The hashed pre-image is the entire manifest with only `manifestHash` removed. For v0.2.0 that means `protocolVersion`, `projectId`, `sessionId`, `epochId`, `baseCommit`, `sequence`, `specRevision`, `intentRevision` and `files` are all covered. It is not a hash of `files` alone, of a Git tree, or of blob contents, and no credential or transport metadata belongs in the object. Because `sequence` and the revisions are inside the digest, an unchanged set of files captured under a new sequence yields a different manifest hash; an exact retry reuses the persisted original manifest, sequence and digest rather than recomputing a new one.

Producer and consumer share one implementation: `manifestHash`, `signManifest`, `verifyManifestHash`, `assertCanonicalManifest` and `comparePaths` in `@cocurrent/contracts`. Files are ordered by path in Unicode code-point order, matching the canonicalization contract in CONTRACTS.md. JavaScript's default sort compares UTF-16 code units and places a non-BMP path before U+E000..U+FFFF, so it must not be used. The server rejects a non-canonical manifest — unsorted, duplicated, absolute, parent-escaping, NUL-bearing or non-POSIX paths, a deletion carrying a digest, an upsert missing one — instead of normalising a submission and then disagreeing with the submitter about its identity.

`SNAPSHOT_FIXTURE` in `@cocurrent/contracts` is the reviewable cross-implementation vector: a complete manifest, its canonical text and its expected digest `67992f9cb5059ba094319a3e006cc477f73a9273bdcecf03fa06b734a83d93b2`. It deliberately mixes ASCII, U+FF41 and U+1F600 paths so an implementation that sorted with the default comparison produces a different digest rather than silently agreeing on ASCII-only data. A Python check in the same suite reproduces the digest, keeping the planning scripts and the server in agreement. The companion must consume this same fixture and helper after an accepted dependency dispatch.

Because the pre-image contains `sessionId` and `sequence`, two sessions holding identical files do not produce equal manifest hashes, and re-saving reverted files under a new sequence does not reproduce the earlier hash. Candidate selection relies on that: `Candidate.snapshotHashes` declares `uniqueItems`, so one hash appearing for two sessions is a defect rather than a coincidence.

Manifest identity is not admission. A manifest can be canonically ordered and correctly hashed and still be an invalid `Snapshot`, and hash checking says nothing about capture eligibility: whether the epoch is current, whether the session was authorized, whether refused or oversized source was silently omitted. Verifying `manifestHash` and path ordering therefore never replaces full schema validation or the admission checks, and a test asserting only the digest proves only the digest.

If `limitations` later becomes an approved required field, it enters the same hash, and schema, canonical ordering, examples, generated types and consumers migrate together. This clarification does not by itself approve that pending field.

## Network and sequencing

Authenticated project-scoped blob PUT is idempotent by digest. A digest is not authorization to read another project's source. The snapshot submission has monotonic per-session sequence. Same sequence+same manifest is idempotent; same sequence+different content conflicts; lower sequences do not replace latest. Accept only current project epoch and authorized session. Spec/intent revisions are recorded for context correctness; stale captures may be retained historically but excluded from current verification until refreshed.

New sequence values are strictly increasing, and gaps are allowed: N followed by N+2 is valid if the later submission otherwise passes admission. Sequence continuity is not an event-replay requirement, so a skipped local capture must not wedge a session. An identical retry is idempotent and returns the prior outcome without a second state transition — rejecting every duplicate with a conflict would contradict the paragraph above. Same sequence with different content is a conflict. An older unseen snapshot never becomes current; if an older exact accepted retry is still retained, acknowledge its historical result without making it current, otherwise return a stale/conflict response and resynchronize. A retry is never permission to bypass current authentication or epoch checks.

The sequence stays monotonic for a session's lifetime across epochs. Do not reset it because `epochId` changed; a genuinely new session may begin at 1. The submitted epoch and baseline are validated independently and a stale epoch is refused. Resetting per epoch would reuse numbers under the per-session rule.

The companion reserves and persists the outgoing sequence and the exact manifest **before** sending, then persists acknowledgement state. Persisting only the last acknowledged sequence is insufficient: a crash after server acceptance but before the acknowledgement would otherwise reuse a number for different content. After reconnect, recover any uncertain persisted submission and reconcile current saved state rather than replaying every intermediate save.

Admission cases required of the snapshot/companion milestones, none of which FND-01 implements: N then N+2; exact duplicate without a second event; same sequence with a different manifest conflicting; a lower unseen sequence not becoming current; an older retained identical retry never replacing the latest; a crash between acceptance and acknowledgement; stale epoch refusal; and a continuing sequence after an epoch transition.

## Epoch transition

The lead/coordinator selects a new baseline after accepted Git integration. Pause candidate selection, confirm the new baseline's availability in the server's private Git store, mark old evidence historical and require each session to reconcile against the new epoch. Do not silently advance B because one developer pulled main. Multiple laptops may transition at different times; show which participants are still on the old epoch.

## Local safety

Use Git subprocess argument arrays with timeout/output limits and sanitized environment. Never execute source-controlled hooks or change the user's index/refs. Snapshot assembly uses private indexes and Git objects. Agent source transport for developing Cocurrent is distinct from this product's runtime blob transport; see coordination/WORKTREES.md for branches/bundles.
