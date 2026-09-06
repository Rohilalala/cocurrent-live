# aditya-2 durable memory

Status: RUN-01 first milestone CORRECTION FIX-02 (A4) complete, READY_FOR_REVIEW, awaiting Coordinator 2. A1-A3 ACCEPTED in tested proof scope. Do not start RUN-02 or W1.

## Source identity (verified 2026-09-06)
- Worktree: `outputs/cocurrent-aditya-2` on the coordinator laptop, shares the primary repository.
- Branch `agent/aditya-2/w0`, base `c525557a59b91c36652052776110afe033afdf37` = `launch-v0.2.1`.
- `99edfac9c0dac1226394f2c559a90e112e74100b` — milestone gate checkpoint (disjoint, same-line, preservation).
- `bc6537757640c2e5a9e2515c32de01d952dcb8b8` — REVIEWED implementation (found FIX by the coordinator).
- `69f8de447350c180d101342c374f7862145f9492` — first report commit / FIX-01 continuation point.
- `5fb5a7ecb7f8598f450dd302c09fda3cf79a6194` — FIX-01 implementation (A1/A2/A3). ACCEPTED in tested proof scope.
- `4ede1e39a12ddbec992c597e7ccf88723af08f1b` — FIX-01 report commit / FIX-02 continuation point.
- `02393e3f79723653689377e88a5af46c8cbef388` — FIX-02 implementation HEAD (A4). Tested.
- Report-only commits follow on the same branch; they are not the tested implementation commits.
- PUSH IS NOW AUTHORIZED (supersedes the old no-push text): own branch `agent/aditya-2/w0` only,
  after every iteration. `origin` = https://github.com/Rohilalala/cocurrent-live.git, verified with
  `git remote get-url origin` before pushing. Never force-push, push main, merge another agent's
  branch or rewrite history. Confirm `git ls-remote origin refs/heads/agent/aditya-2/w0` equals local
  HEAD before claiming upload. `.venv-planning/` is local and gitignored.
- Coordinator 2 now owns my review; Coordinator 1 retains shared contracts through Aditya.

## Ownership
`apps/runner/**`, `coordination/agents/aditya-2/**`, `coordination/reports/aditya-2/**`. Nothing else.
Aditya owns shared schemas, root manifests/lockfile, migrations, server and infra. Priyanshu owns
`packages/analysis`, deterministic finding classification and verification cases — do not build a
second analysis engine. Aayush owns fixtures. Aditya Jee owns the companion.

## Verified facts (from actual runs, not assumption)
- `node --test apps/runner/proof/assembly.test.mjs` → exit 0, 10/10 pass. node v26.3.0, git 2.50.1 (Apple Git-155).
- `python3 scripts/validate_pack.py`, `python3 scripts/simulate_graph.py`, `git diff --check` → exit 0.
- `.venv-planning/bin/python scripts/validate_schemas.py` → exit 0, allPassed true. The venv install needed network; it worked.
- `coordination/reports/aditya-2/RUN-01-01.json` validates against `specs/agent-report.schema.json` with 0 errors.
- No pnpm script exists yet (FND-01 has not landed). Missing commands are not passes.

## Hard-won technical facts
- `git update-index --force-remove` and `--cacheinfo` BOTH require a work tree and fail against a bare
  private store with `fatal: this operation must be run in a work tree`. Use one batched
  `git update-index --index-info` on stdin instead: `<mode> <oid> 0\t<path>` for upsert,
  `0 <40 zeros>\t<path>` for delete. This works in a bare repository.
- Because `--index-info` is tab/newline delimited, path validation must reject ALL control characters,
  not only NUL.
- `git merge-tree -z --write-tree` output is NUL-separated: tree oid, then conflicted-file-info records
  (`<mode> <oid> <stage>\t<path>`) until an empty field, then informational records
  (`<pathCount>`, paths…, `<type>`, `<message>`). Exit 1 means a real conflict; it still prints a tree,
  which must never be returned as an assembled result.
- Two participants must be `git clone`s of one origin to share the identical baseline commit SHA;
  independently created repositories produce different SHAs for the same content.
