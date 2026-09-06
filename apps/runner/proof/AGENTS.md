# Purpose
Node-stdlib proof of the private Git assembly primitive for RUN-01, first milestone.
It is a labelled proof of the runner's assembly semantics, not the production runner
architecture, and it will be ported into the TypeScript package once FND-01 lands.

# Ownership
Aditya 2. Read the root AGENTS.md, apps/runner/AGENTS.md and docs/REPOSITORY-MAP.md before editing.

# Run / test
From repository root:
```sh
apps/runner/proof/run-proof.sh          # all four suites, then the schema parity gate
node --test apps/runner/proof/assembly.test.mjs apps/runner/proof/admission.test.mjs \
  apps/runner/proof/layout.test.mjs apps/runner/proof/modes.test.mjs
.venv-planning/bin/python apps/runner/proof/schema_parity.py
```
The Node suites have no dependencies, no network and no Docker. They create synthetic
repositories under the OS temp directory and remove them; they never read or write a real
user checkout. `schema_parity.py` needs this worktree's own `.venv-planning` (jsonschema)
and proves the proof-only validator agrees with the real Draft 2020-12 Snapshot schema.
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
- Snapshot input is untrusted: `validateSnapshot` runs before any object is written, and it
  enforces the COMPLETE shared schema first, then the semantics the schema cannot express.
  A hash-valid snapshot is not a schema-valid one; never reintroduce a hand-picked field guard.
- `snapshot.baseCommit` is a participant claim. Admission compares it against the baseline
  PINNED in the private store by `importBaseline`/`pinRunnerContext`, never against mere object
  existence: fetching B brings every ancestor with it, so `cat-file -t` admits stale baselines.
- Index records are NUL-terminated (`update-index -z --index-info`) and built as Buffers.
  The newline form lets Git apply pathname unquoting, which silently renamed a file whose
  literal first byte is a double quote. Never go back to interpolated newline records, and
  never read a tree through `<tree>:<path>` revision syntax, which re-quotes too.
- `schema.mjs` is PROOF-ONLY. It interprets the authoritative `specs/protocol.schema.json`
  and throws on any keyword it does not implement. Replace it with the approved shared
  validator under an explicit dependency dispatch; do not let it reach a production hot path,
  and do not copy another owner's unreviewed source into it.
- `candidate.mjs` identity and canonicalization are PROVISIONAL, not accepted references.
- A LINKED worktree's `.git` is a FILE. Its private index is at `<commonDir>/worktrees/<name>/index`,
  never `<root>/.git/index` — assuming the latter throws ENOTDIR. Locate it with `resolveGitDirs`,
  which asks Git. Preservation fingerprints must cover both linked participants and the primary.
  Deliberate participant commits legitimately move common refs; only the runner interval must be inert.
- A rename needs no new wire operation: it is a `delete` of the source plus an `upsert` of the
  destination with the same bytes. Git's rename detection sees it through the synthetic commits.
  Conflicting renames of one baseline file surface as `CONFLICT (rename/rename)` with no tree.
- On a file/directory conflict Git relocates the loser to `<path>~<commit sha>`. That suffix is NOT
  stable across runs — assert the involved path prefix and the conflict class, never the mangled name.
- Only `100644` and `100755` are wire modes. `120000` (symlink) and `160000` (gitlink) are refused by
  schema admission for BOTH upsert and delete. That is admission coverage, NOT symlink or submodule
  support, and it says nothing about the filesystem the bytes came from: a sender relabelling a
  symlink's bytes as a regular file is not detectable from these fields. Never turn an unsupported
  source type into a deletion, and never add a wire mode to make one assemble.
- A mode-only change keeps the SAME blob oid, so byte equality cannot prove it. Assert the tree mode
  and the blob oid. `participantState` records the executable bit as well as the digest, because a
  chmod with unchanged bytes is a real participant-visible change.
- Manifest path order is Unicode CODE POINT order, not JavaScript's `<`, which compares UTF-16
  code units. The two disagree whenever a BMP character above U+D7FF meets an astral one:
  `src/\uFFFD.ts` sorts BEFORE `src/\u{1F600}.ts` by code point and AFTER it by code unit.
  `comparePathsByCodePoint` compares UTF-8 bytes, whose order IS code-point order and matches
  Python and the companion. It is PROVISIONAL pending the approved shared comparator. Any new
  path sort must use it; `assemble`'s session ordering is exempt because session IDs are bounded
  ASCII, and that exemption is recorded inline rather than left implicit.
- An invalid manifest is REFUSED, never quietly re-sorted: `manifestHash` covers the array as
  sent, so reordering it here would silently change the identity the participant submitted.
- Unpaired surrogates are refused in `validatePath`. `Buffer.from(p, 'utf8')` turns them into
  U+FFFD, which would both rename the file and collapse two distinct paths onto one sort key.
- A clean assembly is textual compatibility only. It is not semantic correctness and
  proves nothing about container isolation or check execution (RUN-02/RUN-03).

# Last updated
2026-09-06
