# FND-01 companion interface note (provisional)

From: aditya (FND-01, branch `agent/aditya/w0`)
For: aditya-jee (CMP-01) via the coordinator; satyam (CAP-01) for the operation envelope
Status: **PROVISIONAL.** Satyam, Priyanshu and Aayush have not reviewed these interfaces.
Nothing here is a frozen contract until the coordinator records that review.

Aditya Jee does not need to wait for this to run CMP-01 local capture proofs. Everything
below is derived from `specs/protocol.schema.json` at protocol version `0.2.0`, which
already existed in the foundation; the only schema edit this ticket made is recorded in
§8. Where I propose something the schema does not yet state, it is labelled PROPOSED.

---

## 1. What is available to import today

`@cocurrent/contracts` (packages/contracts, `workspace:*`) exports:

```ts
import {
  PROTOCOL_VERSION,          // "0.2.0"
  canonicalJson, canonicalHash, sha256Hex, requestBodyHash, sortById,
  validateSnapshot, validateEvent, validateEventPage, validateHeartbeat,
  validateOperationInput, validateOperationResult, validateContextBundle,
  OPERATIONS, commandFor, commandForMcpTool, isOperation, defNameFor,
} from "@cocurrent/contracts";
```

Every validator returns `{ ok: true }` or `{ ok: false, issues: [{ path, message, keyword }] }`,
where `path` is a JSON Pointer into the offending value. Generated types for all 80 schema
definitions (`Snapshot`, `Event`, `Heartbeat`, `ContextBundle`, `Finding`, …) are exported
as types from the same entry point.

Add it with `"@cocurrent/contracts": "workspace:*"`. New third-party dependencies still
come to me rather than into the root lockfile directly.

---

## 2. Canonical hashing — the part most likely to bite

Manifest, bundle, proposal and idempotency digests all use one encoding
(docs/CONTRACTS.md): object keys sorted recursively, array order preserved, no whitespace,
UTF-8, integers only. Two details are easy to get wrong and are already covered by tests:

- **Sort by code point, not UTF-16 code unit.** `Object.keys(o).sort()` orders an astral
  character such as `U+1F600` *before* `U+FF21`, because its leading surrogate is `0xD83D`.
  Python sorts by code point and would disagree. `canonicalJson` sorts by code point.
- **Reject rather than encode.** Non-integer numbers, unsafe integers, unpaired surrogates,
  `undefined` properties and non-plain objects throw `CanonicalJsonError` naming the path.
  A lone surrogate has no UTF-8 encoding, so JS and Python could not agree on it.

`-0` normalises to `0`. Arrays that model sets must be ordered before hashing; use
`sortById(items)`, which sorts by the same code-point comparator and does not mutate.

The encoding is byte-identical to
`json.dumps(v, sort_keys=True, separators=(",", ":"), ensure_ascii=False)`.
`packages/contracts/test/parity.test.ts` spawns `python3` and asserts this on nine cases
including control characters, astral planes and a snapshot-shaped record — both the digest
and the canonical text itself. Please compute `manifestHash` with `canonicalHash`, not a
hand-rolled `JSON.stringify`.

---

## 3. Baseline, epoch and manifest identity

From `#/$defs/Snapshot`, all fields required:

| Field | Shape | Meaning |
|---|---|---|
| `protocolVersion` | `"0.2.0"` | const |
| `projectId`, `sessionId`, `epochId` | `^[a-zA-Z][a-zA-Z0-9._-]{0,95}$` | bounded ASCII ids, never display names |
| `baseCommit` | `^[a-f0-9]{40,64}$` | the epoch's baseline commit, not your branch tip |
| `sequence` | integer `>= 1` | per session, monotonic; see §5 |
| `specRevision`, `intentRevision` | integer `>= 0` | what the overlay was produced against |
| `manifestHash` | `^[a-f0-9]{64}$` | lowercase hex sha-256 |
| `files[]` | `{ path, operation, sha256, size, mode }` | complete overlay |

