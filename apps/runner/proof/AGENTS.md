# Purpose
Node-stdlib proof of the private Git assembly primitive for RUN-01, first milestone.
It is a labelled proof of the runner's assembly semantics, not the production runner
architecture, and it will be ported into the TypeScript package once FND-01 lands.

# Ownership
Aditya 2. Read the root AGENTS.md, apps/runner/AGENTS.md and docs/REPOSITORY-MAP.md before editing.

# Run / test
From repository root:
```sh
node --test apps/runner/proof/assembly.test.mjs
```
No dependencies, no network, no Docker. It creates synthetic repositories under the
OS temp directory and removes them; it never reads or writes a real user checkout.
Repository-wide planning checks stay `python3 scripts/validate_pack.py` and `git diff --check`.

# Debug
`node --test --test-reporter=spec apps/runner/proof/assembly.test.mjs` prints per-assertion detail.
Every git invocation is an argv array; `GitError.detail.argv` carries the exact failing command.
Fixture repositories are removed on success — comment out the `rmSync` in the failing test to inspect one.

# Landmines
- `git.mjs` is the only place that spawns git. Keep argv arrays, timeouts, output caps,
  `--git-dir`, the sanitized environment and `core.hooksPath=/dev/null`. Never add a shell string.
- Never point a write command at a participant repository. `importBaseline` is the single
  participant read and must stay a local read-only fetch.
- `merge-tree` exit 1 is a real conflict. Never return its tree as an assembled result.
- Snapshot input is untrusted: `validateSnapshot` runs before any object is written.
- A clean assembly is textual compatibility only. It is not semantic correctness and
  proves nothing about container isolation or check execution (RUN-02/RUN-03).

# Last updated
2026-09-06
