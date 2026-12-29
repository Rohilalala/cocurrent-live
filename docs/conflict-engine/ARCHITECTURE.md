# Live conflict engine — architecture

Status: Proposed 2026-10-06. Baseline inspected: `94ae486` (branch `uat`). Requirements: [REQUIREMENTS.md](REQUIREMENTS.md). Decisions: [DECISIONS.md](DECISIONS.md).

## 1. Why this exists

Today Cocurrent tells a session about **declared** overlap (scope claims) and, after the verification lane runs, whether the **whole room's** combined candidate passes the lead-approved checks. It cannot tell a session, while it is still building, that its in-progress code and a teammate's in-progress code break each other, or who broke whom.

Prior art sets the target. Crystal (Brun et al., TSE 2013) found that a third of merges Git called clean still had build or test conflicts, which lived for days. Multi-agent studies in 2026 report cross-agent pairs conflicting at about twice the same-agent rate. The STALE benchmark found that a short notice describing the concurrent change recovered most failing runs. Detection plus an exact, early notice is the product; automatic resolution is not.

## 2. Context

```mermaid
flowchart LR
  subgraph Laptop A
    CA[Claude Code / Codex session A] -->|saves| WA[worktree A]
    WA --> CompA[companion A]
    HookA[hooks A] --> CA
  end
  subgraph Laptop B
    CB[session B] -->|saves| WB[worktree B]
    WB --> CompB[companion B]
    HookB[hooks B] --> CB
  end
  CompA -->|overlay snapshot| S[Cocurrent server]
  CompB -->|overlay snapshot| S
  S -->|fenced delivery| HookA
  S -->|fenced delivery| HookB
  S --- DB[(PostgreSQL)]
  S --- Store[(private blob + bare Git store)]
  S --> FL[conflict engine fast lane]
  S --> SL[verification slow lane: approved profile]
  FL --> Store
  SL --> Store
```

Nothing new runs on the participant's machine except one additional hook entry. All analysis happens on the server against the snapshots the companion already uploads.

## 3. What is reused and what is new

| Reused unchanged | Where |
|---|---|
| Saved-file capture (chokidar; 120 ms write-finish + 300 ms debounce; full overlay vs baseline B; sensitive-path policy) | `apps/companion` |
| Authenticated admission under the room lock; `snapshot.accepted` event | `apps/server/src/collab/transport.ts` |
| Presence windows (stale 45 s, absent 90 s), pins (epoch, spec revision) | `apps/server/src/collab/verification.ts` |
| Private bare Git store, synthetic commits from overlays | `apps/runner/src/demo-runner.ts` |
| Constrained container execution (no network, read-only, CPU/memory/PID/time caps) | `apps/runner` |
| Room events with audience (`all`, `lead`, `participants`) | `apps/server/src/collab/events.ts` |
| Fenced per-session delivery (lease, ordering, receipts, 10 000-character budget) | `apps/server/src/collab/delivery.ts`, `packages/adapters` |
| PreToolUse hook with `additionalContext`, never blocking | `packages/adapters/src/pilot-hooks.ts` |

| New | Where (proposed) |
|---|---|
| Analysis library: overlap, symbol map, export surface, import index, combined type-check | `packages/conflicts` (pure; no server or DB imports) |
| Fast-lane scheduler and finding store | `apps/server/src/collab/conflicts.ts` + migration `0018_conflict_findings.sql` |
| PostToolUse hook (Edit/Write/MultiEdit) | `packages/adapters` hook installer |
| MCP tool `conflicts`; finding detail in delivery rendering | `packages/adapters`, server MCP handlers |
| Engine image (TypeScript + baseline dependencies, keyed by lockfile digest) | runner image build |

## 4. Pipeline

Each layer runs only when the cheaper layer before it raised a signal for that pair, except L0 which always runs.

