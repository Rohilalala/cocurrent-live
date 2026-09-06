# Final output to paste back

Start with your agent label and ticket. Give a short outcome and limitations, then a JSON block labeled COORDINATOR_REPORT.
Use [the report schema](../../specs/agent-report.schema.json) and [synthetic example](../../specs/examples/agent-report.json).
The example is deliberately NEEDS_DISPATCH with no commits/tests. Replace every field with your actual evidence; never copy its time or status as a real result.

Save identical JSON in coordination/reports using agentId-ticketId-aAttempt.json. Generate current UTC time; do not infer it. Include the actual baseline/head SHA and transfer source artifacts if the coordinator cannot access your filesystem.
READY_FOR_REVIEW requires coherent committed work, required checks, and no hidden acceptance blocker. A quota interruption uses PAUSED_LIMIT with checkpoint and uncommitted paths.
