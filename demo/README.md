# Trusted local integration demo

For the operator walkthrough and exact prepared-Mac launch commands, read [USER-MANUAL.md](USER-MANUAL.md).

This directory joins the actual context, companion, server, runner, analysis and native adapter components. It is an integration candidate. Preparation and component tests do not constitute the seven-step live demo.

The target recorded by the coordinator is 2026-09-06 20:33:38 UTC. The concrete source ledger, dispatches and remaining integration blockers are in the local coordinator handoff; they are not public product state.

## Prepare

From the repository root with Node24.20.0 and pnpm10.11.0:

```sh
pnpm install --frozen-lockfile
pnpm build
node demo/prepare.mjs --root .cocurrent-local/demo-run
node demo/verify-preparation.mjs .cocurrent-local/demo-run
node demo/prepare-native.mjs .cocurrent-local/demo-run/config.json
```

Preparation refuses an existing run directory. It creates a new Git baseline and independent api/ui worktrees, copies the three trusted executable sources outside participant worktrees, validates the source manifest and graph, pins graph/profile/fixture digests, and creates a private token file. Context files produced at this stage are unapproved previews with revision null.

The exact fixture is `graph.json` plus `account-demo.md`; the fixed container command and resource limits are in `check-profile.json`. The demo profile uses the internal shared CheckProfile hashing contract. Its fixed Node executable is deliberately a demo-local boundary and does not claim conformance to the old public pnpm-only profile schema.

`check.email` proves the producer/consumer status, required fields and exact output strings specified by `ac.email`. `ac.manual` keeps authentication, persistence, audit, HTTP and actual browser interaction visibly unverified.

## Approve and start

The designated lead must approve the exact graph/profile digests, recorded outside participant storage in the prepared run's approval.json. Required fields: approvedBy (the lead identifier), authority=`explicit-project-lead-approval`, graphHash, checkProfileDigest and specRevision=1. A proposal flag or test fixture is not approval. Do not create this record without the human decision.

The prepared directory also needs a private regular `database-url` file naming a dedicated PostgreSQL17.6 database. The launcher applies forward migrations and checks its existing project/baseline against explicit bootstrap; it does not reset databases. Credentials never belong in the repository or model output.

```sh
node demo/launch.mjs .cocurrent-local/demo-run/config.json
node demo/feed.mjs .cocurrent-local/demo-run/config.json
```

The launcher requires real exports from companion/demo/index.mjs, runner/src/demo-runner.ts and analysis/dist/index.js. Until those integration candidates are present it fails startup rather than replacing them. It serves only loopback4317, requires a private bearer file, and starts each watcher only after that session's deliberate context command succeeds. Native models do not run on saves.

## Native sessions

`native-invocations.json` records each working directory and exact CLI argument array. Start Claude in each designated worktree with those arguments, then invoke `/co-current:define`. Later invoke `/co-current:status` to fetch fresh state. This uses the documented [Claude plugin skill namespace and local --plugin-dir mechanism](https://code.claude.com/docs/en/plugins) and a separately bound MCP server per session. No global plugin installation or credential sharing is needed. Preparing configuration is not evidence that Claude loaded or used it.

## Required live demonstration

1. Both native sessions retrieve the relevant context and shared contract before edits.
2. Save a frontend edit and an incompatible producer edit; neither session runs a manual snapshot command.
3. Observe private assembly and trusted check.email failure despite clean textual integration.
4. Terminal and native status identify candidate/attempt, failed check and req.email/ctr.email.
5. Repair the producer and save; a new candidate passes only the executed coverage.
6. Confirm the earlier failure remains historical and an old actual result cannot clear current failure.
7. Compare participant HEADs and raw index bytes before/after; only deliberately saved participant files may change.

`runtime-regressions.mjs` is an explicit PostgreSQL orchestration integration test with injected runners. It reproduces concurrency, exact snapshot selection, stale projection and contradictory duplicate-result defects. It creates uniquely named test projects and preserves them. It is not a real container, watcher or native end-to-end proof.

```sh
node demo/runtime-regressions.mjs .cocurrent-local/demo-run
```

The feed uses `renderDemoStatus` after retrieving fresh authenticated status for each event. The PostgreSQL orchestration test additionally runs the real feed subprocess over actual HTTP/SSE, proving stale-source invalidation and mapped terminal failures. Its runner remains injected, so this does not claim candidate/container or native execution.

## Isolated Mac connected test
`node demo/connected-mac-test.mjs <fresh-prepared-test-root> <private-database-url-file>` uses a synthetic approved test reference with actual Chokidar, PostgreSQL, HTTP/client, private assembly and Docker execution. It writes a compatible/failure/restoration evidence record and preserves participant Git state. Native execution and real lead approval are separate. The runner receives the explicit trusted inventory and each attempt gets a private directory. Fresh fixture baseline uses main to match the current runner baseline import.
