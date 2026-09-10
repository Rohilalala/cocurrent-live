# AWS pilot deployment — implementation report

Branch `codex/aws-pilot-deploy`, base `a31d8bb`. Worktree `.cocurrent-local/aws-pilot-deploy`.
Reported 2026-09-09.

Commits so far: `8830891` the deployment package, `908abd7` a report-state correction, and the
cost review recorded here on top of them. The implementation gates below were produced against
the tree that became `8830891` and are unchanged by the cost review; the cost-review section
carries its own, separately re-run.

No pull request has been opened — Codex creates the draft PR, per the dispatch. `origin/main`
is untouched at `a31d8bb`.

**Nothing has been provisioned on AWS.** No stack exists, no chargeable resource has been
launched. Everything below marked "locally tested" stops at the laptop boundary.

## What this deploys

The existing Compose product — pilot API, browser UI, PostgreSQL, private upload volume — on
one EC2 host in ap-south-1, behind Caddy for TLS, with the project's data on an encrypted EBS
volume that survives instance replacement, backups in a private S3 bucket, and Systems
Manager instead of SSH. No load balancer, no NAT gateway, no RDS, no CloudWatch agent, no KMS
customer key; each of those is the right answer for a production service and the wrong answer
for a single-host pilot under a fixed ceiling.

The approved-verification runner is **not** deployed and no Docker socket is mounted into any
container.

This is a single-host pilot. Every redeploy has downtime and there is no failover.

## The four things that changed in the application

The deployment needed exactly four behaviours the pilot did not have. Each is small,
centralised and covered by tests.

**1. The connector can reach a remote HTTPS host.**
`canonicalLoopbackOrigin` refused every non-loopback origin, so an AWS hostname could not be
paired at all. It is now `canonicalPilotOrigin` and accepts exactly two shapes: a literal
loopback address over http or https, or a **DNS hostname over https**. Remote plain http is
refused rather than upgraded — an upgrade means the first request already left in the clear.
A bare IP over https is refused because a normally-issued certificate attests a name, so
accepting one would make the check decorative. `localhost` stays refused, embedded
credentials stay refused, and a path/query/fragment stays refused. Every credential-carrying
path — pairing, `/pilot/v1`, upload, download — resolves its target through this one
function, and `redirect: "error"` at every call site means a 30x cannot move a credential off
it either.

**2. Forwarded headers are believed from one named address.**
`COCURRENT_PILOT_TRUST_PROXY` takes proxy IP addresses or CIDR blocks and nothing else. `true`
is deliberately not a spelling: `req.ip` is the rate-limit bucket key, so trusting any client's
`X-Forwarded-For` would make a login throttle escapable by changing one header. A hop count is
not a spelling either — it says how far to look, not who may speak.

**3. Secure cookies and an exact origin list are required together with it.**
Behind a proxy the process only ever sees plain http, so a missing `X-Forwarded-Proto` would
otherwise quietly issue a cookie a browser sends over http; and the reflected `Host` header is
forwarded input, so a second name pointed at the same proxy would admit itself. The loader
refuses the set if any of the three is missing, because each one alone is a hole.

**4. The allow list replaces Host reflection rather than adding to it.**
`assertBrowserOrigin` reflected `scheme://Host` _and_ the configured list. Once an operator has
named the exact origins, they now get exactly those. The local check proves the difference:
the host's own name over `http` is refused, which the reflected fallback used to admit.

## Gates

### Locally tested — all green

| Gate                                                             | Result                                                                                      |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `pnpm build`                                                     | exit 0                                                                                      |
| `pnpm typecheck`                                                 | exit 0                                                                                      |
| `pnpm lint`                                                      | exit 0                                                                                      |
| `pnpm test`                                                      | contracts 364, server 158, analysis 167, context 106, adapters 180; runner + companion pass |
| `pnpm test:contracts`                                            | 10 files, 364 tests                                                                         |
| `pnpm --filter @cocurrent/server test:integration`               | 7 files, 157 tests, own disposable database on `127.0.0.1:55434`                            |
| `git diff --check`                                               | exit 0                                                                                      |
| `bash -n` on all four scripts                                    | exit 0                                                                                      |
| `shellcheck:stable` on all four scripts                          | no findings                                                                                 |
| `docker compose -f host/compose.aws.yaml --profile https config` | exit 0                                                                                      |
| Docker image build                                               | `linux/arm64`, `sha256:0800d415…d96b64ab`                                                   |
| `aws cloudformation validate-template`                           | exit 0, read-only, nothing created                                                          |
| **`infra/aws/local-https-check.sh`**                             | **RESULT: PASS, 21 checks, 0 failures**                                                     |

The HTTPS check is the substantive one. It brings up the **real `host/compose.aws.yaml` behind
the real `host/Caddyfile`** on `pilot.localtest.me`, over real TLS, and drives the **real
connector** through the whole flow. Certificate validation is never disabled; Caddy's own root
is trusted for that one process through `NODE_EXTRA_CA_CERTS`. It proves TLS serves and plain
http is redirected 308; HSTS is set; login through the proxy sets a `Secure; HttpOnly;
SameSite=Lax` cookie; a foreign Origin, the host's own name over http, and a missing Origin are
each refused; the connector pairs at an https DNS origin, stores that origin, and its credential
file is owner-only; and identity, upload, listing, smoke and byte-identical download all work
over TLS.

