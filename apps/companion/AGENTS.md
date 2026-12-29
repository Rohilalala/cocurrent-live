# Purpose
Owns apps/companion responsibilities defined in docs/REPOSITORY-MAP.md.

# Ownership
Aditya 3, successor to Aditya Jee, operating the existing `aditya-jee` assignment. The machine-readable
assignment ID stays `aditya-jee` in reports, STATUS and coordination paths because the approved schema
enumerates it. Read the root AGENTS.md and docs/REPOSITORY-MAP.md before editing.

# Run / test
Real watcher tests (need `chokidar` installed): from `apps/companion/`, `pnpm test`.
They do NOT run from the bare agent worktree; that is a genuine NOT_RUN, never a reason to substitute
`notifySaved` for a real event.
Companion proof harness (offline, zero dependencies): `apps/companion/proof/run-proof.sh`,
which runs the four `node --test` suites then validates the emitted snapshots
against `specs/protocol.schema.json#/$defs/Snapshot`. See apps/companion/proof/AGENTS.md.
From repository root: `python3 scripts/validate_pack.py` and `git diff --check`.
Full schema checks: `python3 scripts/validate_schemas.py` after installing requirements-planning.txt in a virtual environment.
Runtime package commands are targets in docs/ENGINEERING.md; they become available after FND-01.

# Debug
Read evidence/STATUS.md, your own coordination/agents memory, and the exact failing command output.
Keep source, credentials, local paths, and native transcripts out of committed diagnostics.

# Landmines
- `src/changes.mjs`: a path is a person's change only if THEY made it differ (CONFLICT-1; the rules are ARCHITECTURE §12a, `test/changes.test.mjs` holds the Git cases: add one before changing a rule). All its git work is asynchronous: a synchronous call there stops heartbeats. Telling the server never blocks a save; what is refused is told again after a heartbeat.
`apps/companion/package.json` is the package boundary the workspace glob `apps/*` expects, and it is the
only manifest in this tree. `apps/companion/proof/` must still NOT get one of its own.
Adding that manifest brought this package into the root oxlint scope; keep it at zero findings.
`apps/companion/proof/` is a labelled proof harness, not the production companion: no transport, no local
SQLite cache, no sequence persistence. The production companion (M4) is `src/` (see src/AGENTS.md), started
by `cocurrent-pilot companion`; it wraps `demo/index.mjs` rather than re-implementing capture. Do not cite it as product end-to-end evidence. Its repeat-capture
suite proves EXPLICIT full-scan recovery, never watcher timing or reconnect.
Only edit dispatched paths. Never treat examples, simulated results, or a plan as implemented behavior.
Do not publish, push, deploy remotely, delete data, or merge a PR without the authorization described in your dispatch.
Create a directory guide before adding source in a new directory. Keep per-agent reports separate.

# Last updated
2026-12-29
