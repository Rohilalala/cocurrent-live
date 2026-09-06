# aditya-2 durable memory

Status: RUN-02 PREPARATORY connected runner complete (M1-M3 + SUP4 repairs, prepared-input flow, execution driver), READY_FOR_REVIEW, awaiting Coordinator 2. A1-A4 and RUN-01 milestones 1-3 ACCEPTED; supervisor lifecycle correction reviewed. Do not start containers, image acquisition, trusted-harness invocation, scheduling, retries, assembly-caller adaptation or shared adoption.

## Source identity (verified 2026-09-06)
- Worktree: `outputs/cocurrent-aditya-2` on the coordinator laptop, shares the primary repository.
- Branch `agent/aditya-2/w0`, base `c525557a59b91c36652052776110afe033afdf37` = `launch-v0.2.1`.
- `99edfac9c0dac1226394f2c559a90e112e74100b` — milestone gate checkpoint (disjoint, same-line, preservation).
- `bc6537757640c2e5a9e2515c32de01d952dcb8b8` — REVIEWED implementation (found FIX by the coordinator).
- `69f8de447350c180d101342c374f7862145f9492` — first report commit / FIX-01 continuation point.
- `5fb5a7ecb7f8598f450dd302c09fda3cf79a6194` — FIX-01 implementation (A1/A2/A3). ACCEPTED in tested proof scope.
- `4ede1e39a12ddbec992c597e7ccf88723af08f1b` — FIX-01 report commit / FIX-02 continuation point.
- `02393e3f79723653689377e88a5af46c8cbef388` — FIX-02 implementation (A4). ACCEPTED; A1-A4 now CLOSED.
- `e258d5021ffffbed212dbd526f7f94a71c24a1c8` — FIX-02 report commit / milestone-2 continuation point.
- `f4bb081fc8225dee8a0586b60066c38119539fcc` — MILESTONE 2 implementation. ACCEPTED.
- `d204439a1f97d3d267415ebeedb87650c6daf4be` — milestone-2 report commit / milestone-3 continuation point.
- `da24543f0bc3a350efa448dc16b1ce1b882f0fa5` — MILESTONE 3 implementation. ACCEPTED (pushed 879d1b50).
- `a72c8c15fd3abb4780a2d5a6b824fc3b4422661f` — RUN-02 supervisor v1 (REVIEWED; 3 lifecycle defects found).
- `28a668e5a82d4571f15f05682904d07f42a5fd67` — v1 report commit / correction continuation point.
- `6cb1b4b928f5e220785f7312a16a1476b903f826` — supervisor lifecycle correction. `78c4c920` its report commit.
- `d370543bb3452190cf829c7ee06cd3329025b4e3` — PHASE 1: leftover-descendant SIGTERM fix.
- `c249955d07647139833adaeefa1c524dd36995a2` — PHASE 2 trusted-inventory verifier. `1b57effa` its report.
- `86239e763a225d812ad0c0cd3c3a33c9319586c6` — I1 inventory correction. `25210df7` its report.
- `e599a361006cc102fefcb6566e6cf3dc7b94b421` — tree materialization. `96025f61` its report.
- `c2f37300abf270a26478956276f616bfc7988002` — M1-M3 + SUP4 + connected flow. TESTED SOURCE. 210/210.
- Report-only commits follow on the same branch; they are not the tested implementation commits.
- PUSH IS NOW AUTHORIZED (supersedes the old no-push text): own branch `agent/aditya-2/w0` only,
  after every iteration. `origin` = https://github.com/Rohilalala/cocurrent-live.git, verified with
  `git remote get-url origin` before pushing. Never force-push, push main, merge another agent's
  branch or rewrite history. Confirm `git ls-remote origin refs/heads/agent/aditya-2/w0` equals local
  HEAD before claiming upload. `.venv-planning/` is local and gitignored.
- Coordinator 2 owns my review + Satyam adapters + the companion (now Aditya 3, successor to
  Aditya Jee, keeping technical ID/branch `aditya-jee`). Coordinator 1 retains Aditya (server/shared
  contracts/toolchain), Aayush (context), Priyanshu (analysis) and integration decisions.