```mermaid
flowchart TD
  ADM[snapshot admitted for session A] --> SCH[scheduler: pairs A×every active peer]
  SCH --> L0[L0 overlap: three-way merge per shared file + symbol map]
  L0 --> L1[L1 export delta + import index]
  L1 -->|changed export used by peer, or same-symbol edit, or shared file| L2[L2 combined type-check with subtraction]
  L2 -->|type-clean but shared call chain| L3[L3 related tests on combined tree]
  L0 --> FS[(findings)]
  L1 --> FS
  L2 --> FS
  L3 --> FS
  FS --> EV[room events, audience = pair + lead]
  EV --> DL[fenced delivery → PreToolUse / PostToolUse / MCP conflicts]
```

### 4.1 Inputs

- **B**: the room's baseline commit (pinned per epoch).
- **Overlay(s)**: for a session, the admitted manifest — map of relative path → content digest or deletion — plus blobs in the private store.
- **Views**: `V_A = B ⊕ A`, `V_B = B ⊕ B′`, `V_AB = B ⊕ A ⊕ B′` where files changed by both take the three-way merge result (L0); if a shared file conflicts, `V_AB` is not built for type-check and the pair reports `text_conflict` only for that file, analysing the rest.

### 4.2 L0 — overlap (target ≤ 100 ms per pair)

1. `shared = changed(A) ∩ changed(B′)`.
2. For each shared file: `git merge-file -p --diff3` on (A version, B version, B′ version) from the private store. Non-zero exit → `text_conflict` with the conflict hunks' line ranges per side.
3. For each changed TypeScript file in either session: parse B, A and B′ versions with the TypeScript parser (`ts.createSourceFile`, no type-checker). Build a symbol map: qualified name (`file#Class.method`, `file#function`, `file#const`) → normalised body hash (comments and whitespace stripped).
4. Symbol whose hash differs from B in both sessions → `same_symbol_edit` (warning). Suppressed if the two new hashes are equal (identical change).

### 4.3 L1 — exported API delta (target ≤ 300 ms per pair)

1. **Export surface** of each changed file in each view: exported name → normalised declaration text with bodies and initialisers removed (function and method signatures, class public members, interfaces, type aliases, enums, `export *`/`export { x as y }` re-exports resolved one level).
2. **Delta per session** vs B: `removed`, `added`, `changed` (signature text differs). A `removed`+`added` pair with identical signature text is reported as `renamed`.
3. **Import index**: for every file in `V_A` and `V_B`, its import and re-export specifiers resolved to files (relative paths with `.ts/.tsx/.d.ts/index` rules and `tsconfig` `paths`). The index for B is built once per epoch; overlays patch it incrementally.
4. `api_break` when A's removed/renamed/changed export is imported (by name, or via namespace import using that member) by a file that B′ added or changed — or vice versa. Imports from unchanged files are left to L2 (they would be A's own breakage, which A's own toolchain already reports).
5. Pairs with any L1 or L0 signal, or with an import edge between the two sessions' changed files, are queued for L2.

### 4.4 L2 — combined type-check with subtraction (target ≤ 5 s p95)

1. A long-lived TypeScript `LanguageService` per room epoch over a **virtual host**: file reads resolve overlay → base checkout in the engine image, never copying the tree. Script versions are content digests, so a new snapshot only invalidates changed files.
2. Affected set `F` = changed files of both sessions ∪ their direct importers (from the import index) ∪ files importing re-exports of changed exports, capped (default 2 000 files; over the cap → check `F` restricted to changed files and their direct importers, and mark the finding coverage `partial`).
3. Compute semantic + syntactic diagnostics on `F` in three views: `V_A`, `V_B`, `V_AB`.
4. Normalise each diagnostic to `(file, code, flattened message with type names, text of the source line)` — not raw line numbers, which shift between views.
5. Report `combined_type_error` for diagnostics in `V_AB` absent from both `V_A` and `V_B`. Attribute cause using L1 (which session's export change the diagnostic's symbol resolves to); if unattributable, cause names both sessions.
6. Uses the compiler options of the project's `tsconfig.json` in B. Lockfile changed by either session → `setup_required` for the pair (no install during analysis).

