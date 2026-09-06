# Aditya 3 — demo capture wrapper: watched snapshots with matching blobs — READY_FOR_REVIEW

**Executor:** Aditya 3, continuing the owned `aditya-jee` assignment. Same worktree, same branch.

| | |
|---|---|
| Foundation (`baseCommit`) | `460da9252808ad564384b509b48eef2218b08c5c` |
| **Tested implementation** (`headCommit`) | `d65ff12a4d3289e483d87574dabf8e84afdf47ff` |
| Early runnable push for C1 | `cbc94d00f7f5a44b3c21c2ea66b794f8b93954b6` |
| Reconciled from | `16390fb480b073c109f281b62b3fdfeeb3d2a1df`, clean |
| Environment | node 24.20.0, pnpm 10.11.0, **chokidar 5.0.0** (readdirp 5.1.1), macOS |
| Tests | **131** proof + **29** real-dependency package (17 watcher + 12 demo) |

## 1. What C1 needs

```js
import { startDemoCapture } from '@cocurrent/companion/demo';   // apps/companion/demo/index.mjs

const handle = await startDemoCapture({          // resolves after REAL watcher readiness
  binding: { projectId, sessionId, epochId, baseCommit, specRevision, intentRevision, worktree },
  stateDir,                                      // outside the worktree, outside any .git (enforced)
  nextSequence,                                  // server-owned counter; awaited; no local fallback
  onSnapshot,                                    // async ({manifest, blobsDir}) => void
  onError,                                       // async ({binding, reason, error}) => void
});
// handle: { stop: async () => void, state: () => object, blobsDir: string }
```

Dependency: `chokidar` pinned `5.0.0`. Start, real saves and the 30s sweep all fire callbacks
automatically — **there is no manual capture command**.

## 2. The critical link, and why it holds

`onSnapshot({manifest, blobsDir})` fires **only** when every upsert already exists at
`blobsDir/<sha256>` with bytes matching **both hash and length**.

That is structural, not hopeful. `captureOverlay` gained an optional **`onBytes` sink** that hands out the
exact bytes each digest was computed from — from the same `O_NOFOLLOW` descriptor that `fstat` validated.
**No path is ever re-read to produce a blob**, because a second read can observe different bytes and would
publish a manifest and a blob that disagree. If retained bytes are ever missing or the wrong length, the
**whole capture** is retried (bounded, `MAX_COHERENCE_ATTEMPTS = 3`) and then refused. A corrupt pair is
never published.

The sink is additive: omitting it discards the bytes exactly as before, which is why both proof snapshot
manifest hashes are **byte-identical** to every accepted run.

**Blob store.** Written with the exclusive `wx` flag to a private temp name, then renamed — atomic. An
existing blob is **verified against its own digest** before reuse: an entry that does not hash to its own
name is corruption, not a cache hit. After the manifest is built, every blob is read back off disk and
re-checked against it before `onSnapshot` fires.

## 3. Serialization — the thing that was easy to get wrong

The scheduler's consumer callbacks are **synchronous and not awaited**. Passing an async `onResult` to that
void callback would not have been awaited, and publication would have escaped the single serialized
operation.

So **all** async publication work — blob writes, `nextSequence()`, `onSnapshot` — happens inside the
**capture callback**, which the scheduler *does* await. One capture at a time therefore still means one
publication at a time, with **no scheduler lifecycle change**.

## 4. Preserved safeguards

| Safeguard | Behaviour |
|---|---|
| Baseline mismatch | refuses; publishes nothing |
| Unsupported source | refuses conservatively through `buildSnapshot`; publishes nothing, writes no blob |
| Binding generations | a stale publication is dropped before `onSnapshot` |
| One capture | unchanged; publication inherits it |
| `stop()` | awaits chokidar close; suppresses late publication; repeat-safe |
| Failed/obsolete `onSnapshot` | reported, **never** counted as a publication, no retry spin |
| `nextSequence` | injected and awaited; **no process-local counter** — that would be a second session authority |
| `stateDir` | refused if inside the worktree or inside any `.git` |
| Wire manifest | no blob bytes, no local paths — asserted by test |
| Empty overlays, deletions | both publish; a deletion carries `sha256: null`, `size: 0`, no blob |