- Node 24.20.0 lives at `/Users/adityarohilla/.nvm/versions/node/v24.20.0/bin/node`. Coordinator runs
  on Node 24; record which Node was used, do NOT treat a Node 26 result as equivalent.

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

## MILESTONE 2 (verified 2026-09-06, Node 24.20.0)
Authorized after A1-A4 acceptance. 98/98 tests (80 retained + 18 new). Suites: assembly, admission,
layout. Entry point `apps/runner/proof/run-proof.sh <python>`.
- IMPLEMENTATION DEFECT found + fixed: `participantState` read `<root>/.git/index`. A linked worktree's
  `.git` is a FILE (`gitdir: <common>/worktrees/<name>`), so its index is at
  `<commonDir>/worktrees/<name>/index`. Old code threw ENOTDIR on EVERY linked participant — i.e. the
  preservation gate could never have run on the shared-laptop layout. `resolveGitDirs()` now asks Git.
  Replayed old-vs-new on the same fixture: ENOTDIR before, OK after.
- Linked-worktree baseline imported from a WORKTREE path (not the primary). Committed descendant +
  saved dirty changes both survive relative to B.
- SURPRISE, recorded not glossed: `importBaseline` names `refs/heads/main`, so a worktree branch
  advanced past B NEVER enters the private store. My first draft asserted the tip WOULD be present;
  corrected the test to observed behaviour. Admission refuses on the pin regardless.
- Renames need NO new wire op: `delete` source + `upsert` destination with same bytes. Git rename
  detection DOES see it through synthetic commits. Different destinations -> real
  `CONFLICT (rename/rename)`, no tree, all 3 paths named.
- file<->directory works in a single overlay both directions. Cross-participant -> conflict, no tree.
- Determinism: reversing the participant list changes nothing (order, tree, commit; or the conflict
  classification).

## Hard-won facts from milestone 2
- On a file/directory conflict Git relocates the loser to `<path>~<commit sha>`. That name embeds a
  SHA and is NOT stable across runs. Assert the base-path prefix + conflict class, never the name.
- Rename detection needs real content to match on; 40 deterministic lines with byte-identical
  destination content gives an EXACT rename, not a similarity guess.
- Shell probes are unreliable for this work: an earlier zsh `mk()` helper silently failed with
  `bad substitution`, making synthetic commits equal to B and producing bogus "clean merge" results.
  Probe through the real proof modules in Node instead. Do not trust a shell probe's happy path.
- Same lesson as FIX-02: a new export breaks linking when replaying a suite against an older SHA.
  For milestone-2 the honest old-behaviour evidence is the targeted `participantState` replay.

## Open shared items (do NOT infer adoption from a request or a dispatch)
J1-J5 carried forward. Plus two A4 requests already with Coordinator 1: code-point comparator golden
BMP/astral vector; unpaired-surrogate refusal at the shared path boundary. Two NEW from milestone 2:
the `<path>~<sha>` conflict-name instability, and the linked-worktree private-index location.
FND-01 `6889480dd5de69900be2ccbac548587b5aa7ddea` is NOT adopted — needs F5-F8 first. Coordinator 1's
RunnerJob/attempts-internal and per-platform registry manifest choices are coordination decisions, not
reviewed implementations.

## MILESTONE 3 — file-mode boundary (verified 2026-09-06, Node 24.20.0)
115/115 tests (98 retained + 17 new). Suites: assembly, admission, layout, modes.
- CASE 1 NEEDED NO CODE CHANGE. Probed first: modes 120000 (symlink) and 160000 (gitlink) were ALREADY
  refused with `schema_invalid` for BOTH upsert and delete, because the full Snapshot schema runs before
  any Git write. Did not manufacture a change; locked the behaviour down with tests instead, using the
  REAL schema validator as an independent oracle asserting the error is at `/files/0/mode`.
