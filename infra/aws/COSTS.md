# What this stack costs

Region **ap-south-1 (Mumbai)**. Prices read on **2026-09-09** from AWS's own
published price lists, not from memory or a blog:

- EC2 on-demand Linux: the pricing calculator's metering map,
  `https://b0.p.awsstatic.com/pricing/2.0/meteredUnitMaps/ec2/USD/current/ec2-ondemand-without-sec-sel/Asia%20Pacific%20(Mumbai)/Linux/index.json`
- EBS gp3 and snapshots: `https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonEC2/current/ap-south-1/index.csv`
- Public IPv4: `.../aws/AmazonVPC/current/ap-south-1/index.csv`
- Data transfer out: `.../aws/AWSDataTransfer/current/ap-south-1/index.csv`
- S3 Standard: `.../aws/AmazonS3/current/ap-south-1/index.csv`
- ECR storage: `.../aws/AmazonECR/current/ap-south-1/index.csv`

Re-check them before provisioning. AWS changes prices, and a number in a
repository is a record of one day.

## Monthly inventory, at 730 hours

| Resource                        | Quantity | Unit price    | USD/month |
| ------------------------------- | -------- | ------------- | --------- |
| EC2 `t4g.medium`, standard mode | 730 hr   | 0.0224 /hr    | 16.35     |
| gp3 root volume                 | 20 GiB   | 0.0912 /GB-mo | 1.82      |
| gp3 data volume                 | 20 GiB   | 0.0912 /GB-mo | 1.82      |
| Elastic IP (in use)             | 730 hr   | 0.005 /hr     | 3.65      |
| ECR image storage               | ~2 GiB   | 0.10 /GB-mo   | 0.20      |
| S3 Standard, backups            | ~5 GiB   | 0.025 /GB-mo  | 0.13      |
| Data transfer out               | ~20 GiB  | 0.1093 /GB    | 2.19      |
| Manual EBS snapshots (optional) | ~20 GiB  | 0.05 /GB-mo   | 1.00      |
| Systems Manager, CloudFormation | —        | no charge     | 0.00      |
| **Subtotal**                    |          |               | **27.16** |
| India GST at 18%                |          |               | 4.89      |
| **Total**                       |          |               | **32.05** |

Against the **USD 50/month** ceiling that leaves about **USD 18** of headroom
for a busier month, a bigger backup set or more transfer.

The transfer line is priced at the full first-tier rate. AWS does give 100 GB of
outbound transfer per month at no charge, but that allowance is deliberately not
subtracted here: budgeting against an allowance means an unnoticed change to it
becomes a budget overrun.

## Cheaper, and what it costs you

`InstanceType=t4g.small` (2 GiB) removes USD 8.18/month, landing at about
**USD 22.40** including tax. It is not the default because the Compose stack
already reserves 1 GiB for PostgreSQL and 512 MiB for the pilot; 2 GiB total
leaves the kernel, Caddy and the page cache fighting over the rest, and the
first symptom is PostgreSQL being killed under load. Use it only if the pilot
turns out to be idle most of the time.

## What was left out, and why

| Not used                  | Would cost            | Instead                                        |
| ------------------------- | --------------------- | ---------------------------------------------- |
| Application Load Balancer | ~18/month + LCU       | Caddy on the instance, one Elastic IP          |
| NAT Gateway               | ~32/month + 0.045/GB  | Public subnet; the host has a routable address |
| RDS `db.t4g.micro`        | ~13/month + storage   | PostgreSQL in the same Compose stack           |
| KMS customer key          | 1/month + per request | SSE-S3 and EBS default encryption              |
| CloudWatch agent / logs   | 0.76/GB ingested      | Bounded `json-file` logs, read over SSM        |

Each of those is the right answer for a production service and the wrong answer
for a single-host pilot with a fixed monthly ceiling.

## Two cost traps this stack disarms deliberately

**T4g unlimited mode.** `unlimited` is the default for T4g instances and bills
surplus CPU credits by the vCPU-hour with no ceiling — a busy afternoon can add
an unbudgeted amount that only appears on the bill. `CreditSpecification:
CPUCredits: standard` in the template throttles instead of charging.

**A stopped instance still costs.** Stopping the instance saves the USD 16.35
compute line but not the volumes and not the Elastic IP: an unattached or idle
public IPv4 address is billed at the same 0.005/hr. Stopping the pilot for a
month saves about USD 16, not about USD 32.

## Budget alerts notify, they do not cap

Nothing in AWS stops spending at a number. A budget sends mail after the fact
and the resources keep running. Create one anyway, because noticing late is
better than noticing on the invoice:

```sh
# Notifies at 80% of USD 50. It does not stop anything.
aws budgets create-budget --profile cocurrent \
  --account-id "$(aws sts get-caller-identity --profile cocurrent --query Account --output text)" \
  --budget '{"BudgetName":"cocurrent-pilot","BudgetLimit":{"Amount":"50","Unit":"USD"},"TimeUnit":"MONTHLY","BudgetType":"COST"}' \
  --notifications-with-subscribers '[{"Notification":{"NotificationType":"ACTUAL","ComparisonOperator":"GREATER_THAN","Threshold":80,"ThresholdType":"PERCENTAGE"},"Subscribers":[{"SubscriptionType":"EMAIL","Address":"YOU@example.com"}]}]'
```

The only hard controls are deleting the stack and, for the retained resources,
deleting the data volume, the ECR repository and the bucket by hand.
