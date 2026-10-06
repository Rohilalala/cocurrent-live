# Purpose
Deterministic live conflict analysis between concurrent sessions' in-progress work (docs/conflict-engine). Pure library plus a local CLI; no server, database or model.

# Run / test
From this directory with the pinned toolchain (Node 24.20.0, pnpm 10.11.0): `pnpm build`, `pnpm typecheck`, `pnpm test`.
Latency: `pnpm build && node bench.mjs ../../apps/server src/collab/verification.ts presenceOf src/collab` (build the workspace first so imports resolve).

# Debug
Run `cli.js watch` in a terminal: each analysis prints per-layer timings and new finding ids. Findings are deterministic; rerun `analyzePair` with the same overlays to reproduce an id.

# Landmines
- Notices reach another agent's context: every repository-derived field goes through `render.ts` quoting. Never interpolate raw paths, symbols or compiler messages.
- Capture must not run repository-configured programs: only `git ls-tree` / `ls-files` with fsmonitor off; never `git diff`/`status` on a session worktree (they run clean filters).
- Read files only through `readContained` (no symlinks, contained real path, same inode).
- `Workspace` needs an absolute real root; a second spelling of a path loads files twice and fakes rootDir errors.
- Findings are advisory; nothing here blocks a tool or changes verification.

# Last updated
2026-10-06