- Refusing those modes is ADMISSION COVERAGE, not symlink/submodule support. A sender relabelling a
  symlink's bytes as `100644` is accepted as a regular file — nothing in these fields can say otherwise.
  There is an explicit test recording that limitation. Baseline symlink/gitlink eligibility is
  Coordinator 1's proposal, NOT mine.
- Mode-only change keeps the SAME blob oid. Byte equality CANNOT prove it. Assert tree mode + blob oid.
  Proved both directions against a baseline that now really contains a 100755 file.
- Mode change (A) + content edit (B) on the same file merges CLEANLY: mode from A, content from B.
  Observed git 2.50.1 behaviour, recorded as observation not policy.
- Exec-mode change vs deletion -> `CONFLICT (modify/delete)`, no tree. Incompatible content with
  differing modes -> `CONFLICT (content)`, driven by CONTENT. With only two modes and one B there is NO
  divergent mode/mode conflict — do not invent one.
- `participantState` file map was content-digest ONLY, so a chmod with unchanged bytes was invisible.
  Now `{sha256, mode}`. Test proves it notices a deliberate fixture chmod whose digest is unchanged.

## Hard-won facts from milestone 3
- Probe BEFORE writing tests or code. Case 1 would have been a pointless code change; probing showed the
  behaviour was already correct and the dispatch explicitly said not to manufacture one.
- Any drift/comparison by content digest alone MISSES a mode change. Mode is part of entry identity.
- Fixture baseline entries now accept `{content, executable:true}`; `setExecutableBit()` is deliberate
  SETUP chmod only, never runner behaviour. Keep fixture edits before the preservation interval opens.

## RUN-02 PREPARATORY: process supervisor (verified 2026-09-06, Node 24.20.0)
`apps/runner/src/process-supervisor.ts` — strict TS ESM, Node builtins only, NO deps/manifest/tsconfig.
Node 24 runs it by TYPE ERASURE = execution only, NOT a typecheck. 130/130 total (115 proof + 15 new).
- `runProcess({executable, argv, cwd, env, timeoutMs, graceMs, maxOutputBytes, signal?})`.
  Trusted-caller-only, NOT a participant command API. `shell:false` always. Ambient env never merged.
- `detached:true` -> child leads its own POSIX group; signal ONLY `-pid` of that group. Never a
  caller-supplied pid, never by process name. Escaped descendants are OUT of the guarantee.
- Settles ONCE on `close` (after termination AND stdio teardown). Spawn success / stdout EOF /
  SIGTERM delivered are NOT completion.
- SIGTERM -> grace -> SIGKILL -> then PROVE group gone; else explicit `cleanup.failed` fact.
  Never a clean completion, never a pending promise.
- Actual exit/signal survive a cancel-vs-exit race. NEVER synthesise 137 from SIGKILL.
- `TerminationReason` = LOCAL LIFECYCLE ONLY (exited|spawn_failed|not_started|cancelled|timeout|
  output_limit). NEVER map to shared candidate passed/failed/incomplete/superseded.
- Output kept as raw Buffers under a combined cap + observed/retained counts + `truncated`.
- NOT A SANDBOX. Bounding a host process != candidate isolation. If it later launches the Docker CLI,
  killing that CLI is NOT cancelling a container.

## Supervisor lifecycle correction (verified 2026-09-06, Node 24.20.0) — 143/143
Three defects, ALL reproduced against a72c8c1 before fixing.
- D1 settlement waited on `close`, which waits for STDIO to end. An ESCAPED (detached, own-group)
  child holding the inherited pipe kept the promise pending: 450ms pending, settled 1551ms. An
  indefinite holder = infinite hang. FIX: track leader `exit` SEPARATELY; then give stdio a bounded
  `pipeSettleMs`; on expiry destroy OUR OWN pipe handles and settle with `output.pipesSettled:false`
  + detail. Now ~282ms, exit 0 retained. Escaped group NOT signalled, NOT claimed contained.
- D2 `kill(-pid,0)` probed ONCE right after SIGKILL. Delivery != reaping. Reported
  `cleanup.failed=true` at 31ms though group was gone 150ms later. FIX: bounded poll within
  `cleanupConfirmMs`; record `confirmedGone` + `confirmMs`; ONLY an expired budget sets `failed`.
