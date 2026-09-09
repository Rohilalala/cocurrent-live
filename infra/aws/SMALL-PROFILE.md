# The t4g.small profile — proposed, not adopted

`t4g.small` (2 GiB) would remove **USD 8.18/month**, taking the realistic total from USD 27.75
to about **USD 18.10**. Both sizes fit the USD 50 ceiling, so this is an optimisation, never a
requirement.

**Status: NOT ADOPTED. `t4g.medium` remains the template default.** Nothing below has been
proven on a 2 GiB host. Adopt it only after the measurement in this document has been run
there and recorded.

## The proposed limits, and why they are only inputs

[`host/compose.small.yaml`](host/compose.small.yaml) sets:

| Service  | Memory limit | Also tuned                                                                         |
| -------- | -----------: | ---------------------------------------------------------------------------------- |
| postgres |      768 MiB | `max_connections=20`, `shared_buffers=128MB`, `work_mem=2MB`, parallel workers off |
| pilot    |      448 MiB | `NODE_OPTIONS=--max-old-space-size=320`                                            |
| caddy    |      128 MiB | —                                                                                  |

These are **limits, not reservations**. Docker does not set the memory aside; it kills the
process when the cgroup is exceeded. 768 + 448 + 128 = 1344 MiB, which leaves roughly 700 MiB
for the kernel, page cache, Docker daemon and SSM agent — all of which live outside every
cgroup and compete for the same 2 GiB.

That is why each service is also configured to _want_ less. A cap with no tuning underneath
is not a sizing plan: PostgreSQL sizes `shared_buffers` and per-connection `work_mem` from its
own settings, and Node sizes its heap from the machine's visible memory, so left alone both
plan for a host that does not exist and discover the ceiling by dying.

CPU credits stay in **standard** mode. `unlimited` bills surplus credits with no cap, and a
2 GiB burstable host under sustained load is exactly where that bill appears. Throttling is
the intended behaviour, so CPU throttling must be measured too, not just memory.

## What has actually been measured

Run on **2026-09-09**, on the laptop, against the real `compose.aws.yaml` stack behind the
real `Caddyfile` over TLS — with the **default t4g.medium limits**, on a Docker VM with
6.2 GiB:

| Metric                          | Result                                           |
| ------------------------------- | ------------------------------------------------ |
| Clients paired                  | 5 / 5                                            |
| Duration                        | 60 s                                             |
| context refresh                 | 585 ok, 0 err, p95 **19 ms**                     |
| note publication                | 20 ok, 0 err, p95 **38 ms**                      |
| bounded upload (64 KiB)         | 20 ok, 0 err, p95 **155 ms**                     |
| login / pair                    | 1 ok / 5 ok, p95 59 ms / 8 ms                    |
| dump taken during traffic       | ok, 0.6 MiB, 272 ms                              |
| **Peak RSS, all containers**    | pilot 108 + postgres 44 + caddy 19 = **170 MiB** |
| Swap used                       | 0 MiB on every container                         |
| OOM kills / unexpected restarts | none                                             |
| Restart with data preserved     | **YES** — notes 20→20, files 20→20               |
| Free disk                       | unchanged                                        |

Reproduce with the stack up (`./infra/aws/local-https-check.sh --keep`):

```sh
NODE_EXTRA_CA_CERTS=~/.cocurrent-aws-check/ca/root.crt \
COCURRENT_LOCAL_DIR=~/.cocurrent-aws-check COCURRENT_REPO_ROOT=$PWD \
node infra/aws/small-load-check.mjs
```

## Why that measurement is not enough

170 MiB against a 2 GiB host looks like a wide margin, and it is genuinely encouraging. It is
not sufficient, for four reasons:

1. **It was not a 2 GiB host.** Container limits on a 6.2 GiB Docker VM do not reproduce
   memory pressure on a real t4g.small. Nothing in that run ever competed for memory.
2. **The database was nearly empty.** The dump was 0.6 MiB. PostgreSQL's footprint grows with
   data and with the page cache it wants; peak RSS on a pilot with months of notes and uploads
   is a different number.
3. **Concurrency was light.** Five clients on a fixed cadence is the intended load, not a
   worst case. `max_connections=20` has not been approached, let alone exceeded.
4. **Host overhead was absent.** The Docker daemon and the SSM agent were outside the
   measurement entirely, and on the real host they are permanent residents of the same 2 GiB.

## The gate that would justify adopting it

Run `infra/aws/small-load-check.mjs` **on the instance** after the tunnel milestone, with
`compose.small.yaml` applied, and record:

- peak RSS per container **and** host-wide `free -m`, with the daemon and SSM agent included;
- OOM kills and restart counts — any single OOM kill fails the gate outright;
- swap in use, if a swapfile is enabled;
- CPU credit balance over the run (`CPUCreditBalance`), to catch throttling as well;
- p95 latency per class, compared against the medium-host numbers above;
- free disk before and after;
- a restart, with row and file counts preserved.

Until that exists, `t4g.medium` stays the default and small-host capacity is **NOT_RUN**.

## Optional: a swapfile

Swap is **insurance against a spike, not evidence of sufficient RAM**. It cannot make 2 GiB
into 4 GiB: a process that swaps steadily is a process that is about to be slow rather than
one that is about to be killed. It is not wired into user data, deliberately — enable it by
hand, on a host you are about to measure.

```sh
# Idempotent: existing swap of any kind is left exactly as it is.
if [ "$(swapon --show --noheadings | wc -l)" -eq 0 ] && [ ! -f /swapfile ]; then
  fallocate -l 1G /swapfile || dd if=/dev/zero of=/swapfile bs=1M count=1024
  chmod 0600 /swapfile          # owner-only: swap holds whatever was in memory
  mkswap /swapfile
  swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi
swapon --show
```

Notes that matter:

- **1 GiB, on the encrypted root volume.** Both EBS volumes are encrypted, so the swapfile
  inherits that; a swapfile on unencrypted storage would write process memory to disk in the
  clear. Its 1 GiB comes out of the root volume's free space and is one more reason that
  volume stays at 20 GiB.
- **Bounded, not unlimited.** Do not set `memory-swap` to `-1` on any container: that grants
  unlimited swap and turns a memory leak into hours of thrashing instead of a fast, visible
  kill. Leave Docker's default, where `memory-swap` unset means swap is capped at the memory
  limit.
- **Do not disable the OOM killer.** `--oom-kill-disable` on a container that reaches its
  limit freezes it instead of killing it, which is strictly worse to operate: the service
  stops answering and nothing restarts it.
- **Verify the effective limits after enabling**, because the cgroup values are what actually
  apply:

```sh
docker inspect <container> --format '{{.HostConfig.Memory}} {{.HostConfig.MemorySwap}}'
docker exec <container> sh -c 'cat /sys/fs/cgroup/memory.max /sys/fs/cgroup/memory.swap.max'
```

Reference: <https://docs.docker.com/engine/containers/resource_constraints/>
