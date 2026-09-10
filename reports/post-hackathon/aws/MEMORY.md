# AWS pilot deployment — durable memory

Assignment: package the Cocurrent pilot for a one-host AWS deployment, on its own branch and
its own PR, ready before account/budget/domain decisions are needed.

Worktree `.cocurrent-local/aws-pilot-deploy`, branch `codex/aws-pilot-deploy`, base `a31d8bb`.

## State

Work is **complete locally and uncommitted** as of 2026-09-09. All local gates pass, including
the end-to-end HTTPS check. Nothing is provisioned on AWS; no stack exists.

## Decisions that are load-bearing

- **One EC2 host, Compose, no cluster.** No ALB (~USD 18/mo), no NAT gateway (~USD 32/mo), no
  RDS, no KMS customer key, no CloudWatch agent. Total USD 32.05/mo including GST against a
  USD 50 ceiling. Adding any of those breaks the budget, which is the whole reason for the
  shape of this stack.
- **SSM instead of SSH.** No key pair, no port 22, no inbound rule at all until a domain
  exists. The port forward is also the private milestone: it exercises the real AWS host
  through the connector's unchanged literal-loopback rule.
- **The image is pinned by digest end to end.** `deploy.sh` refuses a dirty tree; `bootstrap.sh`
  refuses any reference that is not `<repository>@sha256:<64 hex>` and checks the repository
  half too. A substring check is not an identity check.
- **The data volume is retained** on stack delete and on replace, and `mkfs` in user data is
  conditional on `blkid`. User data runs on every instance replacement, so an unconditional
  `mkfs` would silently destroy the project.
- **One origin decision.** `canonicalPilotOrigin` is the only place any credential-carrying
  path resolves a target. A second check elsewhere is how the rule drifts.
- **The three proxy variables are all-or-nothing.** Trust-proxy without secure cookies issues a
  cookie a browser sends over http; without an exact origin list the reflected Host admits a
  second name on the same proxy. Each alone is a hole.

## What is verified, and what that is worth

`infra/aws/local-https-check.sh` → **RESULT: PASS, 21 checks**. It runs the real
`host/compose.aws.yaml` behind the real `host/Caddyfile` over real TLS on `pilot.localtest.me`,
driving the real connector. Certificate validation is never disabled.

It is **not** an AWS test. A local container run cannot count as one, and one Mac with two
clients cannot count as a second laptop. Every cloud gate is `not_run`.

## Open, for a human

1. The AWS principal is the account **root** (`179356848030`, `ap-south-1`). Create a scoped
   IAM user or role before provisioning.
2. No deployment hostname chosen. The tunnel milestone needs none; the HTTPS milestone does.
3. Provisioning is not authorized — region and budget are.

## Traps worth remembering

- AWS auth was expired at handoff and is live now. It expires again; `aws login --profile
cocurrent` is run by the human in their own terminal.
- `docker compose exec` bypasses the entrypoint, which is what turns the mounted secret into
  `COCURRENT_DATABASE_URL`. Name the entrypoint on every one-off command.
- The `edge` network needs `ip_range` so Caddy's static `.2` stays free; without it the pilot
  takes `.2` and Caddy fails to start.
- Backup order is load-bearing: dump the database _before_ archiving the bytes, because an
  upload writes bytes then inserts the row.
- `restore-check`, not `backup`, is the evidence. A completed dump proves nothing was read back.
- T4g defaults to `unlimited` and bills surplus CPU credits with no ceiling. Pinned to
  `standard`.
- Budget alerts notify; nothing in AWS caps spend at a number.
- `scripts/validate_pack.py` fails on `Missing top-level guide website` — pre-existing at
  `a31d8bb`, not this branch. `pnpm format:check` fails on 108 files, also pre-existing.

## Coordination

`packages/adapters/src/pilot-cli.ts` is touched by four lines (import + two call sites renamed
for `canonicalPilotOrigin`). No session-state or checkpoint logic. The context branch may also
touch this file — reconcile with Codex before landing.