- D3 `timeoutMs=2147483648` -> Node coerces to 1ms (TimeoutOverflowWarning) and killed an 80ms control
  at 2ms with empty stdout. FIX: every timer must be a SAFE integer in [1, MAX_TIMER_MS=2147483647];
  `maxOutputBytes` must be a positive SAFE integer (`Number.isInteger` accepts >2^53). REJECT, never
  clamp — clamping substitutes a bound the caller never asked for.
- TOTAL DEADLINE ~= timeoutMs + graceMs + pipeSettleMs + cleanupConfirmMs + slack. Node timers on one
  event loop; NOT real-time. Confirmation resolution is coarse (~10ms polls). Documented in module.

## Hard-won facts from the supervisor slice
- Node strip-only mode REJECTS non-erasable TS: `constructor(private readonly x)` fails with
  `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`. Use explicit fields. Same applies to enums.
- macOS injects `__CF_USER_TEXT_ENCODING` into a child EVEN WITH `env:{}`. It is injected in the child,
  not copied by Node. So the honest guarantee is "no ambient variable of the CALLING process reaches
  the child", NOT "child env is byte-exactly what was passed". `PLATFORM_INJECTED_ENV_KEYS` records it.
- An `async` function CANNOT throw synchronously — validation errors became unhandled rejections.
  Contract is now uniform: `runProcess` never throws sync; usage errors reject. Test with
  `assert.rejects`, not `assert.throws`.
- Prove descendant death using pids the CHILD ITSELF wrote to the scratch dir. Never search by name.
- THREE independent termination facts that must never collapse into one boolean: signal delivered
  (`groupSignalled`), group confirmed gone (`confirmedGone`), output stream actually closed
  (`pipesSettled`). Collapsing them either hangs on an escaped pipe holder or reports a false failure.
- Old-SHA replay of a suite with new result FIELDS is mostly seam noise (`undefined` comparisons).
  For behaviour evidence write a DIRECT reproduction script against the old SHA and report the two
  classes separately. Here: 9 failures = 2 genuine + 1 error-code wording + 6 field/export absence.
- Synthetic children for lifecycle tests must SELF-LIMIT, so nothing outlives a failing test.

## Evidence-label corrections applied (milestone 3, no rerun loop)
- `validateDefinition` reads the REAL schema file but through the SAME proof interpreter as admission.
  It corroborates the RULE, not the interpreter. Coordinator 2 independently ran all 8 operation/mode
  controls through Python Draft202012Validator/FormatChecker: 4 unsupported fail only at
  `/files/0/mode`, 4 supported pass. That is COORDINATOR evidence.
- `storeFootprint` compares object IDs / refs / index FILENAMES, not index byte digests. Coordinator 2
  separately verified the full private-file byte footprint.
- Milestone 3 case 1 has SIX tests, not seven. 17 new / 115 total was correct. RUN-01-05 preserved.

## Read-only preflight (facts only, NO container execution)
Docker 29.5.2, daemon linux/arm64, containerd storage, cgroups v2. NO local Node image (harness needs
Node >= 22.18). Trusted harness at `b151386` = 3 files, all sha256 verified: run-check.mjs +
account/contract.ts + account/scenario.ts; harness imports them RELATIVELY so the trusted mount must
preserve `packages/analysis/fixtures/{account,trusted-check/harness}` layout; reads only
`<candidate>/src/{producer,consumer}.ts`. Image `.Id` on this containerd store is an OCI INDEX digest —
do NOT assume it means image-config ID anywhere else; `docker image inspect --platform` resolves a
per-platform digest offline.

