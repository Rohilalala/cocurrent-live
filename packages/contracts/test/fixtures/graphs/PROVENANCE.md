# Graph conformance inputs — provenance

These two JSON files are **copies**, not originals. They are conformance inputs for
`graphContentPreImage` / `graphContentHash` (`packages/contracts/src/graph.ts`).

## Source

- Repository: `https://github.com/Rohilalala/cocurrent-live`
- Commit: `87c0c0479987dce1ccbd2e67bd4a14ef005e478f` (Aayush, context package)
- Obtained by `git fetch` of that object plus `git show`; read-only, no branch merge.

| File | Source path at that commit | sha256 of the copied bytes |
| --- | --- | --- |
| `impact-base.json` | `fixtures/graphs/impact-base.json` | `4d5522e906728e3d2d9122e36dd22f93b5ba5fbe9405009fea285e382c7eca9d` |
| `hash-vector-populated.json` | `fixtures/graphs/hash-vector-populated.json` | `db359005e479e9b9fdcad2e336898747a2e4390845fe830bd2d4e98f2766193a` |

The copies are byte-identical to the source objects. Verify with:

```
git show 87c0c04:fixtures/graphs/impact-base.json | shasum -a 256
```

## What was deliberately NOT copied

`packages/context/test/graph-hash-reference.ts` at the same commit is Aayush's
**test-only** reference implementation. It stays where it is. Copying it into this
package would ship a second normalizer for consumption, which is precisely what the
graph-content-identity decision exists to prevent — and it would also destroy its value
as independent evidence, since a vector produced by the implementation under test only
proves that the implementation agrees with itself.

The expected byte counts and digests in `src/fixtures.ts` were instead reproduced by a
Python normalizer written from the decision text, before the TypeScript helper was called
once. `test/graph.test.ts` re-derives them by spawning `python3`.

## Scope

A matching digest establishes content identity only. It is not evidence of semantic
validity, provenance, human approval, proposal identity, or an approved revision number.

## Last updated

2026-09-06