### 4.5 L3 — related tests (target ≤ 60 s, debounced 10 s, lowest priority)

1. Only for pairs that are type-clean at L2 but where one session changed code the other session's changed code calls (import edge plus same-module symbol use).
2. Test selection by import graph from the trusted harness configuration (Vitest related mode), restricted to tests importing files changed by both sessions.
3. Run on `V_A`, `V_B`, `V_AB` in the existing constrained runner; report tests passing in both single views and failing in `V_AB` as `combined_test_failure`.
4. Skipped under load or missing prerequisites; the skip is recorded as coverage, never as a pass.

### 4.6 L4 — not part of this design

Residual behavioural interference (same function edited, types and tests pass) is reported by L0 as `same_symbol_edit`. A classifier is out of scope until measured need and an owner decision (ADR-CE-07).

## 5. Scheduling and backpressure

- Trigger: `snapshot.accepted` for session S. Peers: participants with presence `active` (not stale/absent) on the same epoch and spec revision.
- Work unit: `(room, epoch, specRevision, pair {S, P}, snapshot S, snapshot P)`. Identity = SHA-256 of the canonical tuple (reuses `packages/contracts` canonical hashing).
- Per pair: at most one running and one pending unit. A newer unit replaces the pending one; a running unit is cancelled at the next layer boundary and its partial findings discarded.
- Fast-lane worker pool separate from the verification runner lane: default 1 worker, 1 CPU, 1 GiB; L3 jobs are submitted to the runner lane at the lowest priority and never pre-empt approved-profile checks.
- Debounce: none for L0–L2 (companion already debounces); 10 s per pair for L3.

## 6. Data model

Migration `0018_conflict_findings.sql` (proposed):

```sql
CREATE TABLE conflict_analyses (
  analysis_id      text PRIMARY KEY,          -- hash of the work-unit tuple
  room_id          text NOT NULL REFERENCES rooms(room_id),
  epoch            integer NOT NULL,
  spec_revision    integer NOT NULL,
  session_a        text NOT NULL, snapshot_a text NOT NULL,
  session_b        text NOT NULL, snapshot_b text NOT NULL,
  engine_version   text NOT NULL,
  tool_versions    jsonb NOT NULL,            -- {"typescript":"5.9.3","git":"2.x"}
  state            text NOT NULL CHECK (state IN ('queued','running','done','cancelled','failed','setup_required')),
  layers_run       text[] NOT NULL DEFAULT '{}',
  coverage         text NOT NULL DEFAULT 'full' CHECK (coverage IN ('full','partial')),
  started_at timestamptz, finished_at timestamptz,
  error            text
);

CREATE TABLE conflict_findings (
  finding_id       text PRIMARY KEY,          -- hash(analysis-independent identity: kind, cause, effect, snapshots)
  analysis_id      text NOT NULL REFERENCES conflict_analyses(analysis_id),
  room_id          text NOT NULL,
  layer            text NOT NULL CHECK (layer IN ('L0','L1','L2','L3')),
  kind             text NOT NULL CHECK (kind IN ('text_conflict','same_symbol_edit','api_break',
                                                 'declared_shape_drift','combined_type_error','combined_test_failure')),
  severity         text NOT NULL CHECK (severity IN ('break','warning')),
  cause            jsonb NOT NULL,            -- {session, snapshot, file, symbol, change}
  effect           jsonb NOT NULL,            -- {session, snapshot, file, line, code, message, excerpt}
  state            text NOT NULL CHECK (state IN ('open','stale','resolved')),
  opened_at timestamptz NOT NULL, state_changed_at timestamptz NOT NULL,
  superseded_by    text                         -- analysis that made it stale/resolved
);
CREATE INDEX ON conflict_findings (room_id, state);
```

Rows are never updated except `state`, `state_changed_at`, `superseded_by`. Retention follows the room's event retention (see [OPERATIONS.md](OPERATIONS.md)).

## 7. Finding lifecycle

