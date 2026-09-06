# Return to coordinator

Begin with agent ID, ticket and status. State what changed, why and what is verified. Then include exact base/head SHA, branch, changed paths, test commands/exits and evidence references. Separate implementation HEAD from a later metadata-only report commit if necessary.

List blockers, contract-change requests, unrun checks, remaining acceptance items and the next action. Include source transport: authorized branch ref or Git bundle file available to the human. Text pasted into chat is not source transport.

Attach a JSON object conforming to specs/agent-report.schema.json and save it under your own coordination/reports/<id>/TICKET-sequence.json. Use the companion .md for readable explanation. Do not fabricate a SHA, exit code, test output or approval. Examples under specs/examples are not your report.
