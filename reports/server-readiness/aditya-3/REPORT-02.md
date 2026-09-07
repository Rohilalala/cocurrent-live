# Verification visibility and practical preflight — follow-up

**aditya-3**, branch `codex/aditya-3-server-check-20260907`. Started from `8499cdc`.
REPORT-01 and its commits are **preserved unchanged**; this corrects F1's diagnosis additively.

| | |
|---|---|
| Tested — adapters | `46c5134ee3bf0d81a1165f2e726b6984ee25aaaa` |
| Tested — demo tooling | `2ac2eb5258cf8686b9753d3fe3084be982074b1d` |
| Final (with reports) | see §8 |
| Environment | Node 24.20.0 · pnpm 10.11.0 · Docker 29.5.2 · macOS arm64 · Claude Code 2.1.263 |
| Resources | `cc-sr-a3-pg` (127.0.0.1:15443, 512 MiB); databases `cc_sr_a3`, `cc_sr_a3_b`, `cc_sr_a3_c` all created new; ports 4413–4415 |

**36 cases: 32 passed · 0 failed · 4 not_run.**

---

## 1. F1 corrected — I was wrong about the server

I reproduced all three layers **before changing anything**, and the correction holds:

| Layer | `ready` | `setup_required` |
|---|---|---|
| Raw HTTP | `canStart: true, blocked: false, verificationState: "ready"` | `canStart: true, blocked: false, verificationState: "setup_required"` |
| Decoded client | `extra.verificationState = ready` | `extra.verificationState = setup_required` |
| Identity | `renderedContext` and `bundleHash` **equal** in both states — and that is correct ||

The server is right. Readiness is **runtime state, not approved context content**, and R13/`CanStartInputs`
deliberately allow context before a check profile exists — so `canStart` staying true and the hashes staying
equal is the designed behaviour, not a leak.

**The real defect was in my own package.** `renderContext` listed `extra`'s field *names* and never printed
`verificationState`'s value, so the text a native session actually reads was byte-identical in both states.

My REPORT-01 probe compounded it: **C10 inspected a decoded `blocked` property that is not part of the
public result**, and demanded a refusal the contract permits. C10 now tests the raw, client and native
layers instead. **I did not force `canStart` false and did not change any context hash.**

## 2. What I implemented

**1 — Native visibility.** `setup_required` renders a warning that context is available but live
verification is **NOT configured** and that nothing present is a current pass. `ready` states the capability
is configured and **explicitly denies that any check has passed**. Missing, `null`, a non-string, an object
and an unrecognised string all render **UNKNOWN** — there is no default-ready path — and an unrecognised
value is never echoed, so an unexpected server field cannot inject text into the model's view. Every other
`extra` field stays **names-only**, because `extra` is by definition fields this client does not understand
and may carry private data. Authorization, context identity, bounded output and sanitization are untouched.

**2 — Lint.** The three `no-array-sort` findings in the CAP-01 proof fixture use `toSorted`, assertions and
ordering preserved. Proof was **not** excluded from lint.

**3 — Re-runnable connected test.** The project name is derived from the already-random `projectId`. Unique
indexes, earlier evidence and the source-preservation checks are all intact; no truncate, drop or reset.

**4 — `--port`.** `--root` and the 4317 default are retained. Integer 1024–65535 validated, literal loopback
kept, occupancy probed **before any artifact is written**. Documented in code as a probe, **not a
reservation** — the launcher must still handle `EADDRINUSE` and must never terminate the owner.

**5 — `demo/doctor.mjs`.** Strictly read-only preflight, human-readable and `--json`, truthful exit status
(0 ready / 1 not ready / 3 ready-with-unknowns).

**6 — Token rotation.** A 401/403 now explains the credential is issued **once at startup**, that rewriting
the token file does **not** rotate it, and names restart-then-retry. No hot re-read, no rotation claim, and
the token value never reaches the message.

**7 — F5.** Documentation only; see §6.

## 3. Evidence — actual versus seam

**Actual:** loopback HTTP (raw and via client), PostgreSQL against my own databases, **real stdio MCP
subprocesses** for every render assertion, real Docker (`docker image inspect`, no pull; platform resolved
`linux/arm64` matching host), a real listener for the busy-port case, a real live server for `--running`.

