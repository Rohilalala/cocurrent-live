# FND-01 companion interface note (provisional)

From: aditya (FND-01, branch `agent/aditya/w0`)
For: aditya-jee (CMP-01) via the coordinator; satyam (CAP-01) for the operation envelope
Status: **PROVISIONAL.** Satyam, Priyanshu, Aayush and Aditya 2 have not reviewed these
interfaces. Nothing here is a frozen contract until the coordinator records that review.

**Revision 2, 2026-09-06 (FND-01-02).** Sections 3 and 5 contained two errors and are
corrected in place, marked CORRECTED. Read those before implementing anything.

Aditya Jee does not need to wait for this to run CMP-01 local capture proofs. Everything
below is derived from `specs/protocol.schema.json` at protocol version `0.2.0`, which
already existed in the foundation; the only schema edit this ticket made is recorded in
§8. Where I propose something the schema does not yet state, it is labelled PROPOSED, and
where the coordinator has since answered, it is labelled CORRECTED.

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
  // snapshot manifest identity (see section 3) -- use these, do not re-derive
  manifestHash, signManifest, verifyManifestHash, assertCanonicalManifest,
  comparePaths, SNAPSHOT_FIXTURE,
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

**CORRECTED 2026-09-06 — this was already settled and I missed it.** I called the
pre-image unspecified; it is defined at docs/SNAPSHOTS.md:13, and coordinator clarification
01 confirms it: hash the whole manifest with only `manifestHash` omitted, so
`protocolVersion`, `projectId`, `sessionId`, `epochId`, `baseCommit`, `sequence`,
`specRevision`, `intentRevision` and `files` are all inside the digest.

Do not implement this yourself. `@cocurrent/contracts` now exports the single shared
implementation — `manifestHash`, `signManifest`, `verifyManifestHash`,
`assertCanonicalManifest` and `comparePaths` — plus `SNAPSHOT_FIXTURE`, a complete manifest
with its canonical text and expected digest
`67992f9cb5059ba094319a3e006cc477f73a9273bdcecf03fa06b734a83d93b2`. The fixture mixes
ASCII, U+FF41 and U+1F600 paths precisely so an implementation using JavaScript's default
UTF-16 sort produces a different digest instead of agreeing on ASCII-only data. Consume the
fixture and the helper after an accepted dependency dispatch; your existing proof matches
the field-selection rule on its ASCII fixtures, but its generic sorting and number handling
are not a substitute for the shared hardened implementation.

The server rejects a non-canonical manifest rather than normalising it, so unsorted or
duplicated paths are an admission error, not something silently repaired.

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

`sequence` is an integer `>= 1`, scoped to `project + session`. The scheduler selects the
latest fresh snapshot per session. Note that "the server rejects stale sequences"
(docs/SYSTEM-DESIGN.md) does **not** mean every repeat is a `409`: an exact retry is
idempotent. Practical consequences for the companion:

**CORRECTED 2026-09-06.** Coordinator clarification 01 answers this, and two points below
were wrong in my first note.

- New sequence values are **strictly increasing, with gaps allowed**. N then N+2 is valid.
  A skipped local capture must not wedge a session.
- An identical retry is **idempotent, not a conflict**. docs/SNAPSHOTS.md:16 already said so;
  my earlier suggestion to reject every duplicate contradicted it. Same project/session/
  sequence with the same persisted manifest returns the prior outcome without a second
  transition. Same sequence with different content conflicts. A lower unseen sequence never
  becomes current, and a retry never bypasses authentication or epoch checks.
- **I was wrong that an epoch change resets the history.** Keep the sequence monotonic for a
  session's lifetime *across* epochs; do not reset because `epochId` changed. A genuinely
  new session may start at 1. Resetting would reuse numbers under the per-session rule. The
  epoch and baseline are validated independently and a stale epoch is refused.
- Reserve and persist the outgoing sequence **and the exact manifest before sending**, then
  persist acknowledgement state separately. Persisting only the last acknowledged sequence
  is insufficient: a crash after server acceptance but before the acknowledgement would
  reuse a number for different content. After reconnect, recover any uncertain persisted
  submission and reconcile current saved state; do not replay every intermediate save.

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

**Answered by the coordinator, no longer open.** Both questions in my first note were
resolved by clarification 01 and are corrected in §3 and §5 above; the shared fixture and
helper now exist in `@cocurrent/contracts`. Neither was actually an open contract question:
the manifest pre-image was already at docs/SNAPSHOTS.md:13 and retry idempotency at
docs/SNAPSHOTS.md:16. I have incorporated both into docs/SNAPSHOTS.md and docs/CONTRACTS.md.

**Your limitations / deletion-mode requests are recorded, not silently adopted.** They need
a complete contract proposal covering the reason enum, path validation, canonical ordering
and eligibility, with schema, examples, generated types and consumers migrated together and
the designated lead's approval. I have not mixed a new limitations wire format into this
correction. If `limitations` becomes an approved required Snapshot field it enters the same
manifest hash.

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
