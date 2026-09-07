# Aditya 3 — closing the independently reproduced preflight gaps

Continues `a839570939aef10fd7230befb260f741ccabe81f`, which the coordinator reviewed and held.
`REPORT.md`, `REPORT-02.md`, `REPORT-03.md`, `OPERATOR-RUNBOOK.md` and every prior commit are
preserved unchanged.

| | |
|---|---|
| Branch | `codex/aditya-3-server-check-20260907` |
| Integrated baseline | `0bf930eff28dd359f29746a47ee58bf609664265` |
| Continued from | `a839570939aef10fd7230befb260f741ccabe81f` |
| **Tested implementation** | `06a8115f091eaafff85565dd96681cff63da7cf7` |
| Final (this report) | recorded in `REPORT-04.json` after commit |
| Runtime | Node **24.20.0**, pnpm 10.11.0, Docker 29.5.2, macOS ARM64 |

Owned and changed: `demo/doctor.mjs`, the four probes under `demo/server-readiness-aditya-3/`, this
report and `RUNBOOK.md`. No runner or service behaviour, shared contract, approved fixture, fixture
hash or root manifest was touched. No push, no merge, no main write.

---

## 0. A runtime correction, made before any evidence was recorded

The first pass of these suites ran on **Node v26.3.0** — this machine's default `node` had moved,
and `pnpm` refused the workspace with `ERR_PNPM_UNSUPPORTED_ENGINE` for exactly that reason. Those
runs were discarded, not reported. **Every number below was produced on Node 24.20.0**, the version
the workspace pins and `doctor` checks. The hazard is real for an operator and is now recorded in
`RUNBOOK.md` §0.

---

## 1. Exact image reference

**Finding.** `imageRef.includes(pinnedDigest)` is strictly weaker than the runner's rule. Both of
these passed `docker.imageRefMatchesProfile` while the runner would refuse to execute them:

```
example/sha256:<approved digest hex>   a mutable TAG that merely contains the digest text
node@<approved digest>-suffix          a different, longer digest with the approved one as a prefix
```

**Fix.** Doctor now applies the runner's own semantics from `apps/runner/src/demo-runner.ts`
(`imageRef.split('@').length !== 2 || imageRef.split('@')[1] !== runnerImageDigest`): exactly one
`@`, and everything after it identical to the pinned digest. A profile that pins something other
than `sha256:<64 hex>` is reported as unmatchable rather than being matched against. **The runner
was not relaxed.**

**Covered.** Exact-reference positive control; mutable tag; digest-plus-suffix; no `@` at all; two
`@` separators; a well-formed reference to a *different* digest; a profile pinning a malformed
digest. 7 cases.

## 2. Approved platform agreement

**Finding.** Only the daemon and the image were compared, so a matched pair of the **wrong**
platform passed against the unchanged `linux/arm64` approved profile — an AMD64 daemon with an
AMD64 image, and a `windows/arm64` pair against a Linux profile.

**Fix.** Agreement is now three-way, and the deciding policy is the runner's own exported
`demoRuntimeViolation`, imported rather than restated, so doctor cannot drift into passing what the
runner refuses. Alias normalization is kept and runs **first**, so `x64` / `x86_64` / `amd64` and
`aarch64` / `arm64` are recognised as one architecture before the policy sees them; unrecognised
metadata stays `UNKNOWN`, never a pass. The earlier `String.endsWith` defect stays closed and is
still asserted.

**No approved profile's platform was changed.** Two cases use a *separate synthetic* profile file
pinning `linux/amd64` — a platform the runner's own table supports — solely to prove doctor follows
the declared platform instead of hardcoding this host's. Without them a doctor that simply
hardcoded `linux/arm64` would satisfy every other case.

**Covered.** Approved-pair positive control; `aarch64`/`arm64` alias pair; AMD64 pair vs ARM64
profile (**fail**); Windows pair vs Linux profile (**fail**); `x86_64` normalized, not
suffix-matched; image-only disagreement; daemon-only disagreement; unrecognised daemon arch
(unknown); unrecognised image arch (unknown); synthetic AMD64 profile accepts an AMD64 pair;
synthetic AMD64 profile rejects this host's ARM64 pair; unsupported approved platform; profile
declaring no platform (unknown); absent image. 14 cases.

## 3. Complete readiness contract