- `git fetch --no-tags --no-write-fetch-head <local path> +refs/heads/main:refs/private/baseline` reads
  the participant repository without writing any ref, index, reflog or working file there — verified by
  byte-comparing HEAD, branch, show-ref, reflog, `.git/index` sha256 and every working file.
- `scripts/probe_git.py` builds private indexes INSIDE the participant repository. My implementation
  deliberately does not; it is reference evidence only.

## Open contract requests to Aditya (see RUN-01-02-interface-note.md, revision 2)
R1/R2 WITHDRAWN as Candidate widenings. Per coordinator triage, each persisted Snapshot already carries
sessionId/sequence/epochId/baseCommit, so duplicating them into a public Candidate would create two
independently writable sources of participant truth.
- J1 server-created resolved RunnerJob (replaces R1+R2). A1 did NOT wait for it; the proof pins B itself.
- J2 publish the candidate identity pre-image + a GOLDEN FIXTURE where session order != hash order.
  This is a correction against my own helper: docs/VERIFICATION.md says session-ID order, my helper
  sorts bare hashes. Both `candidateIdentity` and `canonicalJson` are now marked PROVISIONAL in source;
  neither mine nor Aditya's (under correction) is an accepted reference.
- J3 checkProfileDigest pre-image. J4 `^sha256:[a-f0-9]{64}$` + which digest kind it is. J5 result union
  with refusal as a THIRD outcome distinct from a Git conflict.
- Snapshot sufficiency NARROWED: Aditya Jee's limitations/deletion-mode requests are unresolved, so do
  not claim current Snapshot is sufficient for runtime eligibility. Not my field to propose.

## FIX-01 corrections (verified 2026-09-06)
Coordinator reproduced three real defects; the diagnostic was run unmodified BEFORE correcting and
failed all six expectations, then passed 6/6 after. Diagnostic script never edited.
- A1 baseline admission: `cat-file -t <base>` only asks "is this a commit here", and fetching B imports
  every ancestor, so an old B0 was accepted and assembled with B0 bytes. FIX: `importBaseline` PINS the
  commit it verified (plus optional projectId/epochId) into `<store>/cocurrent-runner-context.json`;
  `writeSnapshotCommit` compares every snapshot against that pin BEFORE any index/object write.
  Codes: `baseline_mismatch`, `project_mismatch`, `epoch_mismatch`, `no_runner_context`, `baseline_missing`.
  Signature unchanged (4 args), which is why the coordinator diagnostic still links.
- A2 path bytes: newline-delimited `--index-info` lets Git UNQUOTE pathnames, so literal `"quoted.txt"`
  was written as `quoted.txt`. FIX: Buffer records + NUL terminators via `update-index -z --index-info`
  (verified empirically in a bare store first). Tree reads now use exact `ls-tree -r -z` lookup, NOT
  `<tree>:<path>` revision syntax, which re-quotes too.
- A3 schema: the handwritten guard accepted missing projectId / unknown top-level prop / negative
  specRevision / delete mode 120000, and skipped mode checks on deletes entirely. FIX: `schema.mjs`
  interprets the AUTHORITATIVE `specs/protocol.schema.json` before any Git write and THROWS on any
  keyword it does not implement. Parity gate `schema_parity.py` over 39 fixtures: 38 agree, 1 declared
  divergence.

## Hard-won facts from FIX-01
- `git update-index -z --index-info` DOES work in a bare private store, and `-z` must precede
  `--index-info`. Records must be Buffers: `<mode> <oid> 0\t` + raw UTF-8 path bytes + NUL.
  Deletion form `0 <40 zeros> 0\t<path>\0` also works bare.
- Verified round-trip for: literal leading/trailing double quote, embedded spaces, apostrophe,
  non-ASCII BMP (`café-π`), non-BMP astral (`𝕏 🚀`). No unquoted counterpart is created.
- PARITY HAZARD worth telling Aditya: JSON Schema `pattern` uses the host regex engine. Python `re`
  lets `$` match before a trailing newline; JS does not. `"aaa…a\n"` in `baseCommit` is ACCEPTED by
  Python jsonschema and REJECTED by JS. Proof is the stricter side (safe direction), but a shared
  cross-language validator must pin this explicitly.