## Phases 1-3 (verified 2026-09-06, Node 24.20.0) — 164/164
PHASE 1 audit vs the FIX-01 spec. Found ONE real defect: a leader exiting NORMALLY that left a
same-group descendant got SIGKILL with NO prior SIGTERM, and `escalatedToKill` was reported true
though nothing was escalated. FIX: leftover cleanup now TERM -> bounded grace (early-exits when gone)
-> KILL; `escalatedToKill` means a KILL that FOLLOWED a TERM.
  Side finding: that fix exposed my OWN TERM-resistant test as vacuous — its descendant installed the
  handler inline while the leader exited at once, so SIGTERM usually beat the handler and default
  action killed it; it only ever passed because old code escalated unconditionally. Descendant now
  writes a readiness marker and the leader waits; test asserts the precondition.
  Audited + deliberately UNCHANGED (already correct): bounded settlement/pipesSettled,
  abort-before-spawn, output overflow, timer ranges, later-invocation timer independence.
  Cap boundary confirmed: exactly at cap = `exited`; cap+1 = `output_limit`.

PHASE 2 `apps/runner/src/trusted-inventory.ts`:
  `verifyTrustedInventory(root, [{path, sha256}]) -> {verified, root, matched, observations, bytesHashed}`
  `isSafeInventoryPath(x)`, `InventoryUsageError{code}`.
  Bad ENTRY = observation; bad ROOT = throw. Problems: invalid_path | duplicate_path | invalid_digest |
  missing | not_regular_file | symlink | symlink_in_path | escapes_root | digest_mismatch | unreadable.
  RAW BYTES, never normalized text (CRLF change = mismatch; mode change = not). Every component
  `lstat`ed -> symlinked intermediate dir REFUSED not followed; leaf opened O_NOFOLLOW.
  NOT the aggregate `fixtureDigest` (undecided), NOT image identity/provenance/authorization.
  ATOMICITY LIMIT: observes ONE moment. pre/post detects change BETWEEN observations; NOT a lock,
  not proof against transient tampering inside either window. Read-only/immutable mount is that
  boundary later. Documented in source + guide + a dedicated test.

Trusted provenance (b151386125eb5c4b2a99a0dd05b659d653040fcd, read-only, NOT merged), FULL digests
recomputed from source bytes and cross-checked vs the source index:
  fixtures/trusted-check/harness/run-check.mjs 2520efbe3efad00c9c67aa20335b40b020f301a70b262b7c1b4695960eb183c1
  fixtures/account/contract.ts                 112e396dbad9a7eec83545c0cad49ba17e8c13cd5611c5c5452bb6b258aa0e57
  fixtures/account/scenario.ts                 e839c40fff1266aa8ae38abebbaea46119d00467244f0a4638b2e8dc50d4637c
LAYOUT IS LOAD-BEARING: the harness imports `../../account/...`; a flattened tree BREAKS it (tested).
`apps/runner/src/fixtures/trusted-inventory-source.json` is a COPIED TEST EXPECTATION, not production
approval; a test re-derives every digest from the source commit so drift fails loudly.

PHASE 3 integration note: `coordination/reports/aditya-2/RUN-02-PRE-03-integration-note.md`, tied to
real exports. Missing: server-resolved job/attempt, tree materialisation to a host dir, container
mounts, evidence ingestion/freshness. Host assembly and container mount are TWO STAGES of one
pipeline, NOT two fixture formats. Candidate stdout/files are NOT trusted provenance.

## I1 CORRECTION (verified 2026-09-06, Node 24.20.0) — 170/170
DEFECT I FOUND ONLY BECAUSE COORDINATOR 2 READ THE SOURCE: `readEntry` claimed O_NOFOLLOW in a comment
but called `openSync(absolute, 0)`. **0 is O_RDONLY ALONE — no O_NOFOLLOW.** The protection never
existed and the comment made it harder to notice. Reproduced with a controlled SAME-ROOT symlink
(outside-root would be caught by the escape check and hide whether the open refused):
  BEFORE: flagsObserved=0, leaf became a symlink, `verified:true` — a successful forbidden follow.
  AFTER:  flagsObserved=260, `verified:false`, problem `symlink`.
FIX: flags from `fs.constants` = `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`. NEVER a numeric literal.
O_NONBLOCK is NOT decoration — proven by BOUNDED child probe:
  `O_RDONLY|O_NOFOLLOW` on a FIFO with no writer -> BLOCKS FOREVER (killed at 4s, exit 124).
  `+O_NONBLOCK` -> returns at once, `fstat` says isFIFO, regular-file check refuses it.
  NEVER run a FIFO open probe unbounded on this process.