## 5. Blob-equality evidence

Every demo test runs `assertBlobsMatchManifest`: for each upsert it reads `blobsDir/<sha256>` back off disk
and requires the length **and** SHA-256 to equal the manifest entry.

| Case | Result |
|---|---|
| Real save | blob holds the literal saved string; digest matches; sequence from the injected counter; sequences strictly increasing |
| Temp-file + rename atomic save | publishes the **final** bytes; temp path never shipped |
| Deletion + earlier edit | deletion `sha256:null/size:0`; the earlier edit's blob still present and matching |
| Blob reuse | identical content reused after verification (`blobsReused ≥ 1`), new content written |
| Manifest hygiene | manifest contains neither `blobsDir`, nor the worktree path, nor blob content; exactly the 10 wire keys |
| Forced between-read mutation (**seam**) | every publication still coherent; the changed content later publishes on its own terms |
| Ineligible capture | 0 publications, `overlay_ineligible` reported, **0 files** in the blob dir |
| Rejecting `onSnapshot` | reported; `published` stays 0; ≤1 further capture in 1.2s (no spin) |
| Two bindings | `session.api`/`session.ui` isolated; separate stateDirs and blobsDirs; sibling HEAD/index/files untouched |
| Startup + missed events | a save made *before* start is published by the startup reconcile; a commit with no save event still carried |
| `stop()` | watcher `closed`; no publication after; repeat-safe |
| `stateDir` guards | inside-worktree and inside-`.git` both rejected; missing `nextSequence` rejected |

**Observed real Chokidar events:** real save, atomic rename, deletion, startup reconcile, periodic sweep.
**Injected seams, labelled:** the between-read mutation (at the `nextSequence` boundary) and the rejecting
`onSnapshot`. No seam is presented as watcher behaviour.

## 6. Commands and exits

| Command | Exit |
|---|---|
| `pnpm test:demo` (composite, real chokidar) | 0 — **12/12** |
| `pnpm test` (watcher + demo) | 0 — **29/29** |
| `apps/companion/proof/run-proof.sh …` | 0 — **131/131**, hashes unchanged |
| `oxlint --deny-warnings apps packages` | 0 |
| `prettier --check "apps/companion/*.json"` | 0 |
| `validate_pack` / `simulate_graph` / `validate_schemas` | 0 / 0 / 0 |
| `git diff --check 460da925 HEAD` | 0 |
| `CMP-01-DEMO-01.json` vs real `#/$defs/AgentReport` | 0 |

Snapshot hashes: session.a `014bd3b7…`, session.b `daac3e32…` — unchanged.

## 7. Remaining limits

This is **demo publication, not product completion**. C1 owns the HTTP endpoints, SSE feed, bootstrap and
probes.

No transport, admission, upload, IPC, native client or UI — `onSnapshot` is a **local** handoff and claims
nothing about server acceptance. The sequence counter is **injected**; nothing here persists it or proves
it durable across restarts. The blob store has **no retention or garbage collection** and grows for the
life of the session state directory. Real-event coverage is **macOS only**.

A manifest is still **not** an atomic filesystem snapshot — per entry exact, across entries an interval.
Publishing blobs alongside it does not change that; it makes the *pair* coherent, which is a different and
weaker claim. The ancestor directory-replacement race remains narrowed, not eliminated.
Baseline-unrepresentable source still blocks eligibility entirely under fixed `B`.

One deliberate behaviour worth flagging: `start()` and watcher-ready each reconcile, so an unchanged
worktree produces more than one empty publication, each consuming a server sequence. Suppressing duplicates
would make the 30s sweep silent on a quiet tree, which is worse for a demo.

**Dirty state:** none. Only `apps/companion/**` and own coordination paths were staged — no root manifest,
lockfile, shared schema, peer file or coordinator state. Reports CMP-01-01…07 preserved.
