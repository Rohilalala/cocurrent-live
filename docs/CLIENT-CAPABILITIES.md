# Capability release matrix

All cells below start NOT_TESTED. Documentation establishes possible mechanisms, not evidence for the installed hosts. Satyam supplies versioned evidence in CAP-01; coordinator accepts the matrix before dependent promises ship.

| Capability                               | Claude Code macOS/Linux | Codex CLI macOS/Linux | Required                              |
| ---------------------------------------- | ----------------------- | --------------------- | ------------------------------------- |
| Explicit native command/skill invocation | NOT_TESTED              | NOT_TESTED            | Yes                                   |
| Local stdio MCP tool invocation          | NOT_TESTED              | NOT_TESTED            | Yes                                   |
| Fresh context before first edit          | NOT_TESTED              | NOT_TESTED            | Yes                                   |
| Event refresh at supported hook boundary | NOT_TESTED              | NOT_TESTED            | Yes for live native delivery claim    |
| Exact-digest native human approval       | NOT_TESTED              | NOT_TESTED            | Required for lead role on that client |
| Safe failure on disconnect               | NOT_TESTED              | NOT_TESTED            | Yes                                   |
| Two isolated worktree sessions           | NOT_TESTED              | NOT_TESTED            | Yes                                   |

Members may use a client even if lead approval is proven only on the other, but that limitation requires an explicit human-approved pilot scope adjustment and must appear in onboarding. Do not silently downgrade the agreed workflow. Elicitation alone does not establish that a human, rather than a configured auto-response hook, approved. Document trusted-local policy and actual behavior.

Evidence records must include exact command, redacted config shape, observed output, exit status, host version, timestamp and source fixture revision. Never include session tokens, native auth files or transcripts containing unrelated source. Web source links belong in SOURCE-AUDIT.md; observed client behavior belongs here and in per-agent reports.