## Testing lessons from I1 (reusable)
- macOS `/var` aliases `/private/var`. An UNCANONICALISED scratch root makes every `fs.openSync`
  interception barrier miss its path comparison, so the test passes while proving NOTHING.
  Always `realpathSync(mkdtempSync(...))` and ASSERT the barrier ran.
- Pair every race test with the SAME barrier installed over an unchanged file, or the control is
  vacuous.
- Use a same-root decoy with IDENTICAL bytes: following it would otherwise "verify", so the test
  fails loudly if the refusal regresses.

## Boundary now stated precisely (do not overclaim)
O_NOFOLLOW protects only the FINAL path component. lstat-ing intermediate components before the open
does NOT make the walk atomic; an intermediate directory replaced between its lstat and the open is
still an open race, and there is no portable atomic walk here. The scan is SEQUENTIAL — it does not see
the whole tree at one instant. IMMUTABLE / READ-ONLY TRUSTED ROOT is the real prerequisite. Never call
this race-free containment. No native openat helper, sandbox or atomic guarantee was invented.

## TREE MATERIALIZATION (verified 2026-09-06, Node 24.20.0) — 184/184
`apps/runner/src/materialize-tree.ts`. Closes the host-side gap my own integration note flagged.
`materializeTree({store, tree, destinationParent, destinationName, limits}) ->
 {tree, destination, files:[{path,mode,oid,size}], fileCount, totalBytes}`
- FULL hex object id ONLY. Branch/tag/`^{tree}`/abbreviated REFUSED — they can move underneath a job
  between selection and materialization. Object type verified before any write; tree id returned as-is.
- Destination created EXCLUSIVELY (`mkdir` non-recursive). Never overwrite/reuse/remove. No participant
  worktree/index/ref/HEAD touched.
- FULL inventory validated BEFORE the destination exists -> a refusal can never leave a half-written dir.
- Limits (maxFiles/maxFileBytes/maxTotalBytes) are CALLER-LOCAL. NOT the 20MB overlay cap — a baseline
  tree is legitimately much bigger than one overlay; reusing that number would refuse valid work.
- Raw blob bytes only. No filter/hook/checkout script/archive extraction/candidate program.
- Mid-write failure THROWS with `partialDirectory` for operator cleanup. Never "materialized", never
  auto-deleted, nothing outside it removed.
- Reused `treeEntries` + bounded `git()`. Did NOT add a parallel lister; `readAssembled` re-lists per
  call so blobs are read by the oid `treeEntries` already gave.
- A mountable directory is STILL not a read-only mount, not isolation, not approval.

## Hard-won facts from materialization
- A symlink lists via `ls-tree` as type `blob` with mode `120000` -> caught by the MODE check.
  A gitlink lists as type `commit` -> caught by the TYPE check. Do NOT conflate; assert each separately.
- `git update-index` prints "Ignoring path .git/config" and SILENTLY DROPS it (exit 0), yielding the
  empty tree `4b825dc642cb6eb9a060e54bf8d69288fbee4904`. So a `.git` path cannot reach a tree by that
  route; the `unsafe_path` guard is defence-in-depth, covered by the predicate test, NOT end-to-end.
- To force a genuine mid-write failure, patch `fs.writeFileSync` + `syncBuiltinESMExports` and fail the
  SECOND write. An unwritable parent only proves the no-destination path (`destination_unusable`).

## M1-M3 + SUP4 REPAIRS and CONNECTED FLOW (2026-09-06, Node 24.20.0) — 210/210
All four reproduced BEFORE repair. SUP1-3 and RUN-01 m1-3 accepted; materialization+supervisor were NOT.
- M1 `treeEntries` decoded the WHOLE listing as UTF-8 -> raw `78 ff` became `78 ef bf bd` and
  materialized under an INVENTED name. FIX: parse listing as BYTES, strict-decode names; undecodable ->
  `path:null`, `pathValid:false`, `pathBytes` kept; materializer refuses `unrepresentable_path` BEFORE
  destination. A literal U+FFFD name is valid UTF-8 and stays distinguishable.
