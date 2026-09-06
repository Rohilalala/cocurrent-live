# Shared contract change request (revision 3)

Supersedes revision 2 in `CMP-01-02-CONTRACT-REQUEST.md`, which is preserved unchanged. Request 2
(deletion `mode` from baseline B) is still unchanged and still pending.

- **Requesting agent / ticket / base:** aditya-jee / CMP-01 (milestone 1, correction FIX-02) / foundation `460da9252808ad564384b509b48eef2218b08c5c`, implementation `da290c04d538a6df3080a8b9925a9e903006fe82` on `agent/aditya-jee/w0`.
- **Owner requested:** Aditya (owns `specs/**` and generated shared types). Designated lead approves the revision.
- **Status:** proposal only, and this revision **withdraws a claim I made in revision 2**. Nothing in `specs/**` has been edited from this branch.

## What revision 2 got wrong

Revision 2 proposed a single `limitations` array whose members "leave a capture eligible", on the reasoning
that a deterministic refusal is a known quantity. The coordinator's eligibility diagnostic showed why that
is unsafe: a tracked `src/alpha.ts` replaced by binary bytes produced an eligible, schema-valid Snapshot
with **no entry for that path**, and — with identity and sequence held constant — the **same manifest hash**
as the unchanged capture. Changing the binary bytes again produced the same hash a third time. A downstream
assembler would have retained baseline text with no wire-level indication that the participant's source had
changed at all.

The error was conflating *why* a path was skipped with *whether its omission carries meaning*. Determinism
is a property of the refusal; relevance is a property of the path. `binary`, `file_too_large`, `symlink` and
`submodule` are deterministic **and** describe relevant source. `excluded_path` is deterministic and
describes something outside captured scope. Only the second is harmless.

## Corrected proposal: two arrays, split by scope rather than by determinism

```json
"excluded": {
  "type": "array", "uniqueItems": true,
  "items": {
    "type": "object", "additionalProperties": false,
    "required": ["path", "reason"],
    "properties": {
      "path":   { "type": "string", "minLength": 1 },
      "reason": { "type": "string", "enum": ["excluded_path"] }
    }
  }
},
"unsupported": {
  "type": "array", "uniqueItems": true,
  "items": {
    "type": "object", "additionalProperties": false,
    "required": ["path", "reason"],
    "properties": {
      "path":   { "type": "string", "minLength": 1 },
      "reason": { "type": "string", "enum": [
        "baseline_symlink", "binary", "file_too_large", "submodule", "symlink"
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
      "path":   { "type": "string", "minLength": 1 },
      "reason": { "type": "string", "enum": [
        "ancestor_not_directory", "ancestor_symlink", "changed_during_capture",
        "directory_replaces_file", "io_error", "not_a_regular_file",
        "permission_denied", "read_error", "unsafe_path"
      ]}
    }
  }
}
```

## Consumer policy, which is the part that actually matters

Membership of an array must not by itself grant candidate eligibility. Proposed rules:

- **`excluded` non-empty** — no effect on eligibility. These paths were never in scope, so their absence
  asserts nothing about source. This preserves the legitimate excluded-artifact distinction.
- **`unsupported` non-empty** — the snapshot describes source it could not represent. It must not be
  selected into a verification candidate **unless** the consumer's coverage model explicitly carries the
  omission, so that any pass is reported as covering strictly less than the participant's saved source. It
  is never an unqualified green result, and the omitted paths must be visible in coverage output, not
  merely in a log.
- **`refusals` non-empty** — the saved state is unknown. Never eligible; resynchronize and retry.

The distinction is between *scope* and *coverage*: an excluded artifact is outside scope by policy, while an
unsupported source file is inside scope and simply not covered. Only the second degrades the meaning of a
pass.

### Carried over from revision 2, still requested

Manifest identity includes all three arrays. Paths use the same validation as `files[].path`. Ordering is by
path then reason, using **Unicode code-point** order to match Python and the shared canonicalizer — my
implementation previously used JavaScript's default UTF-16 comparison, which reverses a non-BMP path against
U+E000..U+FFFF; that is fixed and covered by a BMP-versus-astral fixture, per
`snapshot-contract-clarification-01`. Duplicates are constrained per `(path, reason)`.

## Interim behaviour until a revision is approved

The proof emits **no** unapproved wire field. Instead it refuses conservatively: `buildSnapshot` throws
`overlay_ineligible` when `unsupported` or `refusals` is non-empty, naming the offending paths. The
diagnostic detail stays available locally on the overlay. That is deliberately stricter than the proposal —
once the schema can carry the omission, the `unsupported` case becomes emit-with-reduced-coverage rather
than refuse-to-emit. I am not asking to relax anything before then.

## Affected producers / consumers / tests / docs

Producer `apps/companion` (mine, implemented as the conservative refusal). Consumers: `apps/server`
snapshot ingest and candidate selection, `packages/analysis` coverage reporting (the omitted paths must
reach coverage output), `apps/runner` assembly. `specs/examples/snapshot.json`;
`scripts/validate_schemas.py` negative controls; `docs/SNAPSHOTS.md` manifest and capture sections;
`docs/CONTEXT-ENGINE.md` coverage wording. Wire schema, canonical hashing, examples, generated types,
producer, consumer handling and negative controls must change together.

## Independent work continuing while review is pending

None of the deferred watcher, reconciliation, cache or transport work depends on this. I will not edit
`specs/**`.
