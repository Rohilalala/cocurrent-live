# aditya-2 — materialize the private assembled tree — READY_FOR_REVIEW

**Scope: `PREPARATORY_TREE_MATERIALIZATION_ONLY`.** Not RUN-02 acceptance, not container work.
Ticket is `RUN-02` because AgentReport permits only existing IDs.

| | SHA |
|---|---|
| Foundation (`baseCommit`) | `c525557a59b91c36652052776110afe033afdf37` |
| Prior source (I1 correction) | `86239e763a225d812ad0c0cd3c3a33c9319586c6` |
| Prior final/report HEAD | `25210df7e626daafc87c49819d72bc8ab35bb933` |
| **Implementation (tested)** | **`e599a361006cc102fefcb6566e6cf3dc7b94b421`** |

Clean tree at start; guides and memory read first. Inventory audit and supervisor audit **not**
redone. `trusted-inventory.ts`, `process-supervisor.ts` and `proof/assembly.mjs` byte-untouched by
this commit. All earlier reports preserved.

## Actual API

```ts
materializeTree({
  store: string,              // absolute path to the PRIVATE bare store
  tree: string,               // FULL hex object id of a tree, never symbolic
  destinationParent: string,  // absolute, caller-owned private storage
  destinationName: string,    // single path segment, created exclusively
  limits: { maxFiles, maxFileBytes, maxTotalBytes },   // positive safe integers
}): { tree, destination, files: [{ path, mode, oid, size }], fileCount, totalBytes }

isSafeTreePath(candidate): boolean
class MaterializationError { code, partialDirectory }
```

Codes: `store_not_absolute`, `parent_not_absolute`, `invalid_destination_name`, `tree_not_full_oid`,
`invalid_limit`, `object_missing`, `object_not_tree`, `unsafe_path`, `duplicate_path`,
`path_prefix_conflict`, `unsupported_entry_type`, `unsupported_mode`, `invalid_object_id`,
`invalid_object_size`, `too_many_files`, `file_too_large`, `total_too_large`, `destination_exists`,
`destination_unusable`, `object_size_mismatch`, `materialization_failed`.

I inspected `assemble`, `treeEntries` and `readAssembled` first and reused `treeEntries` (NUL-aware)
plus the bounded `git()` helper rather than adding a parallel lister. `readAssembled` re-lists the
tree per call, so blobs are read by the oid `treeEntries` already returned.

## Design points

- **Identity.** A full hex object id only. A branch, tag, `HEAD^{tree}` or abbreviated id is refused,
  because it can move underneath a job between selection and materialization. Object type is verified
  before any write; the input tree identity is returned verbatim.
- **Exclusive destination.** Created with `mkdir` non-recursive under a caller-supplied parent. An
  existing directory is never overwritten, reused or removed. No participant worktree, index, ref or
  HEAD is touched.
- **Complete preflight.** The whole entry inventory is validated *before the destination exists*, so a
  refusal cannot leave a half-written directory.
- **Limits are local.** Caller-supplied `maxFiles` / `maxFileBytes` / `maxTotalBytes`, positive safe
  integers. Deliberately **not** the 20MB overlay cap and not a wire-policy change.
- **Raw bytes only.** No filter, hook, checkout script, shell archive extraction or candidate program.
  Git runs through the existing bounded argv/sanitized-environment helper.
- **Mid-write failure throws** with `partialDirectory` naming the half-written directory for operator
  cleanup — never reported as materialized, never silently deleted, nothing outside it removed.
- **Storage ownership, stated:** caller-owned private storage must not be mutated by a participant
  during materialization. There is no portable atomic `openat` sandbox here and none is claimed.
- A directory suitable for mounting is **still not** a read-only mount, isolation or approval.

## Evidence — 14 tests, real stores and real participant fixtures

Built with the existing assembly helpers; **no assembly change was made to simplify tests**.

**Byte/mode/path inventory** verified two independent ways — against literal written-out expectations
*and* against the exact Git tree:

