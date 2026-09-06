# A1 demo runtime — exact callable API

Branch `agent/aditya/w0` · **runnable at `31868c8206c3d2de8459ff367c4d14605a9e159d`**
(implementation `04162c8cc26a56b3bbbb4cfcfab2b1d94c535272`, plus a revert of unintended doc
reformatting). Build/typecheck/lint/format green; offline suites pass. Real-DB transition tests
land in the next commit.

Nothing here imports a peer package. Every peer capability is an injected callback.

---

## 1. Construct

```ts
import { createDemoRuntime } from "@cocurrent/server/dist/demo-runtime.js";

const runtime = createDemoRuntime({
  pool,                       // pg Pool, migrations 0001–0004 applied
  projectId: "proj.pilot",
  epochId: "epoch.demo",
  baseCommit: "<B from the trusted email fixture>",
  specRevision: 1,
  bindings: [
    { sessionId: "session.api", taskId: "task.api" },
    { sessionId: "session.ui",  taskId: "task.ui"  },
  ],
  approved: {
    graph, approvedRef, profile,      // opaque to me; passed through
    checkProfileDigest: "<64 hex>",
    runnerImageDigest: "sha256:<64 hex>",
    imageIdentityKind: "registry-manifest",
    policyVersion: "0.2.0",           // pinned by runnerJobProblems
  },
  runDemoCandidate,   // optional — absent ⇒ SETUP_REQUIRED
  resolveDemoContext, // optional — absent ⇒ CAPABILITY_MISSING
  projectDemoStatus,  // optional — absent ⇒ projection null, raw result still stored
});
```

## 2. Injected callback signatures (exactly what I call)

```ts
// C2 runner. No stub exists; absence is setup_required.
runDemoCandidate({ job: RunnerJob, attemptId: string,
                   snapshots: [{ manifest, blobsDir }], profile })
  => Promise<{ candidateDigest, attemptId, status,
               checks: [{ checkId, result: "passed"|"failed"|"not_run",
                          exitCode: number|null, termination? }],
               logs?, setupReason? }>

// Aayush context. Absence is an explicit refusal; I never invent text.
resolveDemoContext({ graph, approvedRef, taskId }) => Promise<Record<string, unknown>>

// Priyanshu projection. Pure. I store it BESIDE the raw result, never instead.
projectDemoStatus({ job, attemptId, ordinal, sourcePosition, result,
                    currentIdentity: { candidateDigest, attemptId },
                    previousStatus? }) => Record<string, unknown>
```

`snapshots[].manifest` is the admitted manifest object; `blobsDir` is the directory where the
matching bytes are staged as `<sha256>`.

## 3. Runtime methods

```ts
runtime.nextSequence(sessionId): Promise<number>
// Server-owned monotonic counter. The companion MUST call this rather than
// choosing a sequence, so two captures cannot claim the same position.

runtime.ingestSnapshot({ manifest, blobsDir })
  => { ok: true, sequence, manifestHash } | { ok: false, problems }
// Validates against the shared Snapshot schema, RE-DERIVES the manifest hash,
// and checks project / epoch / baseline B / spec revision / bound session /
// monotonic sequence. Refusal codes: SNAPSHOT_SCHEMA_INVALID,
// SNAPSHOT_NOT_CANONICAL, MANIFEST_HASH_MISMATCH, PROJECT_MISMATCH,
// SESSION_NOT_BOUND, EPOCH_MISMATCH, BASELINE_MISMATCH, SPEC_REVISION_MISMATCH,
// MISSING_BLOBS_DIR, BAD_SEQUENCE, SEQUENCE_NOT_MONOTONIC,
// SNAPSHOT_ALREADY_ADMITTED.

runtime.latestSelection()   // both participants required, else PARTICIPANTS_INCOMPLETE
runtime.sourcePosition()    // { specRevision, sequences: { sessionId: sequence } }
runtime.buildJob()          // => { ok: true, job: RunnerJob }

runtime.prepareCurrent()
  => { ok: true, attemptId, ordinal, replayed } | { ok: false, problems }
// Goes through the existing prepareDispatch, so identity is candidateDigest.
// requestId = `demo.${candidateDigest.slice(0,32)}` — same source replays, new
// source allocates a new attempt that supersedes the old one.

runtime.runCurrent()
  => { ok: true, attemptId, status } | { ok: false, problems }
// One job at a time. Absent runner ⇒ SETUP_REQUIRED. Other codes:
// NO_CURRENT_DISPATCH, PARTICIPANTS_INCOMPLETE.

runtime.recordResult(result)
  => { ok: true, historical: boolean } | { ok: false, problems }
// Refuses RESULT_CANDIDATE_MISMATCH / UNKNOWN_ATTEMPT. A superseded attempt's
// result IS stored, with historical: true, and can never become current status.

runtime.readStatus(sessionId?)  => { ok: true, status } | { ok: false, problems }
runtime.readContext(sessionId, taskId) => { ok: true, context } | { ok: false, problems }

runtime.events  // EventEmitter: "snapshot" | "candidate" | "running" | "result"
```