**Seams, named:** the runner in `runtime-regressions` is injected · the activation hook is a labelled spy ·
the `verification-state-render` suite uses a labelled **fake loopback** `node:http` listener so it can
inject unrecognised state values a real server never emits · **every automated approval is a SYNTHETIC test
fixture, never a human project approval**.

## 4. Selected results

| Area | Result |
|---|---|
| Native render, both states | same `bundleHash`, **different text** — the F1 regression |
| Unrecognised state (5 shapes) | UNKNOWN every time, never READY |
| Injection-shaped value | not echoed |
| Other `extra` values | name listed, value absent |
| Connected test ×3, one database | exit 0 ×3; **3 projects, 3 distinct names** |
| Preparation ports | default 4317 kept; 4413/4414/4415 honoured; 80/0/99999 range error; `abc` integer error; **no directory created on any rejection**; busy port refused, owner untouched; existing dir `EEXIST` |
| `prepare` digest self-check after edits | `fixtureDigest` unchanged |
| doctor negative | 14 pass / 2 fail, exit 1 — names missing approval and missing database-url |
| doctor positive | 17 pass / 1 fail, exit 1 — migrations **complete and consistent, 4 applied**; the sole failure is the human approval, which it must never create |
| doctor `--running` | port-in-use PASS; unauthenticated request refused **401** PASS; **`/readyz` absent → UNKNOWN limit, not a pass** |
| doctor startup, port held | refuses with a remedy; **owner left running** |
| adapters | build 0, typecheck 0, **107 tests** (96 → 107) |
| readiness probe | **24 / 24** |
| root lint | **0 findings, exit 0** — repaired baseline |

## 5. Lint baseline

`oxlint --deny-warnings apps packages` → **exit 0, 0 findings**.

Touched-path (`packages/adapters demo`) → 8 remain, **all pre-existing**, in `demo/runtime-regressions.mjs`
(6) and `demo/launch.mjs` (2). Neither is an owned path and `launch.mjs` is explicitly excluded. Owned paths
are clean: CAP-01 proof 3→0, `prepare.mjs` 3→0, `connected-mac-test.mjs` 2→0, my probe 2→0, doctor 0.

## 6. F5 corrected

Plugin **skills support namespaced slash commands**, so shipping `skills/` is **not** evidence that
`/co-current:define` is broken (reference: `https://code.claude.com/docs/en/skills`). I did **not** migrate
to `commands/` to close a finding. Narrowed to what is genuinely unproven: invocation on **Claude Code
2.1.263 specifically**; earlier working versions do not prove this one.

### Human smoke prompt (for the operator, not for a model)

> In the prepared `api` worktree, launch Claude with the argv from `native-invocations.json`.
> **You type** `/co-current:define` and press enter. Then report: (a) whether it executed or errored,
> verbatim; (b) whether the output includes a `verification:` line and which state it names; (c) whether it
> names `task.api` and a revision. Do not edit any file. Do not print the token file.

No nested agents, no model asked to imitate typing or inspect its own completion UI.

## 7. Limits and residuals

A preflight is point-in-time and **not a reservation** · token rotation still needs a restart, now
documented and diagnosed · doctor covers a *prepared root*, not a machine before preparation, and cannot
test the integrated service until it exists here · macOS arm64 only · **whole-server readiness and
multi-machine access remain unaccepted**.

## 8. Operator flow

```sh
pnpm install --frozen-lockfile && pnpm build
node demo/prepare.mjs --root <fresh-dir> --port 4413      # refuses a busy port before writing
node demo/verify-preparation.mjs <fresh-dir>
node demo/prepare-native.mjs <fresh-dir>/config.json
cp <private-database-url> <fresh-dir>/database-url && chmod 600 <fresh-dir>/database-url
node demo/doctor.mjs --config <fresh-dir>/config.json     # expect NOT_READY: approval missing
#   ... the designated human lead writes approval.json ...
node demo/doctor.mjs --config <fresh-dir>/config.json     # expect READY
node demo/launch.mjs <fresh-dir>/config.json
node demo/doctor.mjs --config <fresh-dir>/config.json --running
```

**Next integration action:** hand `demo/doctor.mjs` to Aditya 1 and run `--running` against the integrated
service once it exists here, so `/readyz` stops being an UNKNOWN limit — a 501 stub must keep failing. Then
schedule the human native smoke run for F5 on Claude Code 2.1.263.
