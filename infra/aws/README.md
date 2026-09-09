# The Cocurrent pilot on AWS

One EC2 host in **ap-south-1 (Mumbai)** running the existing Docker Compose product behind
Caddy, with PostgreSQL and uploaded bytes on an encrypted EBS volume that outlives the
instance, private S3 backups, and Systems Manager instead of SSH.

Priced inventory: [COSTS.md](COSTS.md). Budget ceiling USD 50/month. The default
configuration comes to about **USD 27.75/month including GST** on realistic transfer, and
**USD 33.56** on a conservative estimate that assumes the account's shared transfer allowance
is already spent. No credit or free-tier eligibility is assumed anywhere.

This is a **single-host pilot**. Every redeploy has downtime and there is no failover. It is
not high availability and must not be described as one.

## What is here

| File                    | What it is                                                                  |
| ----------------------- | --------------------------------------------------------------------------- |
| `pilot-stack.yaml`      | CloudFormation: VPC, one instance, EBS, ECR, private S3, IAM, Elastic IP    |
| `deploy.sh`             | Operator side: build, push, bundle, release, tunnel. Run from the repo root |
| `host/bootstrap.sh`     | Host side: deploy, rollback, status. Runs as root over SSM                  |
| `host/backup.sh`        | Host side: backup, list, **restore-check** into separate storage            |
| `host/compose.aws.yaml` | The stack as it runs on the host                                            |
| `host/Caddyfile`        | TLS termination and the only public entry point                             |
| `local-https-check.sh`  | The whole HTTPS path exercised on a laptop, no AWS involved                 |
| `small-load-check.mjs`  | Capacity measurement: 5 paired clients, notes, uploads, backup, restart     |
| `SMALL-PROFILE.md`      | The proposed t4g.small profile. NOT adopted; carries the gate it must pass  |

`apps/runner` — the approved-verification runner — is **not deployed by any of this**. No
Docker socket is mounted into any container. The host runs the pilot API, its database and
the proxy, and nothing else.

## Before you start

```sh
aws --version                       # 2.36.30 or newer
docker buildx version               # the image is linux/arm64; the instance is Graviton
session-manager-plugin --version    # required for `deploy.sh tunnel`
```

The **Session Manager plugin** is a separate install from the AWS CLI. Without it
`aws ssm start-session` fails with `SessionManagerPlugin is not found`:

```sh
# macOS
curl -o /tmp/sessionmanager-bundle.zip \
  "https://s3.amazonaws.com/session-manager-downloads/plugin/latest/mac_arm64/sessionmanager-bundle.zip"
unzip -q /tmp/sessionmanager-bundle.zip -d /tmp && sudo /tmp/sessionmanager-bundle/install \
  -i /usr/local/sessionmanagerplugin -b /usr/local/bin/session-manager-plugin
```

### Access, per person

Each teammate gets **their own IAM principal**. AWS credentials are never shared, never
pasted into a chat, and never committed. Do not create the stack as the account root: root
cannot be scoped, cannot be revoked without changing the account password, and leaves an
audit trail that names nobody. `deploy.sh preflight` warns when it sees root.

A teammate who only needs to reach the running pilot through the tunnel needs exactly:

- `ssm:StartSession` on the instance, with `ssm:SessionDocumentAccessCheck` true, restricted
  to the `AWS-StartPortForwardingSession` document;
- `ssm:TerminateSession` and `ssm:ResumeSession` on their own sessions
  (`arn:aws:ssm:*:*:session/${aws:username}-*`);
- `ec2:DescribeInstances` and `cloudformation:DescribeStacks` to resolve the instance id.

That grants a forwarded port and nothing else: no shell, no deploy, no bucket, no parameter.
Revoking it is deleting the policy attachment — the credential the connector holds is
separate and is revoked in the pilot's own dashboard.

Deploying additionally needs ECR push, `s3:PutObject` on the bundle prefix, and
`ssm:SendCommand`. Keep that on the people who deploy.

## 1. Create the stack

Read [COSTS.md](COSTS.md) first and re-check the prices; a number in a repository is a
record of one day. Then, once, by hand:

```sh
aws cloudformation deploy --profile cocurrent --region ap-south-1 \
  --stack-name cocurrent-pilot --capabilities CAPABILITY_IAM \
  --template-file infra/aws/pilot-stack.yaml
```

