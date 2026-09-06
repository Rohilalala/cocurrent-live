# FND-01-15 — approved context through the actual demo HTTP client

From: aditya · branch `agent/aditya/w0`
Status: **READY_FOR_REVIEW.**

**Tested implementation `2976770c9ae47cd35779420b89ccc60a34c4280e`** (final SHA in the JSON).
Scope: `apps/server/src/demo-runtime.ts` + `apps/server/test/demo-context.test.ts` + this report.
No peer edits, nothing written in your integration worktree, no reset/force/main push.

---

## The mismatch, reproduced first

Real HTTP server + real `resolveDemoContext` + real `createDemoClient`:

```
client.context() -> REFUSED
  context payload is missing: sessionId, taskId, renderedContext, revision,
  bundleHash, blocked, canStart, mandatoryIds, includedIds, deferredIds
```

The bundle held the text; the client could not see it.

## After

Peer modules executed **read-only** from your pinned checkout at `f60d88ea…`:
`packages/context/dist` (bridge `0154a1d6`, checkpoint `38188ec9`),
`packages/adapters/dist/demo-client.js` (integrated `2105572a`).
Approved reference is **explicitly synthetic** —
`approvedBy: "SYNTHETIC-CONNECTION-TEST-NOT-A-LEAD-APPROVAL"`. Lead approval is still pending; I
created no `approval.json` and claim no approval.

| | session.api / task.api | session.ui / task.ui |
|---|---|---|
| `decodeDemoContext(body.context)` | **`context_ready`** (accepted) | **`context_ready`** (accepted) |
| revision | 1 | 1 |
| bundleHash | `a562a5eb5294b172…` | `34f33198f095e586…` (distinct) |
| renderedContext | 2254 bytes | 2246 bytes |
| mandatory | ac.email, **ac.manual**, check.email, **cmp.api**, con.lead, **ctr.email**, **req.email**, **task.api** | ac.email, **ac.manual**, check.email, **cmp.ui**, con.lead, **ctr.email**, **req.email**, **task.ui** |
| counterpart records | **none** | **none** |

Shared `ctr.email` + `req.email`; each side gets only its own task and component; `ac.email` and
`ac.manual` both stay visible. Context delivery asserts nothing about manual/browser acceptance or
executed verification — `verificationState` is a decision field, not an execution claim.

### Negative controls, all through the real bridge over real HTTP

```
absent eligibility        -> 409 ELIGIBILITY_UNAVAILABLE
wrong session/task        -> TASK_NOT_BOUND
Aayush refusal            -> 409 GRAPH_HASH_MISMATCH   | context released: false
activation throws         -> 409 CAPTURE_ACTIVATION_FAILED | context released: false
stale revision            -> canStart:false  STALE_CONTEXT
denied scope              -> canStart:false  SCOPE_NOT_LEASED
ambiguous intent          -> canStart:false  AMBIGUOUS_INTENT
spoofed canStart:true + denied scope -> canStart:false
onContextReady on refusal -> 0 calls
```

## Callback types

```ts
export type ContextEligibilityFacts = Omit<CanStartInputs, "bundle" | "approved">;

export type GetContextEligibility = (input: { sessionId: string; taskId: string })
  => Promise<ContextEligibilityFacts | null> | ContextEligibilityFacts | null;

export type OnContextReady = (input: { sessionId: string; taskId: string })
  => Promise<void> | void;
```

Both are optional `DemoRuntimeOptions` fields. `DemoApproved` also gained optional `graphHash`.
`resolveDemoContext` is unchanged.

**Success payload**, flat:

```
{ ok: true, context: { ...domainBundle, projectId, sessionId, taskId,
                       canStart, reasons, verificationState } }
```

The bundle is spread **first**, so a spoofed `canStart` cannot overwrite the decision. `revision`
and `bundleHash` come from the actual approved bundle.

Before any graph text is released: project must match the approved reference, `specRevision` must
be resolvable (`APPROVED_REVISION_UNRESOLVED` otherwise — never invented), and a declared
`graphHash` must match. Then the shared `decideCanStart` runs over the real bundle, the runtime
approved reference and the server-resolved facts.

`onContextReady` is awaited only after `canStart === true` and before the authorized response.
Eligibility is re-evaluated every request — nothing cached, no watcher built here.

## Commands and exits

| Command | Exit | Notes |
|---|---|---|
| `pnpm build` / `typecheck` / `lint` / `format:check` | 0 | |
| `pnpm test` | 0 | **470 offline** — 364 contracts unchanged + **106 server** (was 81) |
| `node <peer connection check>` | 0 | Real HTTP + real bridge + real client, tables above |
| `git diff --check` | 0 | |

**Database suites were NOT rerun, disclosed deliberately:** the context path performs no database
operation, and the committed test proves it by passing a pool whose `query` throws. The 127
integration assertions from the previous round cover unchanged code paths and are untouched.

The 25 new tests are offline and import **no** peer module — coupling my committed suite to your
checkout would make it depend on a directory I do not own. The peer run is a separate labelled
connection check. The activation-ordering test uses a **labelled spy**; it proves callback ordering
only and is not evidence of Chokidar, native integration or live capture.

## Concrete remaining blocker

**One, and it is not in my payload.** The built
`packages/adapters/dist/demo-client.js` at integrated `2105572a` calls
`decodeDemoContext(result.json, …)` — the whole HTTP body — while `decodeDemoContext` requires the
fields on the **context object**. So `client.context()` still refuses while
`decodeDemoContext(body.context, binding)` returns `context_ready` for both bindings.

Either the client unwraps `.context` before decoding, or the body is the flat payload. I
implemented the envelope this dispatch specified and did **not** silently adopt C2's newer tip
`527c8557`, which may already be this fix. If instead you want the flat payload at the body root,
that is a one-line change on my side — say which and I will push it.

Also still open, unchanged: no runner capability (`SETUP_REQUIRED`), lead approval pending, and no
general auth or session model.
