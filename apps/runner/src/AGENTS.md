# Purpose
Runner-owned executable primitives in strict TypeScript ESM. Currently one module:
`process-supervisor.ts`, a bounded host-subprocess supervisor. This is PREPARATORY work for later
runner integration, separate from the private-assembly proof in `apps/runner/proof/`.

# Ownership
Aditya 2. Read the root AGENTS.md, apps/runner/AGENTS.md and docs/REPOSITORY-MAP.md before editing.

# Run / test
From repository root, on Node 24.20.0:
```sh
node --test apps/runner/src/process-supervisor.test.mjs
apps/runner/proof/run-proof.sh .venv-planning/bin/python   # includes this suite
```
No dependency, no package manifest, no tsconfig, no network, no installs. Node executes the `.ts`
module by type erasure at runtime; that is EXECUTION ONLY and is not a typecheck. `pnpm typecheck`,
lint and build remain unavailable until the shared workspace is accepted.

# Debug
Every failure names the actual child pid and the observed exit/signal. `ProcessResult.cleanup.detail`
carries the reason a group could not be established as gone. Synthetic child programs live in
`synthetic-children.mjs`; each test materialises them into its own fresh scratch directory.

# Landmines
- This is NOT a sandbox and NOT candidate isolation. Bounding a host process proves nothing about
  container isolation. It may later launch the Docker CLI, but killing a Docker CLI is not
  cancellation of a container. Never present it as either.
- It is trusted-caller-only. Do not expose it as a participant command API, and never run participant
  source, candidate check scripts or anything read from a candidate `package.json`.
- `shell: false` always, argv arrays only, never a shell command string. The executable and cwd must
  be absolute and the cwd must exist.
- The child environment is exactly what the caller supplies; ambient `process.env` is never merged.
  The one measured exception is `PLATFORM_INJECTED_ENV_KEYS`: on darwin the OS adds
  `__CF_USER_TEXT_ENCODING` to the child even with `env: {}`. That is injection in the child, not
  propagation by this module, and the distinction is asserted by test.
- `TerminationReason` is LOCAL PROCESS LIFECYCLE ONLY. Never map it onto shared candidate
  passed/failed/incomplete/superseded, and never infer a verdict from output text.
- Preserve the ACTUAL exit code and signal even when cancellation or a timeout raced a normal exit.
  Never synthesise exit 137 from a SIGKILL.
- Only the POSIX process group this invocation created (`detached: true`, signalled as `-pid`) is ever
  signalled. Never signal a caller-supplied pid and never locate a process by name. A descendant that
  deliberately escapes the group is outside this primitive's guarantee.
- Resolve once, on `close` — after termination AND stdio teardown. A successful spawn, a stdout EOF or
  a delivered SIGTERM are none of them completion. Clear every timer and listener on every path.
- Parameter properties, enums and other non-erasable TypeScript are rejected by Node's strip-only
  mode. Keep the module erasable.
- Out of scope here on purpose: queueing, concurrency, retries, attempt/candidate identity,
  persistence, trusted-harness import, images and shared evidence mapping.

# Last updated
2026-09-06