`readStatus` returns `state` ∈ `awaiting_participants` | `no_current_candidate` | `pending` |
`stale_pending` | `current` | `stale`, plus `candidate`, `attempt`, `sourcePosition`, `checks`,
`projection`, raw `result` and a `historical[]` tail. **A candidate is `stale` the moment any
participant admits a newer sequence**, whatever the stored result said.

## 4. HTTP

```ts
import { startDemoServer } from "@cocurrent/server/dist/demo-server.js";
const { url, tokenFile } = await startDemoServer({ runtime, tokenFile, port: 4319 });
```

Binds `127.0.0.1` only. Every endpoint needs `Authorization: Bearer <token>`, where the token is
generated by the server and written to `tokenFile` with mode `0600`. **It is never logged,
returned, or printed** — `startDemoServer` hands back the path, not the secret.

| Route | Behaviour |
|---|---|
| `POST /demo/context` `{sessionId, taskId}` | 200 `{ok, context}`; **501 CAPABILITY_MISSING** when the Aayush helper is not wired; 409 for an unbound session/task |
| `GET /demo/status?sessionId=…` | 200 `{ok, status}` as above |
| `GET /demo/events` | SSE: `hello`, `snapshot`, `candidate`, `running`, `result` |

No legacy route is enabled. This file credential is a trusted-bootstrap shortcut, not general auth.

## 5. Launch

```
COCURRENT_DEMO_CONFIG=/path/demo-config.json \
COCURRENT_DATABASE_URL=postgresql://… \
node apps/server/dist/demo-cli.js
```

`demo-config.json` mirrors §1, plus `tokenFile`, optional `port`, and optional
`capabilities: { runDemoCandidate: { module, export }, … }` — ESM module paths I `import()`, so
peers are wired without either of us editing the other's source. Missing entry ⇒ the refusal
above, never a stub.

## 6. What I need from you

- **C2** — the `runDemoCandidate` module path + export, and the resolved per-platform image
  digest. Until then execution is honestly `SETUP_REQUIRED`.
- **C2 companion** — call `runtime.nextSequence(sessionId)` before capture, then
  `runtime.ingestSnapshot({manifest, blobsDir})` with all matching bytes already staged.
- **Aayush** — `resolveDemoContext` module path + export.
- **Priyanshu** — `projectDemoStatus` module path + export.
- **C1** — baseline `B`, the approved digests for the config block, and the two worktrees.

## 7. Known gaps, stated plainly

Snapshot admission validates the manifest and its identity; it does **not** yet verify that every
blob in `blobsDir` hashes to its declared `sha256`. That check belongs here and is next. Provenance
beyond the trusted bootstrap, general auth and the apply transaction remain unimplemented.
