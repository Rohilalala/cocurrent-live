# Purpose
Copy-paste onboarding prompts and reference documents for joining an existing Cocurrent project or hosting a new server. Documentation only: no application code, no executable installers, no dependencies.

# Ownership
Additive package. Do not modify pre-existing tracked files from here; a change to the connector, the MCP server, the `/co-current` skill generator, Docker files or migrations is a separate ticket, not an onboarding edit.

# Run / test
`claude plugin validate .` and `claude plugin validate ./plugins/cocurrent-onboarding` from the repository root (add `--strict`).
Isolated end-to-end check: `CLAUDE_CONFIG_DIR=<throwaway> claude plugin marketplace add <this checkout> && claude plugin install cocurrent-onboarding@cocurrent && claude plugin details cocurrent-onboarding`.
Full procedure and the last recorded results: VALIDATION.md.

# Debug
Symptom tables live in TROUBLESHOOTING.md; verified-versus-untested claims live in COMPATIBILITY.md. When a statement here disagrees with `packages/adapters/src/pilot-*.ts`, `apps/server/src/pilot/`, `infra/compose.product.yaml` or `docs/demo-platform/`, the source is right and this directory is stale.

# Landmines
Never put a real project UUID, device id, pairing code, credential, IP address, username or machine-specific path in these files — they are public copy-paste text.
`START-HERE-PROMPT.md` and `plugins/cocurrent-onboarding/skills/setup/SKILL.md` carry the same workflow deliberately: the plugin cache contains only the plugin directory, so the skill cannot reference this one. Change both together.
Do not claim a capability that was not verified for that client, and do not count a connector smoke pass as a native-client session test.

# Last updated
2026-09-08
