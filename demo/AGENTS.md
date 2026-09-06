# Purpose
Coordinator-owned trusted local integration demo: explicit preparation, two disposable participant worktrees, launch and terminal evidence. It joins actual component exports without replacing capture, context, runner or findings implementations.

## Run / test
From repository root on Node 24.20.0: `pnpm build`; `node demo/prepare.mjs --root .cocurrent-local/demo-run`; `node demo/verify-preparation.mjs .cocurrent-local/demo-run`.

Context HTTP integration check: `node demo/context-connection.mjs .cocurrent-local/demo-run-01` after preparation/build. It uses actual loopback HTTP/context/client with synthetic approval and an activation spy; it does not run native models or containers.

## Debug
Runtime artifacts are under the explicit root passed to prepare. Preparation refuses existing directories; preserve them and select a fresh root rather than resetting participant data.

## Landmines
A prepared graph is not human approval. Final execution requires the lead's explicit approval of exact graph/profile hashes; never set that flag from model output. All candidate code executes only in the constrained runner container. No model APIs, secrets in output, or participant branch/index overwrites. Fixed Node check profile is demo-local and does not claim conformance to the legacy pnpm-only public profile schema.

## Last updated
2026-09-06
