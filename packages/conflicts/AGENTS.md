# Purpose
Deterministic live conflict analysis between concurrent sessions' in-progress work (docs/conflict-engine). Pure library plus a local CLI; no database or model. The server's compare process calls `analyzePair` with `types: false` (never the checkers).

# Run / test
From this directory with the pinned toolchain (Node 24.20.0, pnpm 10.11.0): `pnpm build`, `pnpm typecheck`, `pnpm test` (build first: the worker tests run `dist/worker-entry.js`).
Latency: `pnpm build && node bench.mjs ../../apps/server src/collab/verification.ts presenceOf src/collab` (build the workspace first so imports resolve).

# Debug
Run `cli.js watch` in a terminal: each analysis prints per-layer timings and new finding ids. Findings are deterministic; rerun `analyzePair` with the same overlays to reproduce an id.

# Landmines
- Notices reach another agent's context: every repository-derived field goes through `render.ts` quoting. Never interpolate raw paths, symbols or compiler messages.
- Capture must not run repository-configured programs: only `git ls-tree` / `ls-files` with fsmonitor off; never `git diff`/`status` on a session worktree (they run clean filters).
- Read files only through `readContained` (no symlinks, contained real path, same inode).
- `Workspace` needs an absolute real root; a second spelling of a path loads files twice and fakes rootDir errors.
- Findings are advisory; nothing here blocks a tool or changes verification.
- An export change is reported only where the name is imported (`usesExport`, each adapter's `uses`); a comment or another value's member must stay silent, and a changed file that does not parse is listed in `unparsed`, never judged.
- `module.exports` in a `.js` file has export names only under `module: nodenext`.
- A removal is concluded only when the name is really gone: not behind an unread `export *` (`hidesNames`), and not when the other side's own copy lacks it too. Renamed only when exactly one new name has the same body.
- Disk views (`views.ts`) must be returned as real paths: checkers report real paths and macOS `/var` is `/private/var`; mismatched spellings silently disable subtraction.
- Checker arguments that name repository files are prefixed `./` so a file named like an option is never read as one.
- Combined checker errors are kept only for files that depend on both sessions' changes; Go also reports imported packages it compiled.
- Tree-sitter grammars must load in `web-tree-sitter` 0.27 (ABI 15): use each language's official package (it ships a .wasm); the `tree-sitter-wasms` bundle fails to load. Call `loadLanguages()` before analysis (the worker does); without it only TypeScript and text are analysed.
- L2 checks only files reached by BOTH sessions' changes; global declarations (ambient types, module augmentation) are not followed.
- Workspace packages resolve to source via their package.json `exports`/`types` mapped from the unit's outDir to its rootDir; a package without that mapping falls back to `<rootDir>/index.ts`.

# Last updated
2026-12-29
