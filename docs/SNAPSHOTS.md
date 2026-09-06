# Snapshot and synchronization specification

## Scope
Owner: aditya-jee. Mandatory PRD-02, PRD-08, PRD-11; invariants INV-01, INV-03, INV-06.
A snapshot is a full overlay of eligible saved source relative to one pinned epoch base B. It is not a stream of patch hunks and it is not merely the dirty diff from HEAD.

## Epoch preparation
Lead supplies an ordinary Git repository at base B to the team runner and enrolls an explicit source allowlist. For a local pilot use a local clone or a Git bundle of the synthetic demo repository. Remote GitHub access is unnecessary.
Runner imports through a private repository with its own config; never copy source .git/config, hooks or credential helpers. Verify B exists and the baseline source tree hash matches the enrolled epoch. The server stores B and the allowlist/config hash.
Every participant has B locally. Require git merge-base --is-ancestor B HEAD to pass. A commit descendant of B is allowed. A checkout where B is not an ancestor is blocked until a lead starts a new epoch. Do not auto-rebase.
Git objects needed to reconstruct B reside on the runner before accepting a project as ready. V1 supports SHA-1 Git repositories only; SHA-256 repository object format requires a contract revision. Snapshot manifests do not carry executable commands or arbitrary remote clone URLs.

## Capture algorithm
Use watcher events as hints; periodically reconcile tracked and eligible untracked source with Git. Check Git after branch changes and reconnect. No assumption that watcher delivery is complete.
Use a private temporary Git index initialized to B in a private capture repository sharing only required objects. Populate with actual eligible saved-file contents, not the participant index. Alternatively build the manifest directly by comparing eligible filesystem bytes with B; FND contracts do not depend on the mechanism.
Reconstruct baseline file inventory, scan eligible source, and hash actual bytes. Include descendant committed changes, tracked unstaged/staged changes as currently saved on disk, eligible new files, executable-bit changes and deletions. The index's staged version is deliberately not a second working state.
Record HEAD and generation before scan; compare after. Stat/hash touched files again. If changed during capture retry at most twice; then emit provisional snapshot and retry after quiet. A stat-only check is insufficient when size/timestamp can be unchanged.
The backend accepts provisional observations for advisory UI; verification schedules stable captures. Continuous writes remain “changing / not yet checked.” Do not freeze the developer.

## Manifest rules
Paths use POSIX separators, are relative to enrolled root, sorted by UTF-8 byte order and unique. Preserve case; on case-insensitive hosts reject collisions and explain.
Reject absolute paths, empty components, dot/dotdot, NUL/control characters, backslash, .git components, and out-of-root realpaths. V1 rejects symlinks, submodules, LFS pointers and unsupported binary artifacts with visible diagnostics. Never follow a symlink to collect external files.
Source exclusions always include .claude/, .codex/, .agents/, .mcp.json, .cocurrent-local/, provider auth/config, .env and .env.*, private keys, .git, node_modules, runtime caches, coverage and build output. Default exclusion includes .env.example too; lead can explicitly enroll a reviewed sample later.
Scan allowlisted files for likely credential material before upload, but do not claim scanning guarantees no secrets. Enrollment preview lists paths and content categories for the human. Do not upload arbitrary prompt text or a whole home directory.
Limits: 2 MiB/file, 10 MiB changed bytes/snapshot, 2,000 entries, 256 KiB manifest, 240 UTF-8 bytes/path. Reject rather than truncate source.

## Blob protocol
SHA-256 lowercase hex of raw bytes. Immutable project-scoped store. Raw PUT endpoint capped at 2 MiB; server calculates hash and byte count itself. Replaying the same blob is safe. Knowing another project's hash gives no access.
Write a temporary blob, verify and atomically promote. A manifest is accepted only when all referenced blobs exist and match project, size and hash.
A deletion entry has no blob or size. An upsert has hash, size and executable bit. Empty files are valid upserts.
No source content in normal event envelopes; alerts carry paths and IDs. Fetch detailed excerpts only with scoped authorization.

## Local durability
SQLite transaction: snapshot manifest + blob references + pending upload row + next session revision. Before publishing, local blobs are durable. Keep revision persistent across process restarts. A recreated session gets a new sessionId.
After successful server acceptance, record acknowledgment transactionally. Crash recovery retries the same idempotency key.
Coalesce unpublished snapshots to the newest complete state, preserving any referenced evidence. Never publish a partial series as if it were an atomic snapshot.
For SSE apply event and cursor in one SQLite transaction. A duplicate sequence is harmless. Unknown schema version or missing sequence requires resync.

## Retention
Default keep current accepted snapshots, all candidate-referenced snapshots and latest local pending snapshot. Pilot automatic garbage collection is disabled until the lead confirms its retention policy. No destructive cleanup of participant files. Source/evidence removal is an explicit administrative action.

## Tests
New file, deletion, rename represented by remove/upsert, empty file, executable bit, descendant commit, staged-vs-saved distinction, base mismatch, capture race, atomic editor save, watcher missed event, denied symlink/path, oversized source, dropped upload, replay, hash mismatch and process restart.
Before and after every capture compare participant HEAD, refs, index bytes and worktree bytes. The intentional developer change is the only permitted difference.
