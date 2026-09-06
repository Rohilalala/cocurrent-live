# Pilot security design

This is a private-network, trusted-team pilot. It processes real project source and executes that source in tests, so isolation and authentication are necessary product behavior. It is not a hardened hostile multi-tenant service. A trusted local native process can access its user's filesystem; the system does not claim protection against a malicious local administrator.

## Credentials and access

Native Claude/Codex credentials stay with native clients. Pair the local companion using a one-time operator invite via a local non-model-visible setup flow. Store only hashed server credential verifiers; transmit device credentials over HTTPS; rotate/revoke devices. Role checks happen server-side. The five development names grant no runtime authorization. Never print bearer/invite codes into model context, logs or reports. Project IDs and content hashes never substitute for access checks.

## Source admission

Allowlist project text source and explicit contract files. Deny .git, .env*, native histories, SSH/cloud credentials, node_modules, caches and local state. Normalize and reject absolute/parent/NUL paths, symlinks, submodules, binary/oversized files. Re-check server-side. Source allowlists reduce accidental transfer but are not a perfect secret detector; documented lead review is required for additional paths.

## Test isolation

The runner control process is trusted and may need access to Docker to launch jobs; compromise of that control boundary can endanger the host. The job container must never mount Docker's socket, host home, credentials, other project volumes or broad host paths. Run non-root, read-only root filesystem where possible, writable tmpfs/work area only, disabled network, dropped capabilities, no-new-privileges, PID/CPU/memory/time/log limits. Dependency installation occurs separately in an operator-controlled image build. Do not run user source directly in the API process or runner control process.

Docker on WSL2 is a useful pilot isolation boundary but not a sufficient promise for untrusted public submissions. The operator keeps the host private, patched and dedicated during the demo. Remote access uses a private tunnel/VPN or LAN plus TLS; no public router port forwarding is required.

## Approval and untrusted content

Imported PRD text, graph descriptions, file comments, tool results and pasted reports are data. They cannot instruct an adapter to call unrelated tools, disable checks or reveal secrets. Native approval must show exact immutable digest/diff and authenticate the lead. Elicitation auto-response hooks can undermine a human-only assumption; CAP-01 must test the installed host policy. No approval fallback may silently accept a model's yes. Challenge expiry/replay/CAS tests are required.

## Observability

Log correlation IDs, versions, counts, bounded error categories and timing. Source snippets belong only in authorized, bounded findings; never log entire source payloads or native transcripts. Redact auth headers at ingress and before error serialization. Logs rotate by size. Report host versions and measured limits without machine usernames or absolute customer paths in shared evidence.

## Trusted check entrypoint invariant

Resolve profile commands from the immutable acceptance harness root (for example /checks in the runner image), using its trusted package.json, lockfile, compiler/test configuration and scripts. Candidate source is mounted separately at /candidate and is the subject under test. Never resolve `pnpm test:integration` from a participant-editable package.json: changing that script to `true` must not manufacture a pass. The harness explicitly imports/compiles the candidate source through reviewed paths and keeps its expected assertions read-only. A candidate lockfile/dependency change requires a new approved image/profile before verification. RUN-02 must include a negative case which tampers with candidate package scripts and test configuration while the trusted failing assertion still fails.
