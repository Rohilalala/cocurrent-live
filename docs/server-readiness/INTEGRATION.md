# Consolidated server pilot — 2026-09-07

Code baseline: `36a0c58f72ec56520249e52ceab10727fd0f1198`. Current status: working local pilot; further server-readiness corrections assigned. Not a production release or a Legion deployment claim.

Integrated Aditya1 final94372a6, Aditya2 final6362a7d and Aditya3 finalbf556b6 with prior C2 runner347dbe95 and companion59bd9dc fixes. Published main's existing README change is preserved. Agent branches/reports and deferred UI/remote-package/custom-project files in other worktrees are preserved.

Two integration corrections: the operational launcher now explicitly passes the prepared trusted inventory into the runner; small output caps retain a readable truncation marker within the same byte bound. Both were reproduced failing before correction.

## Verified
- Frozen offline install and workspace build pass.
- Workspace typecheck passes; companion explicitly reports its no-op.
- Root lint passes.
- Component suites: companion41, runner257, contracts364, server106, analysis167, context106, adapters107: 1,148 passed total, no reported skipped cases. Initial aggregate pnpm test stopped on the tiny-cap marker regression; the corrected runner and remaining package suites were then run successfully.
- Server integration:129 passed against a separately created dedicated database, target name verified before suites that reset schema.
- `demo/service/integration.mjs`: six real service/HTTP/PostgreSQL/watcher/Git/Docker checks pass: readiness/context, initial pass, incompatible-save failure with requirement/contract findings, repair with history/manual criteria, doctor20/0/0, graceful restart preserving persisted attempt and participant HEAD/refs/raw indexes. Fresh synthetic project and approval only. No model invoked.
- Only Mac ARM64 execution is proven. Existing A1 crash/exclusion/ownership-loss reports distinguish control-flow seams; genuine container recovery remains assigned.

## Open gates
Repository-sized capture/assembly still synchronously block the event loop; readiness/bootstrap and scheduler exception/supersession gaps need A1's follow-up; doctor response/platform/config validation needs A3's follow-up. Whole-repository format:check fails on107 files. No broad formatter rewrite of pinned fixtures was performed. Windows/WSL2, native command invocation and multi-machine acceptance remain unexecuted. Restore depends on matching absolute blob paths; retention/GC remains unimplemented by decision.

## Next assignments
- [Aditya 1: service/lifecycle](ADITYA-1-NEXT.md)
- [Aditya 2: batching and interruptible preparation](ADITYA-2-NEXT.md)
- [Aditya 3: trustworthy preflight](ADITYA-3-NEXT.md)

All start from the same integrated code baseline on their own branches/worktrees. The coordinator publishes tested integration to GitHub main. Only server work is active; stop before UI/custom-project work.
