# What this stack costs

Region **ap-south-1 (Mumbai)**. Ceiling **USD 50/month**, inclusive of tax.

**No credit, free tier or transfer allowance is subtracted anywhere in this document.** An
allowance is shared across the whole account and may already be spent by something else; a
budget that depends on one becomes an overrun the month it disappears.

## Which numbers were verified, and when

Verified live against the AWS Pricing API on **2026-09-09**:

| Item                    | Rate          |
| ----------------------- | ------------- |
| EC2 `t4g.medium`, Linux | 0.0224 /hr    |
| EC2 `t4g.small`, Linux  | 0.0112 /hr    |
| EC2 `t4g.micro`, Linux  | 0.0056 /hr    |
| EBS gp3 storage         | 0.0912 /GB-mo |
| Public IPv4             | 0.005 /hr     |

**Not re-verified in that session** — the CLI session expired partway through the review, so
these are AWS's published ap-south-1 rates carried forward from the previous pass rather than
re-read: S3 Standard storage 0.025/GB-mo, S3 request rates, ECR storage 0.10/GB-mo, and data
transfer out 0.1093/GB. Re-check them with `aws login --profile cocurrent` before
provisioning. A number in a repository is a record of one day.

## Base monthly cost, always on, at 730 hours

Default configuration: `t4g.medium`, no domain yet, backups retained 30 days.

| Line                             | Basis                     |       USD |
| -------------------------------- | ------------------------- | --------: |
| EC2 `t4g.medium`, standard mode  | 730 hr × 0.0224           |     16.35 |
| gp3 **root** volume, 20 GiB      | 20 × 0.0912               |      1.82 |
| gp3 **data** volume, 10 GiB      | 10 × 0.0912               |      0.91 |
| Public IPv4 (Elastic IP)         | 730 hr × 0.005            |      3.65 |
| ECR storage, 3 retained images   | ~1.1 GiB × 0.10           |      0.11 |
| S3 storage, backups              | ~5 GiB × 0.025            |      0.13 |
| S3 requests                      | ~100 PUT + ~100 GET/month |    < 0.01 |
| Systems Manager, CloudFormation  | no charge                 |      0.00 |
| **Subtotal, excluding transfer** |                           | **22.97** |

Data transfer out is the one line that genuinely varies, so it is carried as two cases:

| Case                                                     | Transfer        | Subtotal | GST 18% | **Total** |
| -------------------------------------------------------- | --------------- | -------: | ------: | --------: |
| **Realistic** — small team, tunnel-only or light browser | 5 GiB × 0.1093  |    23.52 |    4.23 | **27.75** |
| **Conservative** — allowance already spent, heavier use  | 50 GiB × 0.1093 |    28.44 |    5.12 | **33.56** |

Both sit under the USD 50 ceiling, with USD 16.44 of headroom in the conservative case.

On `t4g.small` the same table lands at **USD 18.10** realistic and **USD 23.91** conservative.
`t4g.small` is **not** the default — see [SMALL-PROFILE.md](SMALL-PROFILE.md); its capacity is
unproven and both sizes fit the budget.

## What actually changed, and what merely got re-estimated

The previous published figure was USD 32.05. The realistic figure above is USD 27.75. Those
are not the same kind of difference and must not be reported as one number:

**Reduced consumption — a real change to what is provisioned:**

| Change                                | Effect on the bill |
| ------------------------------------- | -----------------: |
| Data volume default 20 GiB → 10 GiB   |           −0.91/mo |
| ECR retention 5 images → 3            |           −0.08/mo |
| **Total real reduction (before GST)** |       **−0.99/mo** |

**Changed budgeting assumptions — the same system, a different guess.** These reduce the
_estimate_, not the _bill_:

- The optional EBS snapshot line was removed from the base table. **This stack has never
  scheduled snapshots**, so it was never a charge being incurred; it was a provision for
  something optional. It is priced separately below rather than deleted.
- The transfer estimate moved from 20 GiB to 5 GiB for the realistic case. Nothing about the
  system changed. The conservative case above exists precisely so this assumption cannot
  quietly become the plan.

So of the USD 4.30 difference, only **USD 0.99 (USD 1.17 with GST)** is money not spent. The
rest is a more honest estimate and could revert the moment usage changes.

## Priced separately: optional EBS snapshots

The stack does **not** create or schedule EBS snapshots. If an operator takes them by hand:

| Item                             | Basis          |  USD |
| -------------------------------- | -------------- | ---: |
| Manual snapshots of both volumes | ~30 GiB × 0.05 | 1.50 |

Add this to the totals above only if you actually start taking them. It is redundant with the
S3 backup path, which is the tested recovery route.

## Backups: how often they actually run

This matters more than its cost. Measured from the source, not assumed:

