# Cocurrent Live

Cocurrent gives human-operated coding agents approved shared context before execution and verifies their combined saved work during execution. Reasoning stays in the user's existing Claude Code or Codex CLI session; the coordination service does not call a model.

**This repository contains a working local pilot and its implementation foundation.** The operational service joins approved context, saved-file capture, private Git assembly, constrained container checks, durable results and restart recovery. It is currently one operator, one prepared project and loopback only.

A concrete product trace is in [docs/WALKTHROUGH.md](docs/WALKTHROUGH.md). Read [evidence/STATUS.md](evidence/STATUS.md) for verified planning scope and remaining runtime gates.

Use Node 24.20.0 and pnpm 10.11.0. Run `pnpm install --frozen-lockfile` and `pnpm build`. The service entrypoint is `node demo/service/start.mjs --config <prepared-config.json>`; preparation, private database configuration and explicit project approval are described in [the service runbook](infra/server-readiness.md).

Run `node demo/doctor.mjs --config <prepared-config.json> --running` against a started service. Readiness means configured capability, not a passing application check. Windows/WSL2 deployment and multi-machine acceptance are still unverified; capture/assembly responsiveness at repository scale remains an open server-readiness gate.

Checks: `pnpm test`, `pnpm test:integration` against a dedicated disposable database, `pnpm typecheck`, `pnpm lint`, and `pnpm format:check`. Some package tests execute real containers. The combined runtime tests pass; whole-repository formatting currently reports existing issues. Planning checks remain `python3 scripts/validate_pack.py`, `python3 scripts/simulate_graph.py` and `git diff --check`.

No open-source license has been selected by the owner.