It does **not** prove a real browser, a Let's Encrypt certificate, a second laptop, or anything
about AWS.

### Cloud tested — none

Nothing. No stack exists.

### Not run, and what each needs

| Gate                                               | Blocked on                                            |
| -------------------------------------------------- | ----------------------------------------------------- |
| Account/region match against a deployed stack      | the stack being created                               |
| Healthy instance, ready application                | the stack being created                               |
| Native remote pairing and context retrieval on AWS | the stack, plus a hostname for the HTTPS milestone    |
| Role isolation and revocation on AWS               | a deployed stack with more than one principal         |
| Process and host restart persistence               | a deployed stack                                      |
| Backup restore in separate storage on the host     | a deployed stack with data in it                      |
| Rollback rehearsal                                 | two deployed releases                                 |
| Real browser against a real certificate            | a public DNS name                                     |
| Second laptop                                      | a second machine; one Mac with two clients is not one |

### Pre-existing failures, not caused by this branch

- `python3 scripts/validate_pack.py` reports `Missing top-level guide website`.
  `website/AGENTS.md` is absent at the base commit `a31d8bb` and this branch does not touch
  `website/`. Verified with `git ls-tree a31d8bb website/AGENTS.md` → empty.
- `pnpm format:check` fails on 108 files, pre-existing. Not reformatted.

## Cost review, 2026-09-09

The full table is [`infra/aws/COSTS.md`](../../../infra/aws/COSTS.md). Two totals, because
data transfer is the only line that genuinely varies, and **no credit, free tier or transfer
allowance is subtracted anywhere**:

| Case                                                     | Transfer        | Subtotal | GST 18% |     Total |
| -------------------------------------------------------- | --------------- | -------: | ------: | --------: |
| **Realistic** — small team, tunnel-only or light browser | 5 GiB × 0.1093  |    23.52 |    4.23 | **27.75** |
| **Conservative** — allowance already spent, heavier use  | 50 GiB × 0.1093 |    28.44 |    5.12 | **33.56** |

Both are inside the USD 50 ceiling; the conservative case leaves USD 16.44 of headroom.

**Only USD 0.99/month of the change is a real reduction in consumption.** The previous figure
was USD 32.05 and the new realistic figure is USD 27.75, but those are two different kinds of
difference and reporting them as one number would be wrong:

- **Reduced consumption:** data volume default 20 → 10 GiB (−0.91) and ECR retention 5 → 3
  images (−0.08). That is USD 1.17/month with GST.
- **Changed budgeting assumption, not a saving:** the optional snapshot line moved out of the
  base table (the stack never scheduled snapshots, so it was never being charged), and the
  realistic transfer estimate moved from 20 GiB to 5 GiB. Nothing about the system changed.

Root volume **stays at 20 GiB** and the instance type **stays `t4g.medium`**.

### Findings from this review

**Backups are not scheduled.** No cron job, systemd timer or EventBridge rule exists. The only
automatic backup is the pre-upgrade one in `bootstrap.sh deploy`; S3 retention is 30 days.
**The worst-case data-loss window is therefore unbounded** — however long since a person last
ran `backup.sh backup`. That is a cadence decision for a human, not something a cost review
should quietly change.

**`restore-check` consumes both volumes.** It downloads the backup set and extracts the
uploads archive to `/var/lib/cocurrent-data/restore-check` on the **data** volume, and
restores the database into a Docker named volume under Docker's data root on the **root**
volume. So a restore needs live data plus roughly two copies of a backup set on the data
volume — which is why 10 GiB comes with a 2.5 GiB live-uploads guideline and a 70% alert
threshold, and a large part of why root stays at 20 GiB.

**The pairing throttle is tighter than it looks.** `/device-pairings/approve` and `/preview`
share the bucket `pairing-code:<sessionId>` at 10 attempts per 300s with a 300s lockout. Using
both costs two attempts per device, so **one admin session can approve only about five devices
per five minutes**, and a device whose approval is refused waits until its code expires. Found
because it broke the load harness; now documented in the runbook.

**Project-audience notes can lock everyone out of context.** Notes with `audience.kind:
"project"` accumulate into every member's context bundle, which has a hard character budget.
At ~1,715 notes the bundle rendered 328,360 characters against a limit of 8,000 and
`GET /pilot/v1/context/current` returned `422 CONTEXT_TOO_LARGE` for every member. The server
refusing rather than silently truncating is the right behaviour, but there is no pruning path,
so a long-lived pilot will reach it. **Not fixed here** — context-query routes are outside this
workstream's scope. Flagged for Codex.

### Small-host capacity: NOT_RUN

`t4g.small` would save USD 8.18/month. It is drafted in
[`SMALL-PROFILE.md`](../../../infra/aws/SMALL-PROFILE.md) with `compose.small.yaml` setting
PostgreSQL 768 MiB, pilot 448 MiB and Caddy 128 MiB, plus PostgreSQL connection/work-memory
tuning and a Node heap cap — because a limit is a ceiling that kills, not a reservation.

