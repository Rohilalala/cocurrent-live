# Purpose
M8 readiness harnesses that run outside the test suites: the A47 clean-clone installation proof, the A46 five-participant capacity run and the A48 leakage audit. Each writes its own evidence file and changes nothing outside its temporary directory and its own disposable database.

# Ownership
Aditya (MCP collaboration milestone M8). Read the root AGENTS.md, scripts/AGENTS.md and docs/mcp-collaboration/{PLAN,ACCEPTANCE,STATE}.md before editing.

# Run / test
With the pinned toolchain (Node 24.20.0, pnpm 10.11.0) and a disposable PostgreSQL:
`COCURRENT_TEST_DATABASE_URL=… node scripts/m8/a47-clean-clone.mjs --sha <commit> --out <dir>`
`COCURRENT_TEST_DATABASE_URL=… node scripts/m8/a46-capacity.mjs --minutes 15 --out <dir>` (needs Docker running and a built workspace)
A48 runs as an e2e test instead: `COCURRENT_TEST_DATABASE_URL=… corepack pnpm --filter @cocurrent/server exec vitest run --project e2e test/collab-m8-leakage.e2e.ts`

# Debug
Each harness prints `PASS`/`FAIL` per check and writes `<out>/*-evidence.json`. A failure names the check; the raw command output stays in that directory. Keep credentials, absolute home paths and native transcripts out of anything committed.

# Landmines
- These harnesses create their own databases and temporary directories. They never drop a database they did not create, never delete a worktree and never touch the user's real `~/.claude`, `~/.codex` or `~/.config`. Every CLI process A47 starts has HOME inside its own directory; the real client files are inventoried before and after, their unrelated byte changes are recorded (the operator's own client session writes `~/.claude.json` continuously, so byte equality there is not attributable), and the assertion is that no Cocurrent content appeared in any of them.
- A fixture server started here has an allow-all join policy (HD-B is open). It is labelled as a fixture everywhere it appears, and it never proves production policy.
- Nothing here launches a native Claude or Codex model session. A hook binary fed simulated stdin, and an isolated Codex trust fixture, prove their own file behaviour only.
- Capacity numbers are only comparable with their recorded hardware, SHA and workload; copy those fields with any number you quote.

# Last updated
2026-09-20