```mermaid
stateDiagram-v2
  [*] --> open: analysis of (Sa, Pb) produces it
  open --> stale: newer snapshot admitted for either session
  stale --> open: re-analysis of newer snapshots produces the same finding identity (new row, new snapshots)
  stale --> resolved: re-analysis of newer snapshots no longer produces it
  open --> resolved: participant leaves/hands off and pair is dropped (reason recorded)
  resolved --> [*]
```

A finding is never cleared by silence, by a failed analysis, or by an older analysis finishing late (R09).

## 8. Interfaces

### 8.1 Room events

| Event | Audience | Payload |
|---|---|---|
| `conflict.opened` | participants = {cause.session, effect.session} + lead | finding summary (kind, severity, files, symbols, snapshot identities) |
| `conflict.stale` | same | finding ID, superseding snapshot |
| `conflict.resolved` | same | finding ID, resolving analysis ID |
| `conflict.unavailable` | all | room, reason (`disabled`, `setup_required`, `engine_error`) |

### 8.2 Delivery to the agent

Rendered with deterministic templates, within the existing 10 000-character budget; at most 5 findings per delivery, then "N more — call the `conflicts` tool".

```
Cocurrent conflict (break, L2 combined type check)
Session A (snapshot 7) changed export getUser(id: string) → getUser(id: UserId) in packages/api/src/users.ts.
Your file apps/web/src/profile.ts:42 now fails: TS2345 Argument of type 'string' is not assignable to parameter of type 'UserId'.
Both are unsaved-to-Git work in progress. Update your call, or ask the lead if the contract should change.
Finding cf_9a1… · stale as soon as either of you saves again.
```

Hooks:
- **PreToolUse** (existing): adds open findings for the session to `additionalContext` when new.
- **PostToolUse** (new) on `Edit|Write|MultiEdit` for Claude Code: same payload, so the notice lands right after the edit that caused or exposed it. Exit 0 always; never blocks.
- Codex: PreToolUse hooks in standalone clones only (CC-007); the MCP tool is the universal fallback.

### 8.3 MCP tool `conflicts`

Input: `{}` or `{ "state": "open" | "stale" | "all" }`; unknown fields refused (CC-008 rule). Output: findings for the calling session, newest first, each with full cause/effect, snapshots, freshness and the rendered text.

### 8.4 HTTP (operator and dashboard)

`GET /pilot/v1/rooms/:roomId/conflicts?state=open` — lead and involved participants only (company/project authorisation unchanged). `GET /pilot/v1/conflicts/health` — operator: queue depth, latency percentiles, last error.

## 9. Security and privacy

- Inputs are already-admitted overlays; the sensitive-path policy has removed credentials before upload.
- L0–L2 parse and type-check but never execute candidate code; they still run in the engine container (no network, read-only base, CPU/memory caps) because type-checking untrusted input can be made slow (pathological types). Per-analysis time cap: 20 s, then `coverage: partial`.
- L3 executes code only through the existing trusted-harness runner.
- Findings store paths, symbol names, diagnostic messages and ≤ 3-line excerpts — no whole files.
- Audience rules prevent a non-involved participant from learning another session's in-progress symbols.

## 10. Failure modes

| Failure | Behaviour |
|---|---|
| Engine crash or timeout | Analysis `failed`; `conflict.unavailable` for the room; admission and verification unaffected; next snapshot retries |
| Lockfile changed by a session | Pair `setup_required`; L0–L1 still run |
| Pathological type-check | 20 s cap; `coverage: partial` |
| Peer absent (> 90 s) | Pair dropped; open findings for it resolved with reason `participant_absent` |
| Delivery budget exceeded | Summary + pointer to `conflicts` tool; never silent truncation |
| Database unavailable | Analyses not recorded; no findings delivered; nothing shown as current |

## 11. Local development mode

`packages/conflicts` ships a CLI for engineers to exercise the library without a server: `cocurrent-conflicts analyze --base <git-ref> --a <dir> --b <dir>` prints findings as JSON. It is a test and debugging tool, not a product path, and does not deliver to agents.