`files[].operation` is `upsert` or `delete`. `sha256` is `null` for a `delete` and the
lowercase content digest for an `upsert`. `mode` is `"100644"` or `"100755"` only — there
is no symlink or submodule mode, which matches the docs/SECURITY.md admission rules.
`files` has `uniqueItems: true`.

The epoch is chosen by `project.configure` and carries the baseline commit; a snapshot
cannot pick its own base (docs/BOOTSTRAP.md). Overlays are relative to `baseCommit`,
including committed descendant changes, so a snapshot is not "the dirty files" — it is the
full difference between the epoch baseline and what is currently saved.

PROPOSED, not in the schema: `manifestHash` should be `canonicalHash` of the manifest
object with `manifestHash` itself omitted. The schema fixes neither the pre-image nor
whether `files` is sorted before hashing. I propose sorting `files` by `path` (code point)
and hashing the whole object minus `manifestHash`. **Please confirm before you implement it**
— if we each pick a different pre-image, every snapshot is rejected at admission. This is
the single highest-risk open item between our two packages.

---

## 4. Upload admission

`PUT /v1/blobs/{sha256}` with `application/octet-stream`, path parameter `^[a-f0-9]{64}$`.
`201` when stored, `413` when the size limit is exceeded. Then
`POST /v1/snapshots` with the manifest; `202` once every referenced blob is verified
present, `409` on epoch, sequence or hash mismatch.

So the order is: upload missing blobs first, submit the manifest second. The server
verifies the digest of what it received against the name it was stored under, and a
corrupted or missing blob invalidates that snapshot rather than silently truncating it.

Server-side limits from docs/PRD.md are 20MB of text overlay per session and 1MB per file;
the API's own body limit is `COCURRENT_MAX_BODY_BYTES`, default 1048576.

Neither endpoint is implemented yet. Both currently answer `501` with a
`CAPABILITY_MISSING` envelope (§7), which is a real response you can code against.

---

## 5. Monotonic snapshot sequence

