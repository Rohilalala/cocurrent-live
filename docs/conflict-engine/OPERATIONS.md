# Live conflict engine — operations

Status: Proposed 2026-10-06, and none of the variables, metrics or alerts below exists. Slice 1 has one setting, `COCURRENT_COMPARE_SOCKET` (docs/CONFIGURATION.md).

## Configuration

Environment variables only, like the rest of the server (nothing reads `.env`).

| Variable | Default | Meaning |
|---|---|---|
| `COCURRENT_CONFLICTS_ENABLED` | `false` | Master switch. Off: no analyses, rooms report `conflict.unavailable` with reason `disabled` |
| `COCURRENT_CONFLICTS_WORKERS` | `1` | Fast-lane worker processes |
| `COCURRENT_CONFLICTS_CPU` / `_MEMORY_BYTES` | `1` / `1073741824` | Container caps for the fast lane |
| `COCURRENT_CONFLICTS_ANALYSIS_TIMEOUT_MS` | `20000` | Per-analysis cap; over → `coverage: partial` |
| `COCURRENT_CONFLICTS_AFFECTED_FILE_CAP` | `2000` | L2 affected-set cap |
| `COCURRENT_CONFLICTS_TESTS` | `false` | Enables L3 related tests |
| `COCURRENT_CONFLICTS_MAX_DELIVERED` | `5` | Findings rendered per delivery |

Per-room disable: a lead-only room setting, recorded as an event.

## Metrics

| Metric | Type | Use |
|---|---|---|
| `conflicts_analysis_seconds{layer}` | histogram | Latency budgets CE-N01/N02 |
| `conflicts_queue_depth` | gauge | Backpressure |
| `conflicts_analyses_total{state}` | counter | Failures, cancellations, `setup_required` |
| `conflicts_findings_total{kind,state}` | counter | Volume and churn |
| `conflicts_delivery_lag_seconds` | histogram | Finding stored → delivered to session |
| `conflicts_language_service_bytes` | gauge | Memory growth (CE-K05) |
| `conflicts_partial_coverage_total` | counter | Cap hits |

## Alerts

| Alert | Condition | Action |
|---|---|---|
| Engine failing | `analyses_total{state="failed"}` > 20% over 15 min | Check logs; disable per deployment if needed; verification unaffected |
| Engine slow | L2 p95 > 10 s over 30 min | Check affected-set sizes and memory; lower cap or recycle service |
| Verification impacted | Approved-profile queue time +10% vs baseline with engine on | Reduce fast-lane CPU or disable L3 |
| Memory growth | Language service > 1 GiB per room | Recycle service at next epoch; investigate |

## Runbook

- **Disable quickly:** set `COCURRENT_CONFLICTS_ENABLED=false` and restart, or disable the room. Admission, verification and delivery of other events continue.
- **Finding looks wrong:** fetch it by ID, re-run the library CLI on the same snapshots (`cocurrent-conflicts analyze`) in a private environment, compare; record as a defect with the snapshot identities. Never edit finding rows.
- **`setup_required` everywhere:** the baseline image does not match the lockfile digest; rebuild the engine image for the new lockfile through the normal reviewed image process.
- **Partner complains of noise:** collect labels, check precision by kind, consider disabling `same_symbol_edit` delivery for that room while keeping it stored.

## Data and retention

Findings and analyses contain paths, symbol names, diagnostic text and ≤ 3-line excerpts. They follow the room event retention policy and the deployment's backup policy; deletion of a room deletes its findings. They are included in the data inventory (CC-021) as "derived source metadata".

## Rollout

1. Fixture and internal dogfood room with the engine on.
2. One design-partner room, findings delivered, labels collected.
3. Enable per deployment by default only after E3 precision and the ADR-CE-06/07 decisions.
