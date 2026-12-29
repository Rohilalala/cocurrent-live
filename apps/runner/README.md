# apps/runner

Private Git assembly and constrained check execution for Cocurrent verification.
Owner: Aditya 2 (RUN-01..03). See docs/VERIFICATION.md and docs/SECURITY.md.

## Status

`src/demo-runner.ts` runs a room's check for real: it assembles the saved work on the starting
commit, writes it out, verifies the trusted files and runs one trusted harness in a locked-down
container. `checkProfileViolation` is the gate it applies (exported, so a server can apply it at
startup, with the content of `check.json`); [docs/VERIFICATION.md](../../docs/VERIFICATION.md#check-profile)
states the rule and the limits. `src/check-harness.mjs` is the harness an operator starts from;
`src/check-file.ts` reads its `check.json` and lays out the project it runs on;
`src/check-reporter.mjs` is the report `node --test` needs for `minPassed`. `recipes/` has one tried check per language, for
other than JavaScript and TypeScript (each built and run by `.github/workflows/recipes.yml`). The trusted folder holds
exactly the listed files: anything else in it refuses the check.

```sh
pnpm --filter @cocurrent/runner test            # no Docker
pnpm --filter @cocurrent/runner test:container  # real containers
```

The names with "demo" in them are history, not a restriction.

## Proof package

`proof/` is a Node-stdlib (ESM, no dependencies) proof of the assembly primitive,
written while the shared TypeScript workspace from FND-01 is pending. It is labelled
a proof, not a second production architecture, and its module boundaries
(`git.mjs` / `assembly.mjs` / `candidate.mjs`) are the ones intended for the port.

```sh
node --test apps/runner/proof/assembly.test.mjs
```

- `git.mjs` — the only git subprocess boundary: argv arrays, explicit `--git-dir`,
  sanitized environment, `core.hooksPath` disabled, timeout and output caps.
- `assembly.mjs` — snapshot validation, private bare object store, read-only baseline
  import, synthetic commit per participant through a private `GIT_INDEX_FILE`,
  deterministic sessionId-ordered assembly with ancestry preserved back to B.
- `candidate.mjs` — canonical JSON hashing, snapshot `manifestHash`, candidate identity.
- `fixtures.mjs` — synthetic participant repositories and complete overlay capture
  (committed descendant work plus saved dirty/new/deleted files, never `git diff HEAD`).

## Interface note

The candidate identity consumed by this runner and the deferred RUN-02 execution
contract are written up for Aditya in
`coordination/reports/aditya-2/RUN-01-01-interface-note.md`.