`sequence` is an integer `>= 1`, scoped to `project + session`. The server rejects a stale
or duplicate sequence with `409` (docs/SYSTEM-DESIGN.md: "The server rejects mismatched
epochs and stale sequences"), and the scheduler selects the latest fresh snapshot per
session. Practical consequences for the companion:

- Persist the last accepted sequence in your per-worktree SQLite transactionally with the
  manifest you sent, so a crash between send and acknowledge cannot reuse a number.
- After reconnect, reconcile first and send only the latest reconciled snapshot; do not
  replay a backlog of intermediate saves.
- An epoch change resets the meaningful history. Treat `epochId` as part of the key.

PROPOSED, not in the schema: whether `sequence` must be strictly `previous + 1` or merely
increasing. I intend to enforce *strictly increasing* and not contiguous, so a dropped
intermediate capture does not wedge a session. Say so if CMP-01 needs contiguity.

---

## 6. Heartbeat and event cursor

`POST /v1/sessions/heartbeat`, body `#/$defs/Heartbeat`, all fields required:
`projectId`, `sessionId`, `epochId` (nullable), `specRevision`, `intentRevision`,
`lastSnapshotSequence` (integer `>= 0`, so `0` means "none yet"). `200` refreshes the lease
for the authenticated owner, `403` if you are not the session owner. This is an automatic
companion endpoint, never a user slash action (docs/BOOTSTRAP.md).

`GET /v1/events?after=<int>&projectId=<id>` returns `#/$defs/EventPage`. Event identity is
`project + sequence`, monotonic per project. Event types are exactly:
`spec.approved`, `intent.changed`, `snapshot.accepted`, `context.stale`, `finding.updated`,
`candidate.updated`, `session.offline`, `project.configured`.

Correctness rules that matter more than the wire shape:

- **Cursor replay is the correctness mechanism; SSE is only a delivery optimisation.**
  Persist `lastAppliedSequence` transactionally with the local cache change it caused.
- Delivery is at-least-once, so handlers must be idempotent. A replayed sequence must not
  produce a second state transition.
- If retention has expired the server sends `reset_required` and you must do an
  authoritative refresh rather than assuming continuity.
- An offline companion may show its last context marked stale. It may not claim live
  coordination.

`ContextBundle` carries its own `eventCursor`, so a bundle tells you the exact event
position its contents correspond to.

---

## 7. The operation envelope you will get today

Every operation answers with the strict variant for that operation, discriminated by
`operation` and `ok`. `ok:true` requires `error:null`; `ok:false` requires `data:{}` and a
structured error. There is no generic `data: object` anywhere.

A refusal from the current server looks exactly like this and validates against
`#/$defs/Result_define`:

```json
{
  "operation": "define",
  "requestId": "req.1",
  "ok": false,
  "revision": 0,
  "data": {},
  "error": {
    "code": "CAPABILITY_MISSING",
    "message": "define is not implemented",
    "retryable": false,
    "details": [
      "FND-01 froze the request and response contract only",
      "coordination transactions land with FND-02"
    ]
  }
}
```

`requestId` is echoed when it matches `^[a-zA-Z][a-zA-Z0-9._-]{0,95}$`, otherwise it is
`"unknown"` — a malformed body still yields a schema-valid envelope, so your client can
always parse the reply.

Note for intent handling: `#/$defs/Intent` has **no free-text prompt field**. It carries
`taskIds`, `requirementIds`, `contractIds`, `plannedPaths`, `summary`,
`expectedSpecRevision` and `expectedIntentRevision`, all required. The native agent
resolves the human's prompt to approved IDs; raw prompt text does not cross the wire
(product rule R01). A request carrying `prompt` is rejected, and there is a test for it.

`Error.code` is a closed enum: `INVALID_INPUT`, `UNAUTHENTICATED`, `FORBIDDEN`,
`NOT_FOUND`, `REVISION_CONFLICT`, `AMBIGUOUS_INTENT`, `SCOPE_CONFLICT`, `STALE_CONTEXT`,
`CAPABILITY_MISSING`, `SETUP_REQUIRED`, `RATE_LIMITED`, `OFFLINE`, `INTERNAL`.

---

## 8. Changes I made, and changes I am asking for

**Made (schema, committed):** `specs/protocol.schema.json`, `AgentReport.allOf[0].then.properties.tests`
gained `"type": "array"` next to its existing `"minItems": 1`. Ajv strict mode refuses a
type-specific keyword with no declared type, so `AgentReport` could not compile at all.
Semantically inert: `minItems` only ever constrains arrays, and the outer `properties.tests`
already declares `type: "array"`. This was the only strict-mode defect across all 80
definitions. No other schema file changed.

**Requested — HTTP status for three error codes.** `specs/openapi.json` documents
`400/401/403/409/429` per operation, but the `Error` enum contains codes with no mapped
status. I currently map `NOT_FOUND -> 404`, `CAPABILITY_MISSING -> 501`,
`SETUP_REQUIRED -> 503`, `OFFLINE -> 503`, `INTERNAL -> 500` in
`apps/server/src/errors.ts`. I did not edit openapi.json, because the other owners have not
reviewed it. Clients should key off `error.code`, not the status, until this is settled.

**Requested — confirm §3 `manifestHash` pre-image and §5 sequence contiguity.** These are
the two places where an independent guess on either side produces rejected snapshots rather
than a compile error.

**Not requested, but worth knowing:** the generated wire type for the error object is named
`Error` and will shadow the global if you import it by name. Import it aliased.

---

## 9. What is deliberately absent

No session enrollment, membership, device credential store, lease acquisition, context
building, snapshot persistence, blob storage, outbox, event stream, candidate selection or
findings exist yet. The bearer credential is required to be present but is **not verified** —
there is no credential store until FND-02, so a present token is never treated as
authenticated, and no route can return business data. Do not build against a stub that
appears to authenticate you.

The local Unix-socket IPC envelope between bridge and companion (docs/CONTRACTS.md) is not
specified beyond "the same operation envelope with a local binding handshake". That belongs
with Satyam's CAP-01 and your CMP-01 together; I have not pre-empted it.
