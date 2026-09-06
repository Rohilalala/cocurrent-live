# Shared contract change request

- **Requesting agent / ticket / current base:** aditya-jee / CMP-01 (milestone 1) / base `460da9252808ad564384b509b48eef2218b08c5c`, implementation commit `c05a79eeddc78353f05011e2a00f6603de9123ff` on `agent/aditya-jee/w0`.
- **Owner requested:** Aditya (owns `specs/**` and generated shared types).

## Request 1 — Snapshot has nowhere to declare what it could not capture

- **Problem and concrete failing consumer:** `docs/SNAPSHOTS.md` requires "Report unsupported files explicitly rather than claiming their absence is safe", and PRODUCT-RULES R18 requires unmapped/uncovered source to stay visible. `specs/protocol.schema.json#/$defs/Snapshot` sets `additionalProperties: false` and has no field for this, so a companion that correctly refuses a symlink, submodule, binary or >1MB file must either drop that fact on the floor or send an invalid snapshot. The server, analysis and runner then cannot distinguish "this path is unchanged" from "this path was refused", which is exactly the silent full-coverage claim the rules forbid. My capture already computes this list (`overlay.unsupported`, `overlay.excluded`, `overlay.unstable`) and currently has to discard it to produce a schema-valid snapshot.
- **Current schema:** `Snapshot` requires `protocolVersion, projectId, sessionId, epochId, baseCommit, sequence, specRevision, intentRevision, manifestHash, files`; `additionalProperties: false`.
- **Proposed exact schema addition** (new required property `limitations`):

```json
"limitations": {
  "type": "array",
  "uniqueItems": true,
  "items": {
    "type": "object",
    "additionalProperties": false,
    "required": ["path", "reason"],
    "properties": {
      "path": { "type": "string", "minLength": 1 },
      "reason": {
        "type": "string",
        "enum": ["symlink", "submodule", "binary", "file_too_large",
                 "excluded_path", "unsafe_path", "not_a_regular_file",
                 "directory_replaces_file", "changed_during_capture"]
      }
    }
  }
}
```

- **Example output** (abbreviated, from the fixture in `apps/companion/proof`):

```json
{
  "files": [
    { "path": "src/alpha.ts", "operation": "upsert", "sha256": "…", "size": 44, "mode": "100644" },
    { "path": "docs/note.md", "operation": "delete", "sha256": null, "size": 0, "mode": "100644" }
  ],
  "limitations": [
    { "path": "src/big.txt", "reason": "file_too_large" },
    { "path": "src/link.ts", "reason": "symlink" },
    { "path": ".env.local", "reason": "excluded_path" }
  ]
}
```

- **Error/state semantics:** `limitations` is sorted by `path` and included in the canonical manifest hash, so a snapshot whose refused set changed is a different manifest. `changed_during_capture` means the capture is incomplete and the companion will reschedule; the server should be able to treat a snapshot carrying that reason as ineligible for candidate selection rather than as a complete overlay. If a `reason` enum value is preferred as an open string, say so and I will validate against a shared constant instead.
- **Affected producers/consumers/tests/docs:** producer `apps/companion` (mine); consumers `apps/server` snapshot ingest, `packages/analysis` coverage reporting, `apps/runner` candidate assembly; `specs/examples/snapshot.json`; `scripts/validate_schemas.py` negative controls; `docs/SNAPSHOTS.md` manifest paragraph.
- **Compatibility and migration:** no accepted implementation consumes `Snapshot` yet, so this can land as a required field in one FND-01 change rather than as an optional field that later has to be tightened. If you prefer it optional for W1, I will emit it unconditionally regardless.
- **Why an existing interface cannot express it:** `files[]` entries only carry `upsert`/`delete`. A refused path is neither. Encoding it as a `delete` would be actively wrong: it would tell the runner to remove a file that still exists in the participant's worktree.

## Request 2 — Clarify `mode` on a deletion entry

- **Problem:** `files[].mode` is required with enum `100644 | 100755` even when `operation` is `delete` and `sha256` is `null`. `docs/SNAPSHOTS.md` specifies `sha256=null` and `size=0` for deletions but says nothing about `mode`, so two implementations can disagree and produce different `manifestHash` values for the same saved state. That breaks idempotency by manifest hash.
- **Proposed resolution:** state in `docs/SNAPSHOTS.md` that a deletion carries **the mode the path had in baseline B**. That is what my capture emits today and it is the only value derivable without guessing. The alternative — allowing `null` — would need a schema change; I do not recommend it.
- **Affected:** `docs/SNAPSHOTS.md`, any future server-side manifest recomputation, my capture (already conformant).

## Independent work continuing while review is pending

Milestone 2 work — Chokidar event handling, atomic-save and dropped-event reconciliation, the 30-second reconcile loop and the per-worktree SQLite cursor — does not depend on either request and continues in `apps/companion/**` once dispatched. I will not edit `specs/**`.
