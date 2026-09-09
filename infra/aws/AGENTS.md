# Purpose

The AWS deployment of the pilot product: one EC2 host in ap-south-1 running the existing
Compose stack behind Caddy, with CloudFormation for the resources, Systems Manager for
operations and private S3 for backups. It is a third, standalone stack — `infra/compose.yaml`
(per-worktree development database) and `infra/compose.product.yaml` (builds from a source
checkout) are separate and share nothing with it.

# Ownership

Aditya, infra role. Read the root AGENTS.md, `infra/AGENTS.md` and `docs/REPOSITORY-MAP.md`
before editing. `README.md` is the operator runbook and `COSTS.md` is the priced inventory;
both are load-bearing and are updated with the thing they describe.

# Run / test

From the repository root, with Node 24.20.0, pnpm 10.11.0 and Docker on PATH:

```sh
bash -n infra/aws/*.sh infra/aws/host/*.sh
docker run --rm -v "$PWD/infra/aws:/mnt:ro" koalaman/shellcheck:stable \
  /mnt/deploy.sh /mnt/local-https-check.sh /mnt/host/bootstrap.sh /mnt/host/backup.sh

COCURRENT_IMAGE=repo@sha256:<64 hex> COCURRENT_DOMAIN=pilot.example.com \
  COCURRENT_ACME_EMAIL=x@example.com \
  docker compose -f infra/aws/host/compose.aws.yaml --profile https config -q

aws cloudformation validate-template --profile cocurrent --region ap-south-1 \
  --template-body file://infra/aws/pilot-stack.yaml

corepack pnpm --filter "@cocurrent/adapters..." --sequential build
./infra/aws/local-https-check.sh          # the end-to-end gate; --keep / --down
```

# Debug

`local-https-check.sh` prints one `PASS`/`FAIL` line per check and exits with the number of
failures, so a non-zero exit always names what failed. `--keep` leaves the stack up at
https://pilot.localtest.me with Caddy's root at `~/.cocurrent-aws-check/ca/root.crt`.

On the host, `bootstrap.sh status` answers "what is running, at which digest, from which
source". Container logs are bounded `json-file` and read over SSM; there is no CloudWatch
agent.

# Landmines

- **The connector's origin rule is one function.** `canonicalPilotOrigin` in
  `packages/adapters/src/pilot-client.ts` is the only place pairing, `/pilot/v1`, uploads and
  downloads resolve a target. Adding a second origin check anywhere else is how the rule
  drifts; extend that one.
- **`trustProxy` is an address, never `true` and never a hop count.** `true` lets any client
  set its own `X-Forwarded-For`, and `req.ip` is the rate-limit bucket key — a login throttle
  would be escapable by changing one header. The loader refuses every other spelling.
- **The three proxy variables are refused unless set together.** `COCURRENT_PILOT_TRUST_PROXY`
  without `COCURRENT_PILOT_SECURE_COOKIES=1` issues a cookie a browser will send over http;
  without `COCURRENT_PILOT_ALLOWED_ORIGINS` the reflected `Host` admits any second name
  pointed at the same proxy. Each alone is a hole, so the set is all-or-nothing.
- **`docker compose exec` BYPASSES the entrypoint**, and the entrypoint is what turns the
  mounted secret into `COCURRENT_DATABASE_URL`. Every one-off command must name it:
  `exec pilot /usr/local/bin/cocurrent-entrypoint node apps/server/dist/<cli>.js`.
- **The `edge` network needs `ip_range`.** Caddy has a static address at 172.31.240.2. Without
  `ip_range` Docker allocates from the start of the subnet, the pilot takes `.2` first, and
  Caddy fails to start with "Address already in use".
- **`mkfs` in user data is conditional on purpose.** The data volume is retained across
  instance replacements and user data runs on every one; an unconditional `mkfs` would
  silently destroy the project.
- **Backup order is load-bearing.** An upload writes bytes then inserts the row, so the dump
  must be taken _before_ the byte archive. The other order produces rows whose content is
  missing.
- **`restore-check`, not `backup`, is the evidence.** A dump that completed proves nothing was
  read back. The check restores into a disposable database on its own volume with no network
  and compares every recorded sha256 against the restored bytes.
- **Do not mount the Docker socket into the API container**, and do not describe the
  approved-verification runner as deployed. Neither is part of this stack.
- **T4g defaults to `unlimited`**, which bills surplus CPU credits with no ceiling. The
  template pins `CPUCredits: standard`. Do not "fix" it.
- The image is **linux/arm64**. Building for the wrong architecture pulls fine and then exits
  with `exec format error`, so `deploy.sh image` checks the pushed platform.
- `pilot.localtest.me` is a real public name resolving to 127.0.0.1. That is what lets the
  certificate subject, the SNI and the URL agree without `/etc/hosts` and without root.
- **Nothing schedules a backup.** The only automatic one is `bootstrap.sh deploy`'s
  pre-upgrade backup. The worst-case data-loss window is however long since a person last ran
  `backup.sh backup`. Do not describe backups as nightly.
- **`restore-check` scratch lands on BOTH volumes.** It downloads the set and extracts the
  uploads archive to `/var/lib/cocurrent-data/restore-check` (the data volume), and restores
  the database into a Docker named volume under Docker's data root (the ROOT volume). At the
  10 GiB data default, keep live uploads under ~2.5 GiB and alert at 70%.
- **The root volume stays 20 GiB deliberately.** Unpacked images (~850 MB), a second pilot
  image during a release, overlay diffs, up to 90 MB of bounded logs, `mktemp` dump staging
  and the restore-check database all live there. Shrink only from measured peak usage.
- **ECR retention is a count, not rollback safety.** It expires by push recency and knows
  nothing about the running digest or the rollback target. After a burst of releases, confirm
  with `deploy.sh run status` that both are still present. Lowering it also does not free host
  disk — that is `docker image prune`.
- **The pairing throttle is tighter than it looks.** `/device-pairings/approve` and
  `/preview` share `pairing-code:<sessionId>`: 10 attempts per 300s, then a 300s lockout. Using
  both costs two attempts per device, so one admin session can approve only ~5 devices per 5
  minutes. A refused approval leaves that device waiting until its code expires.
- **Project-audience notes accumulate into every member's context bundle**, which has a hard
  character budget. Enough of them and `GET /context/current` answers `422 CONTEXT_TOO_LARGE`
  for everyone until they are pruned. It refuses rather than truncating, which is right, but a
  load generator that floods notes will measure that budget instead of host capacity.
- **`compose.small.yaml` limits are ceilings, not reservations.** Docker does not reserve the
  memory; it kills the process at the limit. On a 2 GiB host the kernel, page cache, Docker
  daemon and SSM agent sit outside every cgroup and take the same 2 GiB, which is why that file
  also tunes PostgreSQL and the Node heap rather than relying on caps alone.

# Last updated

2026-09-09
