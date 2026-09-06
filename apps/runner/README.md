# apps/runner

Private Git assembly and constrained check execution for Cocurrent verification.
Owner: Aditya 2 (RUN-01..03). See docs/VERIFICATION.md and docs/SECURITY.md.

## Status

| Stage | State |
|---|---|
| Private assembly of participant snapshots (RUN-01, first milestone) | Proved in `proof/`, see below |
| identical-change / delete-modify / three-participant ancestry (RUN-01) | Proved in `proof/` |
| Constrained Docker job execution, trusted harness entrypoint (RUN-02) | Not started |
| Cancellation, supersede, network isolation, resource measurement (RUN-03) | Not started |

No container, scheduler or check execution exists yet. A clean assembly is textual
compatibility only; it is not semantic correctness.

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
