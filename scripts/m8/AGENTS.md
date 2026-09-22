# Purpose
M8 readiness harnesses that run outside the test suites: the A47 clean-clone installation proof, the A46 five-participant capacity run and the A48 leakage audit. Each writes its own evidence file and changes nothing outside its temporary directory and its own disposable database.

# Ownership
Aditya (MCP collaboration milestone M8). Read the root AGENTS.md, scripts/AGENTS.md and docs/mcp-collaboration/{PLAN,ACCEPTANCE,STATE}.md before editing.

# Run / test
With the pinned toolchain (Node 24.20.0, pnpm 10.11.0) and a disposable PostgreSQL:
`COCURRENT_TEST_DATABASE_URL=… node scripts/m8/a47-clean-clone.mjs --sha <commit> --out <dir>`
A46 is a Vitest project, not a script (`apps/server/test/collab-m8-capacity.capacity.ts`); it needs Docker running, a built workspace and a database of ITS OWN, because other suites reset the shared schema and would invalidate the measurement:
`COCURRENT_TEST_DATABASE_URL=… COCURRENT_A46_MINUTES=15 COCURRENT_A46_EVIDENCE=<file> corepack pnpm --filter @cocurrent/server test:capacity`
(`COCURRENT_A46_EVIDENCE` is a file; the raw samples are written first, beside it, as `<file>.samples.json`.)
A48 is an e2e test: `COCURRENT_TEST_DATABASE_URL=… COCURRENT_A48_EVIDENCE=<file> COCURRENT_A48_CONTAINER=<postgres container, default cc-mcp-collab-postgres-1> corepack pnpm --filter @cocurrent/server exec vitest run --project e2e test/collab-m8-leakage.e2e.ts`
Without `COCURRENT_TEST_DATABASE_URL` both suites SKIP rather than pass.

# Debug
`a47-clean-clone.mjs` prints `PASS`/`FAIL` per check and writes its report to `<out>/run-<n>/a47-evidence.json` — each run in its own directory, with its own generated `fixture-server.mjs`, and it prints both paths at the end; a failure names the check and the raw command output stays in that run directory. A46 and A48 report through Vitest and write evidence only when their own `COCURRENT_A4x_EVIDENCE` file is set. Keep credentials, absolute home paths and native transcripts out of anything committed.

# Landmines
- These harnesses create their own databases and temporary directories. They never drop a database they did not create, never delete a worktree and never touch the user's real `~/.claude`, `~/.codex` or `~/.config`. Every CLI process A47 starts has HOME inside its own directory; the real client files are inventoried before and after, their unrelated byte changes are recorded (the operator's own client session writes `~/.claude.json` continuously, so byte equality there is not attributable), and the assertion is that no Cocurrent content appeared in any of them.
- A fixture server started here has an allow-all join policy (HD-B is open). It is labelled as a fixture everywhere it appears, and it never proves production policy.
- Nothing here launches a native Claude or Codex model session. A hook binary fed simulated stdin, and an isolated Codex trust fixture, prove their own file behaviour only.
- Capacity numbers are only comparable with their recorded hardware, SHA and workload; copy those fields with any number you quote.

# Last updated
2026-09-20 (review 22: the capacity invocation is a Vitest project, and it needs its own database)
