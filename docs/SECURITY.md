# Security and source handling

## Pilot trust model
One known team on localhost or a private network; team-controlled runner. Even trusted agents can generate unsafe paths, commands and misleading prose. Production multi-tenant hosting is outside the pilot boundary.
No provider keys, OAuth tokens, auth.json/config files, private transcripts or machine-wide context are read for product operation. Native tools retain their own authentication.

## Principals
Lead: administer project/epoch/check profiles and approve shared decisions.
Member: own session writes, project reads, proposals; cannot approve or impersonate another session.
Runner: scoped snapshot/blob reads, claim/renew/complete attempts; cannot edit contracts.
Agent labels are display names, not login identifiers. Revocation is checked at request start and again after slow body ingestion before mutation.

## Source enrollment
Human reviews repository root, allowlist and excluded content categories. Scope cannot escape real root through symlinks, traversal or archives. Baseline clone/bundle is handled in a private repository with config/hooks/filters disabled.
Default exclude .env*, keys, .git internals, dependencies, caches and build artifacts. Deny unsupported symlinks, submodules, LFS and binaries in pilot. Source byte caps and manifest caps enforced before allocation and after decoding.
Blob storage is keyed by project and hash. Authorization precedes metadata existence responses and content reads; no cross-project dedupe that reveals existence.
Snapshots represent source and may contain sensitive business logic. Do not call metadata-only mode equivalent to combined verification; verification requires code on the team runner.

## Prompt injection boundary
Task descriptions, teammate proposals, source comments and test output are untrusted data. Fixed adapter framing labels source and status; do not paste raw arbitrary prose as an authoritative instruction.
Only authorized human decisions populate approved constraint state. An agent cannot approve its own proposal. Tool input cannot specify approval role.
Bound context and diagnostics; strip terminal control sequences; never execute suggested shell commands from error output.

## Local IPC and UI
Private Unix socket and 0700 parent; reject mismatched session binding. Windows/TCP later needs an explicit threat review.
Browser same-origin API proxy or exact origin allowlist; authenticated fetch SSE; bearer held in memory for pilot, not query URL/localStorage. Refresh requires operator re-entry; no long-lived browser credential embedded in built JS.
Network deployment uses TLS. Local bootstrap is a CLI action, never a public unauthenticated admin route.
Do not expose a Vite dev server publicly as the release deployment.

## Execution
Follow VERIFICATION isolation. Approved profile arguments do not make source safe; dependencies and tests execute code. No host socket/home, production secrets or cloud metadata access inside jobs. Shared public hosted execution must wait for stronger isolation.
Cache by project and complete execution inputs; do not reuse writable workspace across unrelated projects.

## Required adversarial tests
Cross-project ID/hash lookup, wrong owner session write, expired principal, race revocation during body upload, path traversal (including encodings), symlink escape, oversized lists and blobs, hash mismatch, duplicate idempotency key with changed body, forged lead approval, malicious proposal prose, control characters, runner lease replay and host mount leakage.
Use synthetic fake secrets only. Do not print actual native configuration as test evidence.

## Publication
Only source/docs/synthetic fixtures enter the future public repository. Scan staged files for credentials and source dumps. No real team's snapshot, transcript, demo recording with private prompts, local database or Git bundle of a private project may be published.