**Finding.** `checks: []` and a single unrelated `{name:"db",ok:true}` both satisfied
*"ready with N consistent check(s)"*. Counting entries was never a contract check. Separately, an
unrecognised `status` was echoed into the report: `REVIEW_MARKER_UNTRUSTED_STATE` is printable
ASCII and passed through `sanitize` unchanged, so the "no untrusted echo" claim did not hold.

**Fix.** The inventory `serviceReadiness` actually publishes is now required — `database`,
`migrations`, `bootstrap`, `worker_ownership`, `capabilities`, `source_blob_storage`,
`bound_sessions`, `scheduler` — each present exactly once, with nothing outside it, every entry
well formed and every entry ok. Diagnostics for unrecognised values are **fixed text**: no
service-supplied string is quoted back, sanitized or otherwise. Only names drawn from the fixed
inventory and the three literal state words are ever printed. The distinction between configured
capability and a passing application check is preserved verbatim in the pass note.

**Positive fixtures were replaced, not assertions weakened.** Every negative now varies one thing
away from a complete response, so a negative fails for the reason its name gives.

**Covered.** Complete-inventory positive control; empty `checks`; a lone unrelated check; one
required check absent (named); several absent; a required check duplicated; an extra entry outside
the contract; a malformed entry alongside a complete inventory; a required check not ok (named);
`ready:false`; `setup_required` with `ready:true`; missing `checks`; `ready` as a string; invalid
JSON; arbitrary text; 501 stub; 404 (unknown); JSON array; unrecognised state never echoed;
hostile body never echoed.

## 4. Actual bounded response reading

**Finding.** `await res.text()` buffered the **entire** body before testing `raw.length`, which
counts UTF-16 code units. The coordinator's payload — a complete ready response padded with 30,000
CJK characters — is **90,556 bytes** but only **30,556 code units**, so it was read in full and
passed.

**Fix.** Bytes are counted **while the stream is consumed**; the read is cancelled the instant the
bound is crossed, and nothing over the bound is decoded or parsed. `Content-Length` is never
consulted — it comes from the same service whose body is in question and is absent under chunked
encoding. The caller's `AbortSignal` still governs the whole read, so timeout behaviour is
unchanged, and every test-owned listener is closed in a `finally`.

**Covered.** Multibyte UTF-8 over the bound; an oversized **chunked** body with no `Content-Length`;
a complete chunked body **within** the bound (16-byte chunks) still passes; a complete body at ~60
KiB still passes, so the bound does not reject legitimate size; a `Content-Length` far smaller than
the bytes actually sent never yields a pass; an oversized ASCII body.

## 5. Root configuration validation

**Finding.** A config whose JSON root is `null` threw at `config[field]`. The CLI printed a
TypeError stack and produced **no JSON report at all**.

**Fix.** The root type is validated before any property access. Only the **type** is named — never
the document's content.

**Covered.** `null`, an array, a string, a number, a boolean. Each asserts: `config.readable` fails
naming the root type, a JSON report is on stdout, exit is 1, and stderr carries no stack frame.
Combined with the existing mutation snapshot, no file, mode, database or listener is touched.

---

## 6. Commands and exits

All on Node 24.20.0, from the worktree root.

| Command | Exit | Result |
|---|---|---|
| `node demo/server-readiness-aditya-3/doctor-platform.mjs <cfg>` | 0 | **21 / 21** |
| `node demo/server-readiness-aditya-3/doctor-readiness.mjs <cfg>` | 0 | **41 / 41** |
| `node demo/server-readiness-aditya-3/server-readiness.mjs <root>` | 0 | **24 / 24** |
| `node demo/server-readiness-aditya-3/doctor-service.mjs <db-url-file> <work>` | 0 | **14 / 14** |
| `pnpm --filter @cocurrent/adapters test` | 0 | **107 / 107** |
| `oxlint --deny-warnings demo/doctor.mjs demo/server-readiness-aditya-3` | 0 | 0 findings |
| `oxlint --deny-warnings apps packages` | 0 | 0 findings |

**100 preflight cases, 100 passed, 0 failed**, plus 107 adapter tests.

Two lint findings introduced by this change were fixed before commit: an unused `chmodSync` import
and a useless `?? {}` fallback in a spread.

## 7. Regression proof

The added cases were replayed against `demo/doctor.mjs` **as it stands at `a839570`**, restored
byte-identically afterwards (SHA-256 compared).

