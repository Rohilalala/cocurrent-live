# Trustworthy preflight — platform, readiness content, config hardening

**aditya-3**, branch `codex/aditya-3-server-check-20260907`.
Reports 01 and 02 and the earlier runbook are **preserved unchanged**.

| | |
|---|---|
| Integrated baseline | `0bf930eff28dd359f29746a47ee58bf609664265` |
| **Tested implementation** | `95e59755355ca6706dc5de059ddc9cbc8719d01c` |
| Final (with reports) | §9 |
| Environment | Node 24.20.0 · pnpm 10.11.0 · Docker 29.5.2 · macOS ARM64 |

**Baseline handling.** The worktree was clean at `bf556b6`, which is an **ancestor** of the baseline,
so `git -C <worktree> merge --ff-only` was a true fast-forward. All five prior commits verified still
reachable. No reset, no peer worktree touched, no peer tip merged.

**71 cases across four suites: 71 passed, 0 failed.** Plus 107 adapter tests. Five items `not_run`.

---

## 1. Architecture normalization

**The defect, exactly.** `process.arch` is `x64` on an AMD64 host; Docker says `amd64`. The old check
was `platform.endsWith(hostArch)`:

```
"linux/amd64".endsWith("x64")  -> false   <- intended AMD64 host wrongly REJECTED
"linux/arm64".endsWith("64")   -> true    <- and loose in the other direction
```

**The fix.** Explicit pairs, normalized through a table (`x64`/`x86_64`/`amd64` together;
`aarch64`/`arm64` together). **`process.arch` is no longer consulted at all** — the comparison is
between the actual **daemon** and the actual **pinned image**, both reported by Docker. The image
inspected is **`config.imageRef`**, not a reference rebuilt from the profile digest, and a separate
check asserts that `imageRef` carries the digest the approved profile pins.

Unrecognised identities are **UNKNOWN**; an absent image **fails**. Neither is a pass.

> On this Mac the real daemon and image are both `linux/arm64`. That is recorded as **metadata
> agreement** and is explicitly **not** evidence that Linux AMD64 execution works here.

## 2. Readiness content, not HTTP 200

Previously any 200 passed and the body was copied into the report wholesale. Now the body is bounded
at 64 KiB, parsed, and validated against the service's **actual** contract — `ready` strictly `true`,
a recognised state that is exactly `ready`, a well-formed `checks` array, and no check reporting
`ok: false`.

| Response | Verdict |
|---|---|
| correct ready body | **pass** |
| 200 with `ready:false` | fail |
| 200 `ready:true` contradicted by a not-ok check | fail |
| unrecognised state / `setup_required` with `ready:true` | fail |
| missing `checks` / malformed entry / non-boolean `ready` | fail |
| invalid JSON / arbitrary text / JSON array | fail |
| 501 stub | fail |
| missing endpoint, timeout | **unknown**, truthful non-zero exit |
| oversized body | fail, refused by the byte bound |

Only counts and **sanitized failing-check names** reach the report. Details and unknown fields never
do — asserted with an injection-shaped body whose marker text does not appear in the output.

## 3. Configuration and credential hardening

Malformed `bindings` reached `.map` and a malformed `port` reached `listen`. Both now produce
**bounded named failures**, and the port probe is skipped rather than throwing. All eight malformed
shapes produce a report and exit 1 with no crash.

Credential checks moved from `stat` to **`lstat`** and now match what the service actually enforces:
the token must be a **non-symlink regular file owned by this user at 0600**, and `database-url` a
non-symlink regular file with **no group or other access** — the service's own
`(mode & 0o077) === 0`, which my previous exact-`0600` test would have wrongly failed.

**Nothing is mutated.** A full tree snapshot (mode + SHA-256 per file) before and after both doctor
modes shows **zero changed files**, and the port state is unchanged.

## 4. Against the real integrated service

Twelve cases, each on its **own fresh fixture**, against `demo/service/start.mjs` with a **newly
created** database `cc_sr_a3_svc03` whose identity was verified with `current_database()` before use.
No preserved demo or runtime database was touched.

Healthy service starts · `--running` validates readiness **content** · readiness is recorded as
**configured capability, not a passing check** · unauthenticated request refused · **R13**: context
usable with a **stable `bundleHash`** across reads · missing required capability never yields READY ·
missing approval is a named NOT_READY and doctor creates nothing · unreachable database fails with
the URL **redacted** · busy startup port fails with the **owner left running** · mismatched
credential refused · **rewriting the token file does not rotate** the running credential · **restart**
issues from the current file and clients retry successfully.

## 5. Evidence — actual versus seam

**Actual:** the integrated service process, loopback HTTP, PostgreSQL, real Docker daemon and image
inspection, real listeners, real prepared roots, a real symlink.

**Seams, labelled in both the probe headers and the JSON scope strings:** a **stub `docker`** on PATH
supplying platform identities, and **crafted `/readyz` bodies** served by a `node:http` listener.

**Never claimed:** Linux AMD64 execution · native model invocation · human approval · Windows/WSL2 ·
multi-machine.

## 6. Commands and exits

adapters build/typecheck **0**, **107 tests** · readiness probe **24/24** · platform **10/10** ·
readiness+config **25/25** · real service **12/12** · owned-path lint **0 findings** · root lint
`oxlint --deny-warnings apps packages` **0 findings**.

## 7. Runbook

`reports/server-readiness/aditya-3/RUNBOOK.md` — versions, Docker platform, preparation with
`--port`, capability configuration, private database file, the **human** approval step, preflight,
the foreground service command **`node demo/service/start.mjs --config …`** (not `launch.mjs`, not a
`/v1` stub), status/feed, native invocation, and restart/rotation behaviour.

**Windows/WSL2 is a clearly marked `UNEXECUTED` block.** No output exists for it. Live namespaced
Claude invocation stays human-executed; no evidence was manufactured.

## 8. Remaining blockers

Only **macOS ARM64** execution is proven — the AMD64 normalization is correct by construction and by
seam, but no AMD64 host has run a container · live native invocation unproven · whole-repository
`format:check` still fails on **107 files**, deliberately untouched (no fixture rewritten, no hash
changed) · doctor's checks are **point-in-time** and the port probe is **not a reservation** ·
repository-sized capture/assembly still block the event loop and retention/GC is unimplemented, both
outside these owned paths.

## 9. Delivery

Implementation and probes committed at `95e5975`; this report committed separately. **No push and no
main write** — the coordinator publishes. Stopping at this tested server-tooling checkpoint.