- M2 destination ALIASES overwrote content. Host measured: `caseFold=true unicodeNormalize=true` (darwin).
  `A.txt`+`a.txt` -> success fileCount=2 but ONE file holding SECOND. FIX: exclusive `openSync(...,'wx')`
  + FINAL on-disk inventory verification vs plan (catches dir aliasing `A/x`+`a/y` that O_EXCL cannot).
- M3 type was INFERRED: `ls-tree` derives `blob` from the MODE, and `cat-file -s` succeeds for any
  object, so a 100644 entry -> tree object passed planning and failed only AFTER destination creation.
  FIX: one `cat-file --batch-check` gives REAL type+size before any write. Also REORDERED structural
  checks ahead of object resolution so a gitlink is `unsupported_entry_type` even if its commit is absent.
- SUP4 remaining grace LOST: leader accepted TERM and exited on timeout -> grace timer cleared at
  settlement -> child killed 15ms after its TERM (400ms grace), total 267ms. FIX: record SIGTERM instant
  monotonically; after settlement honour only the UNSPENT remainder. Now 412ms / 666ms. Spent ONCE.

## Connected flow (Phase 2)
`prepare-input.ts`: `prepareInput()` -> materialize -> verify trusted inventory -> FROZEN `PreparedInput`
(selection identity + per-file trusted digests VERBATIM; NO aggregate fixtureDigest). NO caller
`verified:true` shortcut. Any refusal stops the flow -> NO driver reached (spy counts 0).
`recheckAtExecutionBoundary()` blocks a changed trusted tree; LIMIT ASSERTED: change+restore between
two scans passes BOTH — two scans bracket a window, they do not close it.
`execution-driver.ts`: default `unavailableContainerDriver` -> `setup_required` naming 7 unresolved
inputs; `run()` throws. Fake driver for orchestration ONLY; its exit code is a DRIVER FACT — outcome
carries no `passed`/`result`/`coverage`.

## COMPOSITE TYPECHECK RECIPE (real static checking, NOT type erasure)
`git worktree add --detach <path> 8a2565aa25f4a8b9c8113a7747af6c4707df55d4`, overlay ONLY apps/runner,
add package-local `package.json` + `tsconfig.json`, `pnpm install --frozen-lockfile` (pnpm 10.11.0,
Node 24.20.0, TS 5.9.3). typecheck=0, test=210/210, build=0, lint=1.
It FOUND A REAL DEFECT type stripping cannot: `probe()` return widened to `string`, so
`unavailableContainerDriver` silently failed to satisfy `ExecutionDriver`. Annotate literal returns.
NEVER borrow writable node_modules; composite root/lock changes are PROPOSALS, never agent commits.
LINT: 44 findings, all in apps/runner. Fixed the 4 substantive (2 unused imports, `path` shadowing the
node:path module, deliberate control-char regex now disabled with a reason). 40 stylistic remained
(`unicorn/no-array-sort` x34, `consistent-function-scoping` x6). SUPERSEDED at db102d2: all cleared, root
`lint --deny-warnings` now exits 0 — see the lint section below. Composite counts here are from c2f3730
(210 tests); at db102d2 it is 234 tests with typecheck, lint and build all 0.

## Hard-won facts from this round
- Git tree records can be crafted directly: `mode SP name NUL 20-byte-binary-sha1` -> `hash-object -w
  -t tree --stdin`. Add `--literally` to bypass fsck for names Git refuses (e.g. a `.git` subtree),
  which is how the `unsafe_path` guard is PROVEN reachable rather than assumed unreachable.
- Tree records must be sorted by RAW NAME BYTES or fsck rejects the object.
- With `openSync('wx')` a mid-write failure leaves the failing file CREATED BUT EMPTY, so a partial
  directory has N files not N-1. Assert that, do not assume.