- **Nothing schedules a backup.** There is no cron job, systemd timer or EventBridge rule
  anywhere in `infra/aws/`. `backup.sh backup` runs when a person runs it.
- **One backup is automatic:** `bootstrap.sh deploy` takes a pre-upgrade backup before every
  release, and refuses to deploy if it fails.
- **Retention is 30 days**, enforced by the S3 lifecycle rule `expire-old-backups`.

**The resulting worst-case data-loss window is therefore unbounded**: between releases, it is
however long it has been since somebody last ran `backup.sh backup` by hand. A pilot that
deploys monthly and never runs a manual backup can lose up to a month of notes and uploads.
Decide a cadence and put it in an operator's calendar, or add a scheduled backup — that is a
product decision, not something this cost review changes.

## Storage sizing is a trade, not a free win

The 10 GiB data-volume default suits a **new** pilot. It is not risk-free, because
`backup.sh restore-check` needs scratch space **on the same volume**: it downloads the backup
set to `/var/lib/cocurrent-data/restore-check` and extracts the uploads archive there. During
a restore check the data volume holds live data **plus roughly two copies of a backup set**.

Practical guidance for 10 GiB: keep live uploads under about **2.5 GiB**, and alert at
**70% used**. Above that, grow the volume before running a restore check, not during one.
Recovery also consumes **root** disk: the disposable PostgreSQL restores into a Docker named
volume under Docker's data root, and `backup.sh backup` stages its dump through `mktemp` on
`/tmp`. That is a large part of why the root volume stays at 20 GiB.

Growing later is online and costs nothing but the extra GiB — see the procedure in
[README.md](README.md#growing-the-data-volume).

## Cheaper, and what it costs you

`t4g.small` (2 GiB) removes USD 8.18/month. It is **not** the default: the memory profile is
untested, and on a 2 GiB host the kernel, page cache, Docker daemon and SSM agent compete with
the containers. [SMALL-PROFILE.md](SMALL-PROFILE.md) carries the proposed limits and the
measurement that would have to pass first. `t4g.micro` (1 GiB) is not a candidate.

## What was left out, and why

| Not used                  | Would cost            | Instead                                        |
| ------------------------- | --------------------- | ---------------------------------------------- |
| Application Load Balancer | ~18/month + LCU       | Caddy on the instance, one Elastic IP          |
| NAT Gateway               | ~32/month + 0.045/GB  | Public subnet; the host has a routable address |
| RDS `db.t4g.micro`        | ~13/month + storage   | PostgreSQL in the same Compose stack           |
| KMS customer key          | 1/month + per request | SSE-S3 and EBS default encryption              |
| CloudWatch agent / logs   | 0.76/GB ingested      | Bounded `json-file` logs, read over SSM        |

Dropping the Elastic IP saves **nothing**. AWS bills every public IPv4 address at the same
0.005/hr whether it is an Elastic IP or auto-assigned, and whether it is in use or idle.
Running without a public address means the host cannot reach SSM, ECR or S3 without either a
NAT gateway (~32/month) or a set of interface endpoints (~7/month each) — both far worse than
the 3.65 they would save.

## Two cost traps this stack disarms deliberately

**T4g unlimited mode.** `unlimited` is the default for T4g instances and bills surplus CPU
credits by the vCPU-hour with no ceiling — a busy afternoon can add an unbudgeted amount that
only appears on the bill. `CreditSpecification: CPUCredits: standard` in the template
throttles instead of charging.

**A stopped instance still costs.** Stopping saves the USD 16.35 compute line but not the
volumes and not the public IPv4 address: an idle address is billed at the same 0.005/hr.
Stopped with the project intact still costs about **USD 6.62/month** before tax
(IPv4 3.65 + volumes 2.73 + ECR/S3 0.24).

## Budget alerts notify, they do not cap

Nothing in AWS stops spending at a number. A budget sends mail after the fact and the
resources keep running. Create one anyway, because noticing late is better than noticing on
the invoice:

```sh
# Notifies at 80% of USD 50. It does not stop anything.
aws budgets create-budget --profile cocurrent \
  --account-id "$(aws sts get-caller-identity --profile cocurrent --query Account --output text)" \
  --budget '{"BudgetName":"cocurrent-pilot","BudgetLimit":{"Amount":"50","Unit":"USD"},"TimeUnit":"MONTHLY","BudgetType":"COST"}' \
  --notifications-with-subscribers '[{"Notification":{"NotificationType":"ACTUAL","ComparisonOperator":"GREATER_THAN","Threshold":80,"ThresholdType":"PERCENTAGE"},"Subscribers":[{"SubscriptionType":"EMAIL","Address":"YOU@example.com"}]}]'
```

The only hard controls are deleting the stack and, for the retained resources, deleting the
data volume, the ECR repository and the bucket by hand.