**It has not been validated and is not adopted.** No 2 GiB environment was available: colima,
lima and multipass are all absent, and resizing the Docker Desktop VM would have restarted it
and destroyed 8 containers belonging to other sessions. Per the brief, `t4g.medium` remains
the default pending the AWS tunnel milestone. Both sizes fit the budget.

What _was_ measured, on the default limits and a 6.2 GiB VM: 5/5 clients paired, 60s, **zero
errors**; context 585 ok (p95 19 ms), notes 20 ok (p95 38 ms), uploads 20 ok (p95 155 ms), a
dump taken while traffic continued (0.6 MiB, 272 ms); **peak RSS 170 MiB across all three
containers**; zero swap; no OOM kills; and a restart with data preserved (notes 20→20, files
20→20). Encouraging, but it exercised a nearly-empty database with no host-level memory
pressure, so it is evidence towards the decision and not the decision.

## Cost

Priced from AWS's published price lists on 2026-09-09 and **re-verified live against the
Pricing API today**: `t4g.medium` in ap-south-1 at USD 0.0224/hr, gp3 at USD 0.0912/GB-month,
public IPv4 at USD 0.005/hr — all three match `COSTS.md` exactly.

Monthly total **USD 32.05** including 18% GST, against the authorized USD 50 ceiling, leaving
about USD 18 of headroom. Full inventory in [`infra/aws/COSTS.md`](../../../infra/aws/COSTS.md).

Two traps are disarmed deliberately: `CPUCredits: standard` (T4g defaults to `unlimited`,
which bills surplus credits with no ceiling), and the note that a stopped instance still costs
— stopping saves the USD 16.35 compute line but not the volumes or the Elastic IP.

Budget alerts notify after the fact. **Nothing in AWS caps spending at a number.** The only
hard controls are deleting the stack and, for the retained resources, deleting the data
volume, the ECR repository and the bucket by hand.

## What a human has to decide before provisioning

**1. The principal is the account root.** `aws sts get-caller-identity --profile cocurrent`
returns `arn:aws:iam::179356848030:root` in `ap-south-1`. Root cannot be scoped, cannot be
revoked without changing the account password, and leaves an audit trail that names nobody.
Create a scoped IAM user or role and use that. `deploy.sh preflight` warns when it sees root
but does not refuse.

**2. The deployment hostname.** The tunnel-only milestone needs none — with no `DomainName`,
Caddy is not started and 80/443 stay closed in the security group. The HTTPS milestone needs a
name with an A record pointed at the stack's Elastic IP before ACME can validate.

**3. Provisioning itself.** Region and budget are authorized; creating resources is not.

## The exact deployment command

Account `179356848030`, region `ap-south-1`, stack `cocurrent-pilot` (does not currently exist).
Resources created: VPC + subnet + IGW + route table, one security group, one `t4g.medium`
instance, one 20 GiB gp3 root volume, one 20 GiB gp3 encrypted data volume (retained), one
Elastic IP, one ECR repository (retained), one private versioned S3 bucket (retained), one IAM
role + instance profile.

```sh
# Milestone 1 — private, no open ports, no domain needed.
aws cloudformation deploy --profile cocurrent --region ap-south-1 \
  --stack-name cocurrent-pilot --capabilities CAPABILITY_IAM \
  --template-file infra/aws/pilot-stack.yaml

./infra/aws/deploy.sh preflight
./infra/aws/deploy.sh release      # requires a committed tree
./infra/aws/deploy.sh tunnel       # 127.0.0.1:14317 -> the pilot

# Milestone 2 — public. Point an A record at the stack's PublicIp output first.
aws cloudformation deploy --profile cocurrent --region ap-south-1 \
  --stack-name cocurrent-pilot --capabilities CAPABILITY_IAM \
  --template-file infra/aws/pilot-stack.yaml \
  --parameter-overrides DomainName=<name> AcmeEmail=<address>
./infra/aws/deploy.sh release
```

Operator detail, including the Session Manager plugin install and the per-person IAM shape,
is in [`infra/aws/README.md`](../../../infra/aws/README.md).

## For Codex

- **Overlap to reconcile:** `packages/adapters/src/pilot-cli.ts` is touched — the import and
  two call sites renamed `canonicalLoopbackOrigin` → `canonicalPilotOrigin`, four lines total.
  No session-state or checkpoint logic touched. The context branch may also touch this file.
- **API/security impact of the server changes:** three new environment variables, all
  optional and all off by default; existing loopback deployments are unaffected because with
  no allow list configured the Host reflection behaves exactly as before. The one behaviour
  change for an existing operator is that setting `COCURRENT_PILOT_ALLOWED_ORIGINS` now
  _replaces_ Host reflection instead of adding to it — which is the fix, and is covered by
  `apps/server/test/pilot-proxy-config.test.ts`.
- The first AWS PR is independently testable on its prepared base `a31d8bb`. The context
  branch is not merged into it.