- Emitting fixtures from Node and comparing verdicts in Python is a cheap, real parity gate. The gate
  must also refuse: undeclared divergence, proof-more-permissive, a stale `knownDivergence` marker,
  and a corpus too small to mean anything.
- Fixture `make()` must hash the PRISTINE base before mutating, or a `keepHash` "stale hash" fixture
  carries an empty hash and gets refused by the pattern rule instead of the intended defect.
- Own signature change: `readAssembled` now raises typed `path_absent` instead of surfacing a raw git
  exit. One owned assertion in assembly.test.mjs was adapted, with an inline comment. Documented.

## FIX-02 correction A4 (verified 2026-09-06)
Coordinator reproduced A4 against Aditya Jee's accepted companion output at `da290c04`.
- DEFECT: `file.path <= previous` compares UTF-16 CODE UNITS. Manifest rule is Unicode CODE POINT.
  They disagree when a BMP char above U+D7FF meets an astral one, because astral = surrogate pair.
  `src/\uFFFD.ts` (65533) vs `src/\u{1F600}.ts` (128512): code point says FFFD first; JS `<` says
  FFFD LAST because 0xFFFD > 0xD83D. So valid companion order was REJECTED and reversed+rehashed
  order was ACCEPTED. Confirmed independently before changing anything.
- FIX: `comparePathsByCodePoint` = `Buffer.compare(Buffer.from(a,'utf8'), Buffer.from(b,'utf8'))`.
  UTF-8 byte order IS code-point order and matches Python. Same bytes already written into the index
  record, so ordering and encoding cannot drift. Exported, labelled PROVISIONAL.
- Invalid manifest is REFUSED, never silently sorted: `manifestHash` covers `files` AS SENT, so
  reordering during admission would change the identity the participant submitted. Asserted.
- Duplicate path now has its own reason. Schema `uniqueItems` only catches WHOLLY IDENTICAL entries;
  same path + different content is schema-valid and needs the semantic check.
- EXTRA defect found same boundary: `validatePath` now refuses UNPAIRED SURROGATES.
  `Buffer.from('\uD800','utf8')` = `ef bf bd` (U+FFFD) -> silent rename + two paths collapse to one
  sort key. Same class as the A2 quoting defect.

## Sorting audit (A4) — do not redo blindly
CHANGED to code-point: `validateSnapshot` ordering; `fixtures.mjs` `files.sort` + `walk` + both
enumeration sorts (a helper emitting UTF-16 order manufactures manifests the runner must reject);
`parseMergeTree` reported conflict paths.
DELIBERATELY UNCHANGED, reason recorded inline: `assemble` session ordering — session IDs are bounded
ASCII per docs/CONTRACTS.md, so both orders coincide. Also unchanged: `candidateIdentity` hash sort,
`canonicalJson` key sort, `schema.mjs` identity key — all ASCII.

## Hard-won facts from FIX-02
- Node `Buffer.compare` on UTF-8 is the cheapest correct code-point comparator. Do NOT use
  `localeCompare` (locale-dependent) or bare `<` (UTF-16).
- Cross-revision regressions must NOT named-import a new export: linking fails and the whole file
  reports as one failed test. Use `import * as ns` + `typeof ns.fn === 'function'`. Learned twice now.
- Always add a "fixture actually discriminates the two rules" guard test, or an ordering suite can
  silently go vacuous if someone edits the fixture.
- Old-SHA replay classification matters: of 7 failures, only 4 were genuine A4 reproductions; 2 were
  message-wording differences where behaviour was already correct, 1 was the missing export. Do not
  inflate the count.

## Next action
Wait for Coordinator 2 review of FIX-02, and Aditya/Coordinator 1 on J1-J5 plus the two NEW A4
contract requests (code-point comparator golden fixture; unpaired-surrogate refusal at the shared path
boundary). Remaining independent work with no shared dependency, proposed as the next bounded
milestone: linked-worktree (`.git` as a FILE) baseline source, and rename/rename plus
directory-vs-file assembly cases. Do not start RUN-02, Docker, scheduler, cancellation, findings
classification, TypeScript migration or another wave; do not import Aditya's FND-01 bootstrap; do not
advance the shared baseline before a new dispatch.