| Suite | on `a839570` | on `06a8115` |
|---|---|---|
| `doctor-platform.mjs` | 8 / 21 — **13 fail** | 21 / 21 |
| `doctor-readiness.mjs` | 26 / 41 — **15 fail** | 41 / 41 |

**28 cases fail on `a839570` and pass after the correction.** Per-case lists are in
`evidence-04/doctor-platform-ON-a839570.json` and `evidence-04/doctor-readiness-ON-a839570.json`.

One of those 13 is the exact-reference **positive control**, which fails pre-fix only on its wording
assertion; it is a control, not a claimed regression. The other 27 are behavioural.

The coordinator's own `reproduce.mjs` was copied out unmodified and run against `06a8115`:
**11 cases, 0 unexpected** — both positive controls still pass, all eight false passes now refuse,
and `markerReflected` is false throughout. The coordinator's directory was not written to; its
recorded evidence is untouched.

## 8. Real service, on a fresh identified database

`doctor-service.mjs` ran against the real `demo/service/start.mjs` on **`cc_sr_a3_svc06`**, created
for this run and verified with `current_database()` and a zero public-table count **before** use. No
preserved runtime or demo database was opened. 14 / 14.

Two cases are new:

- **The enforced inventory equals what the live service publishes.** The real `/readyz` body's
  check names were read and compared to doctor's constant: `missingFromLive: []`, `extraInLive: []`,
  eight names, state `ready`. A doctor demanding names the service never emits would refuse every
  healthy server; this pins the constant to the service rather than to my fixture.
- **Read-only preservation, measured.** The prepared root (77 files, mode + SHA-256) and every
  public table's row count (8 tables) were snapshotted around both doctor modes: **0 changed files,
  identical counts, same database**.

Readiness remains recorded as **configured capability, not a passing application check**.

## 9. Evidence classification

**Actual.** A real service process, real loopback HTTP and TCP, real PostgreSQL 17.6, a real Docker
daemon and pinned image, real listeners, a real symlink, the real runner policy module.

**Seams, labelled in the code and in the JSON.** A stub `docker` executable supplying daemon and
image identities; crafted `/readyz` responses, including hand-written HTTP with a lying
`Content-Length`; two synthetic profile copies (AMD64 and unsupported-platform); a synthetic
approval fixture marked `testFixtureOnly`.

**Not claimed, and marked UNEXECUTED.** Linux AMD64 execution · live native `/co-current:define`
invocation · human lead approval · Windows / WSL2 · multi-machine access.

## 10. Remaining blockers

1. **macOS ARM64 only.** AMD64 handling is correct by construction, by the runner's own policy and
   by seam, but no AMD64 host has run a container. The synthetic AMD64 profile proves doctor reads
   the declared platform; it proves nothing about execution.
2. **Native invocation unproven.** `/co-current:define` on the installed client is human-executed.
3. **Repo-wide `format:check` still fails on 107 files**, deliberately untouched. All five files I
   own were already failing at `a839570` — verified by running Prettier against the `a839570`
   copies — so this change neither adds nor removes a formatting failure. No fixture was rewritten
   and no hash changed.
4. **`doctor` is point-in-time.** Its port probe is a probe, not a reservation, and its Docker
   inspection is metadata: a matching platform pair is not proof that a check will run.
5. **The pinned-digest check trusts the local daemon's answer.** Doctor does not verify a registry
   signature, and it will not pull.

## 11. Cleanup ownership

| Resource | State | Owner |
|---|---|---|
| `cc-sr-a3-pg` container (postgres 17.6-alpine, `127.0.0.1:15443`, 512 MiB) | **left running** | mine, from an earlier session |
| `cc_sr_a3`, `cc_sr_a3_b`, `cc_sr_a3_c`, `cc_sr_a3_svc03` | preserved, untouched this run | mine |
| `cc_sr_a3_svc04`, `cc_sr_a3_svc05`, `cc_sr_a3_svc06` | created this run, **left in place** as evidence | mine |
| Prepared roots and private `database-url` files (mode 0600) | in the session scratch directory, outside the repo | mine |
| Service processes and test listeners | all stopped/closed by their suites | mine |
| `.pnpm-store-a3/` | untracked, ignored, left in place | mine |

Nothing belonging to another agent or run was stopped, pruned or deleted. No Docker setting was
changed, no listener bound beyond `127.0.0.1`, and no credential appears in any file, argument or
report.

## 12. Next action

Stop for coordinator review. `06a8115` is the tested implementation; this report is a separate
commit. No push, no merge.