Note the absent `DomainName`. That is deliberate: with no domain, Caddy is not started and
ports 80/443 stay **closed in the security group**. The host answers nothing from the
internet, which is the right posture until there is a name to put on a certificate.

```sh
./infra/aws/deploy.sh preflight     # identity, region, instance, ECR, bucket, source SHA
```

## 2. Ship a release

The image is pinned by digest end to end. `deploy.sh` refuses to build from a dirty tree, and
`bootstrap.sh` refuses any reference that is not `<repository>@sha256:<64 hex>`, so "what is
running" always has an answer someone else can check out.

```sh
git commit ...                      # a deployable image comes from a committed tree
./infra/aws/deploy.sh release       # build+push, upload the bundle, deploy, wait, report
```

`release` waits for the SSM command and prints its output. A deploy that fails to become
healthy rolls itself back to the previous bundle and its digest, and says so.

```sh
./infra/aws/deploy.sh run status    # release.env, containers, running image digests
./infra/aws/deploy.sh run rollback  # back to the previous release, deliberately
```

The database password is generated **on the host** on first deploy, stored in SSM Parameter
Store as a SecureString readable only by the instance role, and written 0600 to
`/opt/cocurrent/secrets/`. No human handles it, it never crosses a laptop, and it is not in
the image, the bundle, `docker inspect`, or any log.

## 3. The private milestone: no domain, no open port

With the stack up and a release deployed, the pilot is reachable only through an SSM port
forward:

```sh
./infra/aws/deploy.sh tunnel        # 127.0.0.1:14317 -> the pilot on the instance
```

Leave it running, and in another terminal:

```sh
node packages/adapters/dist/pilot-cli.js pair --project <id> --origin http://127.0.0.1:14317
```

The connector's literal-loopback rule is satisfied unchanged — the forward really is
loopback on this machine. This exercises pairing, context, upload and download against the
real AWS host before any HTTPS work is finished, and without opening a port to anyone.

Create the first administrator the same way the local check does — through the entrypoint,
because `compose exec` bypasses it:

```sh
aws ssm start-session --profile cocurrent --region ap-south-1 --target <instance-id>
sudo docker compose --project-directory /opt/cocurrent/current \
  --env-file /opt/cocurrent/stack.env --env-file /opt/cocurrent/current/release.env \
  -f /opt/cocurrent/current/compose.aws.yaml \
  exec pilot /usr/local/bin/cocurrent-entrypoint node apps/server/dist/pilot-bootstrap-cli.js
```

## 4. The public milestone: a domain and real TLS

1. Point an **A record** at the stack's `PublicIp` output and let it propagate. ACME
   validates over port 80 from anywhere, so the record must resolve first.
2. Update the stack with the name. This is what opens 80/443 and starts Caddy:

```sh
aws cloudformation deploy --profile cocurrent --region ap-south-1 \
  --stack-name cocurrent-pilot --capabilities CAPABILITY_IAM \
  --template-file infra/aws/pilot-stack.yaml \
  --parameter-overrides DomainName=pilot.example.com AcmeEmail=you@example.com
```

3. Redeploy so the host picks up the new `stack.env`: `./infra/aws/deploy.sh release`.
4. Pair over the public name: `--origin https://pilot.example.com`.

Narrow `AllowedHttpsCidr` afterwards if the team has fixed addresses. It defaults to the
whole internet because Let's Encrypt has to reach port 80 to issue at all.

## 5. Backups, and proving one restores

```sh
./infra/aws/deploy.sh backup backup nightly     # dump + uploaded bytes -> private S3
./infra/aws/deploy.sh backup list
./infra/aws/deploy.sh backup restore-check      # the one that actually proves something
```

`restore-check` downloads a set, verifies its checksums, brings up a **disposable** database
on its own volume with no network, restores into it, and then recomputes the sha256 of every
restored file and compares it against the digest recorded in `pilot_files`. It reports
`checked / missing / mismatched` and fails if anything is missing or wrong. The live volumes
are never written, and the disposable container and volume are destroyed on every exit path.

A dump that merely completed is not evidence that anything can be read back, which is why
that is not what this reports.

### How often backups actually run

