# Re-verification and corrections
Checked 2026-09-06. This file supersedes unsupported claims in earlier conversational architecture advice.

## Evidence classes
D = official documentation reviewed. L = local executable/read-only probe. N = native interactive-session test. P = implemented product test.
D is not N; L is not P. No product behavior is proven by the existence of this planning pack.

## Findings
| ID | Claim | Finding | Implementation consequence |
|---|---|---|---|
| SRC-01 | Hooks can supply context | D: both native tools document context hooks | Prove per installed client in CAP-01 |
| SRC-02 | A pre-tool context update changes the pending command | Not established; added context can be consumed later | Do not promise it; test optional native deny independently |
| SRC-03 | Every edit can be intercepted | False as a universal guarantee | Watch source; label hook coverage; long-running processes can bypass checkpoints |
| SRC-04 | MCP sees all conversations or can direct any session | Not the MCP contract | Explicit tools and local hooks; no private transcript dependence |
| SRC-05 | Claude SDK/-p changed to separate credits on June 15 | Earlier answer was wrong: current article's update says the change was paused | Keep interactive sessions for product fit, not this erroneous billing rationale |
| SRC-06 | Codex has subscription sign-in | D: ChatGPT sign-in documented | Keep native auth; do not extract credentials |
| SRC-07 | Git can calculate merges outside user working tree | D; local proof recorded separately | Use private synthetic repository |
| SRC-08 | File watchers are complete and transactional | Not guaranteed | Reconcile and detect unstable capture |
| SRC-09 | TypeScript graph detects arbitrary semantic drift | Not supported | Explicit contract subscriptions P0; deeper analysis advisory |
| SRC-10 | Job queue means exactly-once side effects | Not a safe application assumption | Idempotent operations, fencing and transactional projection |
| SRC-11 | Containers alone justify public hostile execution | Not established | Team runner pilot; stronger hosted isolation later |
| SRC-12 | Near-zero token overhead and fixed latency | Unmeasured | Bounded payloads and fixture benchmarks; no numerical savings claims |

## Official references and bounded source summaries
- [Claude hooks](https://code.claude.com/docs/en/hooks): context is provided through documented events; a subsequent model request consumes it. Read host-specific output behavior before implementing.
- [Codex hooks](https://learn.chatgpt.com/docs/hooks): documented local tool coverage includes important paths but has exceptions. Hook support is not an all-write security boundary.
- [Claude plugins](https://code.claude.com/docs/en/plugins): native packaging for workflow extensions.
- [Codex plugins](https://learn.chatgpt.com/docs/plugins): skills/tools packaging; surface and installation vary.
- [MCP SDKs](https://modelcontextprotocol.io/docs/sdk): official TypeScript SDK available; use it rather than hand-written protocol transport.
- [MCP architecture](https://modelcontextprotocol.io/specification/2025-11-25/architecture): host-mediated context/tool connections; server does not automatically possess full conversation history.
- [Claude plan update](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan): the top June 15 update pauses the earlier announced billing change. The retained older text below it is historical and must not be treated as active policy.
- [Codex authentication](https://learn.chatgpt.com/docs/auth): native ChatGPT sign-in supports subscription access. No entitlement or account quota was inspected here.
- [Git merge-tree](https://git-scm.com/docs/git-merge-tree): merge calculation can produce trees without altering the participant working tree/index.
- [Chokidar](https://github.com/paulmillr/chokidar): normalized filesystem watching, atomic/chunked write handling; still reconcile saved state.
- [TypeScript compiler API](https://github.com/microsoft/TypeScript/wiki/Using-the-Compiler-API): APIs for compiler programs and source analysis; exact package version must be pinned.
- [pg-boss](https://github.com/timgit/pg-boss): PostgreSQL-backed jobs; Cocurrent must independently enforce effect idempotency.
- [PostgreSQL NOTIFY](https://www.postgresql.org/docs/current/sql-notify.html): use notifications only as wakeups over a durable event/outbox table.
- [Docker rootless](https://docs.docker.com/engine/security/rootless/): privilege reduction; not a complete hostile multi-tenant security proof.
- [Node releases](https://nodejs.org/en/about/previous-releases): choose a supported LTS line; exact patch resolution belongs to FND-01.

## Local observations
Read-only version commands returned:
- codex-cli 0.153.0; warning about unavailable PATH alias creation.
- Claude Code 2.1.259.
- Git 2.50.1 (Apple Git-155).
- Node v26.3.0.
- pnpm 10.11.0.

No model request was made to either native tool for verification in this planning task. Installed-version observations do not establish hook delivery. Local Git primitive proof is in evidence/git-probe.json after scripts/probe_git.py runs.

## Go/no-go proofs
CAP-01: real interactive hook sentinel on each claimed provider.
SNAP-00: capture unchanged index and saved tree including untracked/deleted source.
RUN-00: merge and execute a deliberately incompatible combination in isolation.
UX-00: fixture establishes expected incident and state transitions.
FND-01: exact toolchain/dependency compatibility and canonical contract validation.

## Remaining uncertainty
Provider rollouts and billing pages may change. Recheck on implementation day; preserve source date and superseding notices. Stronger semantic analysis, arbitrary histories, Windows and hosted execution remain out of pilot.