```
100644 docs/note.md
100644 src/empty.ts     (0 bytes, materializes empty)
100644 src/plain.ts
100755 src/run.sh       (executable bit preserved)
```

**Cumulative three-participant assembly:** every contribution present (`session.a` edit, `session.b`
edit, `session.c` new file), `session.c`'s deletion honoured, and an untouched executable keeps mode
`100755`.

**Preservation:** participant HEAD, branch, refs, reflog, index bytes and every working file
byte-identical across materialization.

**Refusals, each asserting no destination is created:** symbolic/abbreviated identity (`HEAD`,
`refs/private/baseline`, `<commit>^{tree}`, `main`, 12-char prefix); missing object; a commit and a
blob given where a tree is required; symlink entry (`unsupported_mode` — it lists as type `blob`) and
gitlink entry (`unsupported_entry_type` — type `commit`); every unsafe path shape; invalid limits
across `0`, `-1`, `1.5`, `NaN`, `Infinity`, unsafe integer; file-count, per-file and total limits
exceeded, **with the exact total accepted at the boundary**; bad store, parent and destination name;
and an existing destination left byte-identical with its pre-existing file intact.

**Mid-write failure:** a deterministic injected `writeFileSync` failure on the second file throws
`materialization_failed`, names the partial directory, leaves it in place with exactly the first file
written, and removes nothing else. A separate case shows an unwritable parent yields
`destination_unusable` with `partialDirectory: null` and no destination at all.

**Measured, not assumed:** `git update-index` prints `Ignoring path .git/...` and silently drops the
entry (producing the empty tree `4b825dc…`), so a tree cannot carry a control-directory path by that
route. The `unsafe_path` guard is therefore defence in depth and is covered directly by the predicate
test rather than by an unreachable end-to-end assertion.

## Commands and exits

Node **v24.20.0**, git 2.50.1 (Apple Git-155), Python 3.14.7 / jsonschema 4.26.0 from this worktree's
`.venv-planning`. Isolated `TMPDIR`, offline, no installs. Suite run once after the final source
change. No sibling worktree's `node_modules` borrowed.

| Command | Exit | Result |
|---|---|---|
| `apps/runner/proof/run-proof.sh .venv-planning/bin/python` | 0 | **184/184** (170 retained + 14 new); parity 39/38 |
| `node --test apps/runner/src/materialize-tree.test.mjs` | 0 | 14/14 |
| `python3 scripts/validate_pack.py` | 0 | passed |
| `python3 scripts/simulate_graph.py` | 0 | passed |
| `.venv-planning/bin/python scripts/validate_schemas.py` | 0 | passed |
| `git diff --check c525557… HEAD` | 0 | passed (repeated after the report commit) |
| `pnpm typecheck` / lint / build | — | **not_run** — no workspace, manifest, lockfile or tsconfig; **type stripping is execution, not typechecking** |
| Docker/image pull, build or run; harness execution; container isolation; candidate execution | — | **not_run** — none performed |

## Next container-wiring gaps

1. **Read-only mounting.** The materialized directory is writable and ordinary. Mounting the candidate
   read-write and the trusted tree **read-only and separately** is a container property, unimplemented.
2. **Immutable trusted root.** Still the prerequisite that closes the directory-replacement race the
   inventory verifier explicitly does not close.
3. **Verify inside the container**, not only on the host, before execution.
4. **Image identity** (`runnerImageDigest` still a placeholder; `.Id` was an OCI index on the observed
   containerd daemon) and the undecided aggregate `fixtureDigest` pre-image.
5. **Container invocation and cancellation** — the supervisor bounds a host process; killing a Docker
   CLI is not cancelling a container.
6. **Server-resolved job/attempt, evidence ingestion, freshness (G12), exclusions (G13)**; `Finding`
   mapping stays with Priyanshu; `candidateIdentity` remains provisional and untouched.

## Status

**READY_FOR_REVIEW** for this scoped step. New observations are mine, not coordinator acceptance.
Stopping — no polling, no further task, no message to the other session.
