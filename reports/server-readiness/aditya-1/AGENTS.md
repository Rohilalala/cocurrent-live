# Purpose
Server-readiness evidence produced by aditya-1 on branch codex/aditya-1-server-check-20260907.
Holds REPORT.md and REPORT.json for one bounded testing assignment against an explicitly labeled
integration candidate. This is evidence, not a release approval.

# Ownership
aditya-1. Other agents read these files; only aditya-1 writes them.

# Run / test
The reproducers live in .cocurrent-local/server-readiness/ (local-only, not part of any package
suite). They require a PostgreSQL reachable at the private URL file described in the report and
were run with Node 24.20.0 / pnpm 10.11.0.

# Landmines
- Never commit a token, password or database URL here. The probes read them from mode-0600 files
  under .cocurrent-local/server-readiness/, which are git-ignored.
- The probes DROP and CREATE databases. They target only cc_sr_a1_* names created for this
  assignment. Never point them at a demo runtime or development database.
- Keep passing / failing / absent separate. An absent capability recorded as "FAIL" in probe
  output is an absence, not a regression.

# Last updated
2026-09-07