- Changing the writer from `writeFileSync` to `openSync`+`writeSync` BREAKS any test patching
  `writeFileSync`. That is a SEAM failure, not behaviour — classify it as such.

## DEMO RUNNER (db102d2) — what is actually enforced
`runDemoCandidate(options)` in `src/demo-runner.ts`. `trustedInventory` is an EXPLICIT caller input, never
discovered from a sidecar path. Import and options unchanged since C1 last integrated.
SELECTION IS A BIJECTION, not membership: outstanding `(sessionId, manifestHash, sequence)` tuples,
NUL-joined, consumed as matched, so a repeat is an EXTRA not a re-match and any leftover is a refusal.
Manifests must also agree with the job on projectId/epochId/baseCommit/specRevision. Reordering is
ACCEPTED — order is not identity.
PROFILE IS BOUND TWICE and neither check subsumes the other: `demoCheckProfileDigest()` must equal
`job.checkProfileDigest` (catches an unpublished profile), AND `demoProfileViolation()` enforces the closed
shape (catches a self-consistent but WEAKENED profile, which hashes to its own digest perfectly well).
Published values reproduced here independently: profile `b46b196a0ef9...`, fixture `d97dc1f5124c...`.
CANCELLATION HAS THREE WINDOWS. Window 2 was a REAL LEAK: the abort listener was registered AFTER
`await docker(create)`, so an abort during creation was never delivered and the container ran the full
10s deadline. Arm the flag BEFORE create. It surfaced as a full-suite failure that PASSED IN ISOLATION —
do not write that shape off as flaky, it is timing-dependent evidence.
Termination always targets the container ID (stop with grace spent once -> inspect Running -> kill only if
true -> rm). Signalling the docker CLI alone LEAVES THE CONTAINER UP.

## TESTING TRAPS HIT THIS ROUND
- A cancelled-before-execution result correctly has `checks: []`. Asserting `checks[0].result` throws
  TypeError. Use `!checks.some(c => c.result === 'passed')` — holds in BOTH branches.
- Aborting on a FIXED TIMER races assembly: under load the abort lands pre-creation and the test proves
  nothing while still green. Abort on the container ACTUALLY EXISTING (async probe, so it cannot corrupt
  the responsiveness it measures) and assert `sawContainer`. Add a backstop so a no-show fails, not hangs.
- Survivor checks must filter on THIS invocation's attempt id. `--filter name=cc-demo-` lets parallel test
  files mask each other.

## TS NARROWING IS WRONG ABOUT AbortSignal
An early `signal?.aborted === true` guard narrows the flag to `false` for the REST of the function, so tsc
reports later re-checks as `'false | undefined' and 'true' have no overlap`. The compiler is wrong: the
signal is mutated externally. "Fixing" it by deleting the checks REMOVES mid-run cancellation. Read through
a helper (`isAborted(signal)`) to keep each narrowing local.

## LINT (oxlint --deny-warnings) NOW EXITS 0
`unicorn/no-array-sort` -> `toSorted` was safe at every site ONLY because each sorted a fresh array
(`[...x]`, map, filter, split, readdirSync, Object.keys) and used the return value. Check per-site; do not
assume. Code-point comparators must survive byte-identical. Hoisted helpers include admission.test.mjs's
independent `codePointOrder`, copied verbatim so it stays an INDEPENDENT check of the production comparator.

## Next action
Await Coordinator 2 review of db102d2. C1 needs no call-site change. Do NOT start scheduling, retries,
persistence or shared adoption.

## Superseded — previous next action
Await Coordinator 2 review of the preparatory supervisor slice, via Coordinator 1's UI dispatch. No
extra metadata-only acknowledgment round. Do NOT start container execution, image acquisition,
trusted-harness invocation, scheduling/retries/persistence, adaptation of the assembly callers (that
would become an unrelated async migration) or any shared adoption. Shared adoption still unavailable:
Aditya 1 correcting evidence state/exit from `c3fe40d`; Aayush vectors `87c0c047` and Priyanshu review
`0a37da7b` do NOT authorize importing branches. Preserve the foundation.