**Nothing schedules one.** There is no cron job, systemd timer or EventBridge rule in this
stack. Two things happen without you:

- `bootstrap.sh deploy` takes a **pre-upgrade backup before every release** and refuses to
  deploy if it fails.
- The S3 lifecycle rule expires backup sets after **30 days**.

Everything else is manual. **The worst-case data-loss window is therefore however long it has
been since somebody last ran `backup.sh backup`** — potentially since the last release. Put a
cadence in an operator's calendar, or add a scheduled backup. Decide it deliberately; the
default is not "nightly", it is "never".

### Growing the data volume

The 10 GiB default suits a new pilot and trades headroom for cost. `restore-check` needs
scratch on this same volume — it downloads the backup set to
`/var/lib/cocurrent-data/restore-check` and extracts the uploads archive there — so during a
restore the volume holds live data **plus roughly two copies of a backup set**.

**Alert at 70% used**, and grow before running a restore check rather than during one:

```sh
df -h /var/lib/cocurrent-data          # on the host, over SSM
```

Growing is online and needs **two** steps. Resizing the EBS volume alone changes nothing the
filesystem can see:

```sh
# 1. Grow the volume (AWS side). Takes effect while the instance keeps running.
aws ec2 modify-volume --profile cocurrent --region ap-south-1 \
  --volume-id <DataVolumeId> --size 20
aws ec2 describe-volumes-modifications --profile cocurrent --region ap-south-1 \
  --volume-id <DataVolumeId> --query 'VolumesModifications[0].[ModificationState,Progress]'

# 2. Grow the filesystem (host side, over SSM). The data volume is formatted xfs
#    and mounted whole, with no partition table, so there is no growpart step.
sudo xfs_growfs /var/lib/cocurrent-data
df -h /var/lib/cocurrent-data
```

Wait for the modification state to reach `optimizing` or `completed` before step 2. A volume
can only be modified again after a cooldown, and it can grow but **never shrink** — so
increase in deliberate steps. Never point a smaller `DataVolumeSizeGiB` at a stack whose
volume already holds data: the volume is retained and the parameter will not shrink it.

- <https://docs.aws.amazon.com/ebs/latest/userguide/ebs-modify-volume.html>
- <https://docs.aws.amazon.com/ebs/latest/userguide/recognize-expanded-volume-linux.html>

### Onboarding more than a few devices at once

`POST /device-pairings/approve` and `/preview` share one throttle bucket,
`pairing-code:<sessionId>`: **10 attempts per 300 seconds, then a 300-second lockout**. Both
routes consume it, so previewing before approving costs two attempts per device. One admin
session can therefore approve roughly **five devices per five minutes** before locking itself
out, and a device whose approval is refused sits waiting until its pairing code expires.

Pace a team onboarding, or approve from more than one admin session. The bucket is keyed on
the session, not the address, so signing in again gives a fresh budget.

## Verifying the HTTPS path without AWS

```sh
corepack pnpm --filter "@cocurrent/adapters..." --sequential build
./infra/aws/local-https-check.sh          # --keep to leave it up, --down to stop it
```

This brings up **the real `host/compose.aws.yaml` behind the real `host/Caddyfile`** on
`pilot.localtest.me` (a public name whose A record is 127.0.0.1), over real TLS from Caddy's
own CA, and drives the real connector through pairing, context, upload and download. Nothing
disables certificate validation; the CA is trusted for that one process through
`NODE_EXTRA_CA_CERTS`.

What it does not prove: a real browser, a Let's Encrypt certificate, a second laptop, or
anything at all about AWS.

## Deliberately not here

| Not used                  | Would cost    | Instead                                 |
| ------------------------- | ------------- | --------------------------------------- |
| Application Load Balancer | ~USD 18/month | Caddy on the instance, one Elastic IP   |
| NAT Gateway               | ~USD 32/month | Public subnet, routable address         |
| RDS                       | ~USD 13/month | PostgreSQL in the same Compose stack    |
| KMS customer key          | USD 1/month   | SSE-S3 and EBS default encryption       |
| CloudWatch agent          | USD 0.76/GB   | Bounded `json-file` logs, read over SSM |

Deleting the stack **retains** the data volume, the ECR repository and the S3 bucket on
purpose. They are deleted by hand, deliberately, or never.
