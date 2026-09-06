# Shared contract change request (revision 2)

Supersedes request 1 in `CMP-01-01-CONTRACT-REQUEST.md`, which is preserved unchanged. Request 2 there
(deletion `mode` from baseline B) is unchanged and still pending; the coordinator has already recorded
it as the recommended direction.

- **Requesting agent / ticket / current base:** aditya-jee / CMP-01 (milestone 1, correction FIX-01) / foundation `460da9252808ad564384b509b48eef2218b08c5c`, implementation commit `611a850efbf759292bd2ca63ec61ab674d2bf001` on `agent/aditya-jee/w0`.
- **Owner requested:** Aditya (owns `specs/**` and generated shared types). Designated lead approves the revision.
- **Status:** proposal only. Nothing in `specs/**` has been edited from this branch, and the proof emits no unapproved wire field.

## Why revision 2

The coordinator review accepted the underlying gap but required five things reconciled before the shape
can be adopted: the `baseline_symlink` reason my proof emitted but my enum omitted; path
validation/normalization; deterministic ordering; duplicate policy; and whether a refused path blocks
candidate eligibility. Implementing R1 and R2 also produced five genuinely new reasons. Most importantly,
the correction showed that a single flat list is **wrong**: "we skipped this on purpose" and "we could not
tell what is here" have opposite consequences and must not share a field.

## Two classes, not one

| Class | Meaning | Effect on the capture |
|---|---|---|
| `limitations` | Deterministic policy refusal. We know exactly what was skipped and why. | Capture stays **complete and eligible**. |
| `refusals` | The saved state could not be determined. | Capture is **incomplete and ineligible**. |

This is the direct answer to the review's constraint that excluded dependencies and build artefacts must
not imply an unusable project, while refused required source must not become an unqualified green
result. A repository with a committed binary asset is normal and must stay verifiable; a repository whose
`src/` resolved through a symlink is not, and must not produce a candidate at all.

## Proposed exact schema addition to `#/$defs/Snapshot`

```json
"limitations": {
  "type": "array", "uniqueItems": true,
  "items": {
    "type": "object", "additionalProperties": false,
    "required": ["path", "reason"],
    "properties": {
      "path": { "type": "string", "minLength": 1 },
      "reason": { "type": "string", "enum": [
        "baseline_symlink", "binary", "excluded_path", "file_too_large", "submodule", "symlink"
      ]}
    }
  }
},
"refusals": {
  "type": "array", "uniqueItems": true,
  "items": {
    "type": "object", "additionalProperties": false,
    "required": ["path", "reason"],
    "properties": {
      "path": { "type": "string", "minLength": 1 },
      "reason": { "type": "string", "enum": [
        "ancestor_not_directory", "ancestor_symlink", "changed_during_capture",
        "directory_replaces_file", "io_error", "not_a_regular_file",
        "permission_denied", "read_error", "unsafe_path"
      ]}
    }
  }
}
```

`baseline_symlink` is now present, in `limitations`: a `120000` entry in B is a known, deterministic
pilot exclusion, not an unknown. The five reasons added by the R1/R2 corrections — `ancestor_symlink`,
`ancestor_not_directory`, `io_error`, `permission_denied`, `read_error` — are all in `refusals`, because
in every one of those cases the companion genuinely cannot say what the participant saved.

### The five points the review asked me to reconcile

1. **`baseline_symlink`:** included, classified as a limitation. Reconciled.
2. **Path validation/normalization:** both arrays use the same rules as `files[].path` — repository-relative
   normalized POSIX, no absolute, `.`, `..`, NUL or backslash segments. A path that fails validation cannot
   be represented, so it is reported as `unsafe_path` under its own raw form only in local logs, never on
   the wire; the wire entry is omitted and the capture is ineligible. I would rather the server reject such
   a snapshot than accept an unrepresentable path.
3. **Ordering:** both arrays sorted by `path`, then by `reason` for the same path. Deterministic and stable,
   so two captures of identical state hash identically.
4. **Duplicates:** one entry per `(path, reason)` pair; `uniqueItems` enforces it. A path may legitimately
   carry at most one reason from a single capture pass in the current implementation, but the pair-level
   rule avoids baking that in.
5. **Eligibility:** a non-empty `refusals` array means the snapshot must not be selected into a verification
   candidate. My implementation already enforces the producer half: `buildSnapshot` throws
   `overlay_ineligible` rather than emitting a snapshot from an ineligible overlay. I am asking for the
   consumer half to be explicit in the server contract too, so eligibility is not left to producer goodwill.
   `changed_during_capture` behaves the same way and stays ineligible until a retry succeeds.

### Manifest identity

Both arrays are included in the canonical manifest hash, alongside `files`. A capture that refused a path
is materially different from one that did not, and must not collide with it.

## Example (abbreviated, from `apps/companion/proof` fixtures)

```json
{
  "files": [
    { "path": "src/alpha.ts", "operation": "upsert", "sha256": "…", "size": 44, "mode": "100644" },
    { "path": "docs/note.md", "operation": "delete", "sha256": null, "size": 0, "mode": "100644" }
  ],
  "limitations": [
    { "path": ".env.local", "reason": "excluded_path" },
    { "path": "src/big.txt", "reason": "file_too_large" },
    { "path": "src/link.ts", "reason": "symlink" }
  ],
  "refusals": []
}
```

An ineligible capture is the R1 case: `files` empty of every `src/` descendant, and
`refusals` listing all six baseline children of `src/` with reason `ancestor_symlink`.

## Affected producers / consumers / tests / docs

Producer `apps/companion` (mine, implemented). Consumers: `apps/server` snapshot ingest and candidate
selection (eligibility rule), `packages/analysis` coverage reporting, `apps/runner` assembly.
`specs/examples/snapshot.json`; `scripts/validate_schemas.py` negative controls (an ineligible snapshot
carrying refusals must be rejected for candidate use); `docs/SNAPSHOTS.md` manifest and capture sections.

## Compatibility and migration

No accepted implementation consumes `Snapshot` yet, so both fields can land as required in one FND-01
change rather than as optional fields that later need tightening. Wire schema, examples, canonical hashing,
producer, consumer handling and negative controls must change together, as the review requires.

## Why an existing interface cannot express this

`files[]` carries only `upsert` and `delete`. A skipped or unknown path is neither, and encoding it as a
`delete` is exactly the R2 defect the review found: it would tell the runner to remove a file the
participant never deleted. There is also no existing field that can make a snapshot ineligible.

## Independent work continuing while review is pending

None of this blocks the deferred watcher, reconciliation, cache or transport work. Until a revision is
approved, the proof keeps both arrays local to `captureOverlay`'s return value and emits **no** unapproved
field on the wire; `buildSnapshot` refuses ineligible overlays instead. I will not edit `specs/**`.
