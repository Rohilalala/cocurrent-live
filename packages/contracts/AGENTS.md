# Purpose
Shared wire contracts for every Cocurrent package: runtime validators compiled from
specs/*.json, TypeScript types generated from the same files, and the canonical JSON
hashing used for manifest, bundle, proposal and idempotency digests.

# Ownership
Aditya. Read the root AGENTS.md and docs/REPOSITORY-MAP.md before editing.
Other owners consume this package and send changes through skills/contract-change/SKILL.md.
specs/*.json is the source of truth; this package never defines a competing payload shape.

# Run / test
From the repository root:
- `pnpm --filter @cocurrent/contracts build`
- `pnpm test:contracts`
- `pnpm --filter @cocurrent/contracts generate` after any specs/ change, then commit
  src/generated/protocol.ts. test/generated-types.test.ts fails when it drifts.

# Debug
Ajv runs in strict mode, so a schema that omits a type next to a type-specific keyword
fails at compile time with the offending JSON pointer rather than at request time.
Validation failures carry a JSON Pointer path; `describeIssues` renders them for an
error envelope's `details` array.

# Landmines
- Schemas are read from ../../specs at runtime by relative URL. src/ and dist/ sit at the
  same depth, so the path works from both; a change to the package layout breaks it.
- canonicalJson must stay byte-identical to Python's json.dumps(sort_keys=True,
  separators=(",",":"), ensure_ascii=False). test/parity.test.ts spawns python3 to prove it.
  Keys sort by code point, not UTF-16 code unit; non-integer numbers and unpaired
  surrogates are rejected rather than silently encoded.
- ajv and ajv-formats are CommonJS. Import the module and read `.default`; that spelling is
  correct both at runtime and under moduleResolution nodenext.
- `Error` is a generated wire type and shadows the global if imported by name.
- test/fixtures/graphs/*.json are byte-identical copies of a peer commit, with their sha256
  recorded in PROVENANCE.md. They are listed in the root .prettierignore: reformatting them
  changes the file bytes the provenance table pins, though not the graph content digest.
  test/graph_hash.py is an independent Python expression of the same normalization rules and
  must not be "simplified" to call the TypeScript helper.
- Array.prototype.forEach, map, every and filter all SKIP holes. Validating a caller-supplied
  array with any of them lets a sparse array validate clean and then produce a result array
  with a hole in it. Walk by index with Object.hasOwn, as canonicalJson and
  matchFailureClearances both do.
- Optional chaining guards the property it is written on, not the ones before it:
  `c.identity?.findingId` still throws when `c` is null. Validate, RETURN, then dereference.
- graphContentPreImage refuses malformed strings BEFORE sorting. Ajv sees minLength and
  pattern but not well-formedness, and a lone surrogate has no place in a code-point ordering.

# Last updated
2026-09-06