## 12. Implementation status (2026-10-06)

Built in `packages/conflicts` (branch `feature/conflict-engine`):

| Part | Status | Notes |
|---|---|---|
| L0 three-way merge, same-symbol edits | Built | `git merge-file` on temporary files; symbol hashes from the comment-free printed declaration |
| L1 exported API delta | Built | Through the type checker (`getExportsOfModule` + `typeToString`) instead of text signatures, so inferred types count; renames detected by identical type |
| L2 combined type check with subtraction | Built | One long-lived `LanguageService` per view over an in-memory overlay host |
| Local live mode | Built | `cli.js watch` (300 ms debounce) and `cli.js hook` for Claude Code `PostToolUse`; `show` |
| L3 related tests, server fast lane, finding store, events, MCP tool | Not built | E1/E2 in DELIVERY.md; needs CC-005 (PR #24) merged |

Differences from §4–§8, decided during the build:
- Finding id is the identity of the problem (kind, cause, effect), not of the snapshots, so the same break keeps one id across saves and is delivered once; the snapshots travel in `sessions`.
- Capture never runs `git diff`/`status` on a session worktree (they execute `.gitattributes` clean filters); it hashes files itself against `git ls-tree` blob ids and reads only contained regular files.
- Notices quote every repository-derived value; text a teammate's code produced is data, never instructions.

Measured:
- Fixture: renamed export → `api_break` + `combined_type_error` at the caller's line; analysis ≈ 200 ms; save → finding 206–536 ms including the 300 ms debounce; fix → findings cleared on the next analysis.
- `apps/server` (59 files, 23 k lines): cold 1.2 s, warm p95 438 ms (L1 4 ms, L2 436 ms) — inside CE-N02 (5 s).
- Robustness pass (same day): monorepos through project units with workspace packages resolved to source (works with `dist` never built); transitive dependents; L2 limited to files that depend on both sessions' changes; analysis in a worker with a 20 s limit; 30 s re-scan.
- This repository, `packages/contracts` change breaking a new `apps/server` caller: found and attributed; cold 0.87 s, warm 33 ms. `apps/server` bench warm p95 128 ms.
- Five sessions on this repository (10 pairs, edits in five packages): first round 4.8 s; each later save re-checks its 4 pairs in ≈ 40 ms; only the real break reported (no findings on the 9 independent pairs); RSS ≈ 780 MB — memory, not time, is the next ceiling (CE-N06).
- E4 built (same day): language adapters through tree-sitter (WebAssembly, `web-tree-sitter` 0.27 with the official `tree-sitter-python` / `tree-sitter-go` grammars; the `tree-sitter-wasms` bundle does not load in 0.27). Generic same-symbol detection for any loaded grammar; Python and Go exported signatures and imports (relative Python imports, Go packages via `go.mod`). Repositories without TypeScript work. Live: Go signature change in session A → `api_break` for B's new caller 345 ms after B's save. `cli.js languages` prints the coverage table.
- E5 built (2026-10-07): Tier 3 for Python (pyright 1.1.414, bundled) and Go (`go build` from the installed toolchain). Disk views are copy-on-write clones of the baseline without `.git`/`node_modules`, updated per save (CE-017). Checkers run on views A, B and A+B in parallel; only errors present in A+B, in files that depend on both sessions' changes, are reported. Command-line checkers instead of warm language servers: pyright cold ≈ 0.25 s and `go build` ≈ 0.08 s cached on the fixture; live Python break delivered 654 ms after the save (L2 ≈ 310 ms).
- ADR-CE-12 application: pyright (static analysis) and `go build` with `CGO_ENABLED=0`, `GOPROXY=off`, `GOTOOLCHAIN=local`, `-mod=readonly`, `-buildvcs=false` do not execute project code, so they run on the host in that pinned configuration. Checkers that execute code (Rust build scripts, Gradle) still require the sandbox; CE-VV-47 applies when the first one is added.
- Known limit: `go build` type-checks a package only when its imports compile, so while session A's own package is broken a combined break in B's code stays hidden until A's package compiles again (gopls would see it).
- Native: Claude Code 2.1.287 headless session in worktree B received both findings through `PostToolUse` after its edit and stated the required fix.

## 12a. Connected to the server, slice 1 (2026-12-29)

Where this differs from §4–§8, this is what the code does.

- **Flow.** The companion sends, before each snapshot, which of its files are that person's own change and the version each started from (`PUT …/originals/:sha256`, `POST …/changes`). On admission the web server compares that participant with each other one in the compare process (`compare-serve-cli.js`: a Unix socket, no repository, saved files, network, database or Docker; `infra/compose.compare.yaml`). Migration `0023_conflicts.sql` (`0018` was taken).
- **Own change.** A path is a person's change only if they made it differ: it differs from HEAD in the working tree, or a commit of theirs that no shared point holds touches it; and it differs from where it started and from what the shared branches hold. CRLF is read as LF. A person without `user.email` is judged by the working tree alone.
- **Shared points.** Where HEAD meets a remote branch counts if the commit there is somebody else's, or is on the default branch. Over one's own commits there (a pull request merged last, one's own pushed branch) the point is the first commit along first parents that is not, at most 500 back. Commits others put on top of one's own change nothing.
- **Start.** A path one's commits touched starts from the newest shared point, any other from HEAD.
- **Compared from.** Two who both once listed one version of a file as their own change (the last 50 per person and file are kept) are compared from the newest such version; a side still at it has changed nothing. Otherwise from their starts: the older change is moved onto the newer with `git merge-file`, and left out if it does not fit. A person who joined again is not compared with themself. A pair is compared over at most 1,000 files and 8 MiB.
- **Limits of this.** After a teammate commits to your branch and you pull, your earlier commits on it count as shared (a missed clash, never a false one). Work of yours that sits on a shared branch with nobody's commit after it still counts as yours. Someone who undoes work they took over and rewrites the file from their own start is still compared from the version both had. Older and newer starts are told apart by commit time.
- **Open.** Trying the other's version and dropping it again can hide a clash.
- **Open.** On a shared branch that is not the default one, a teammate's work you merged can count as yours until you walk past it.
- **Open.** Taking a line back, or a version that went round three people, can still warn wrongly.
- **Spoken.** Overlapping lines (naming a function both changed) and a removed or renamed exported name the other still imports (TypeScript, JavaScript with `require`, Python, Go). Signature changes, type errors, separate edits of one function, and removed or renamed Python and Go methods are not spoken yet. A rename is called one only when exactly one new name has the same body.
- **When.** Once both have saved nothing for 30 s, or after it has held for 2 minutes. Cleared only when a newer comparison no longer has it and its files have changed; a file that cannot be judged, or that a side only dropped from its list, clears nothing, unless the change has landed and the other now starts from, or holds, those bytes (never for a renamed or removed name, whose callers are then broken). At most three notices for a pair at a time, then one line with the count. A pair that cannot be compared for 5 minutes is told so once, and once when it can be again.
- **Audience.** The two participants only, not the lead: event `finding.updated` (not `conflict.*`), one per person in their own words, with quoted names and paths in the summary. It reaches a session through the ordinary delivery; there is no PostToolUse hook and no MCP tool.
- **Limits (slice 2 or 3).** An import through a `tsconfig` path alias, or through an index file neither side changed, finds nothing. A rename behind such a file is not seen.
- **Not there.** No `status` field or room page, no configuration variables or metrics of OPERATIONS.md (the one setting is `COCURRENT_COMPARE_SOCKET`).

## 13. Multi-language support (proposed, ADR-CE-10)

```mermaid
flowchart LR
  core[Core: pairs, subtraction, finding identity, lifecycle, delivery] --> reg[Adapter registry]
  reg --> ts[TypeScript adapter: compiler API, Tier 3]
  reg --> py[Python adapter: pyright, Tier 3]
  reg --> go[Go adapter: gopls, Tier 3]
  reg --> any[Generic adapter: tree-sitter queries, Tier 2]
  reg --> text[Text: git merge-file, Tier 1]
```

**Adapter interface** (one per language):

| Method | Returns | Used by |
|---|---|---|
| `detect(root)` | Project units (for example a `tsconfig.json`, `pyproject.toml`, `go.mod`) with their file globs | Pairing, coverage table |
| `symbols(file, text)` | Declaration name → normalised body hash; exported signatures | L0 same-symbol, L1 export delta |
| `imports(file, text)` | Files or modules this file depends on | L1 consumers, L2 affected set |
| `diagnostics(view, files)` | `{file, line, code, message, lineText}` | L2 subtraction (unchanged algorithm) |

- **Symbols and imports** come from tree-sitter (WebAssembly build, no native compilation) with a small query file per language. The TypeScript adapter keeps the compiler API because it is already exact.
- **Diagnostics** come from the language's own checker. Checkers that only read from disk get a **materialised view**: a copy-on-write clone of the baseline checkout (APFS `clonefile` on macOS, reflink on Linux) with the overlay written on top, cheap to create and refresh. Language servers stay warm per view.
- **Monorepos** are a set of project units. Workspace packages resolve to their source in the view, not to built output, so a change in one package reaches its consumers in another.
- **Coverage** is published from the registry: language, tier, checker and version, extractors.

## 14. Cross-language boundary layer (proposed, ADR-CE-11)

Runs between L1 and L2. It models what crosses a process boundary and checks it per pair exactly like exports.

```mermaid
flowchart LR
  subgraph Session A view
    P[Producers: routes and response fields, tables/columns, topics, config keys]
  end
  subgraph Session B view
    C[Consumers: HTTP calls and fields read, queries, subscribers, key reads]
  end
  S[(Contract files: OpenAPI, proto, GraphQL, migrations)] --> P
  S --> C
  P -- changed in A --> M{Matched identifier?}
  C -- used in B --> M
  M -- yes --> F[contract_break / schema_break finding]
```

**Boundary graph.** Nodes are identifiers that cross a boundary: `http:GET /users/{id}` with fields, `sql:users.email`, `topic:order.created` with payload fields, `env:STRIPE_KEY`. Each node has producer and consumer locations (file, line, extractor). The graph is built per view and patched incrementally per save, like the import index.

**Sources, strongest first.**
1. **Contract files.** OpenAPI, protobuf, GraphQL SDL, JSON Schema, SQL migrations and AsyncAPI are parsed directly. A breaking change between base and a session's view is computed with established tools (`oasdiff`, `buf breaking`, `graphql-inspector`) run in the sandbox. Consumers are found through generated client types (which then also fail L2) and through extracted calls.
2. **Extractors.** Per-framework tree-sitter queries: FastAPI and pydantic models, Express/Fastify/Next route handlers, Go Gin/net-http, Spring; `fetch`/axios calls with literal or template URLs; SQL in migrations, raw queries and common ORMs; event publish/subscribe calls; environment and config reads.
3. **Combined tests (L3).** Approved cross-stack integration or consumer-driven contract tests on the combined tree.

**Pair check.** For sessions A and B: producers whose node or fields changed between base and A's view, intersected with consumers present in B's view (and the reverse) → `contract_break`. Route paths are normalised (`/users/:id` = `/users/{id}`) and matched together with the HTTP method; a dynamic URL the extractor cannot resolve is not matched (precision over recall). A finding names the extractor or schema tool, both locations and, when the path maps to one, the approved spec-graph `contract` node.

**New finding kinds.** `schema_break` (contract file changed incompatibly; consumer in the other view) and `contract_break` (extracted producer changed; consumer in the other view). Both `severity: break`, `authority: deterministic`, delivered and rendered like every other finding.

**What it cannot see.** Changes in meaning with the same shape (a field still present but in different units), and boundaries no extractor understands. Those stay with L3 tests and the whole-room verification lane.
