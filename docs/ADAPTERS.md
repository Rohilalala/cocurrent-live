# Native adapters and MCP

Satyam owns packages/adapters. All reasoning stays in the user's existing interactive Claude Code/Codex CLI session. Adapter skills interpret human commands, obtain structured records through MCP, submit explicit intent and load server-rendered context. The MCP bridge is a local stdio process using the selected stable SDK v2. All diagnostics go to stderr; stdout is protocol-only.

## Local boundary
Each bridge knows its worktree binding through an explicit configured path, never a process-wide shared CWD assumption. It communicates with that worktree's companion via a Unix domain socket with owner-only permissions on macOS/Linux. The companion performs authenticated server requests and owns its local cache. The bridge cannot read other agents' local DBs or share native credentials. Socket identity includes project/device/worktree session, and the bridge verifies the peer binding before calls.

Tool names and args come from specs/commands.json. Do not expose execute_shell, arbitrary URL fetch, approved=true or unbounded source-read tools. The runtime must reject unknown operation names and validate both requests and responses. MCP resources can expose record/context views; command behavior remains tool-driven and explicit. Server events do not automatically become model instructions just because the SDK supports notifications.

## Delivery tiers
Mandatory: explicit command invocation loads fresh context before first edit; context/status fetch real current data; both clients support the same logical workflow. Target: native UserPromptSubmit/SessionStart or other verified hooks refresh relevant context at supported boundaries. Background integration may run while the native agent is reasoning; pending findings are delivered only when a documented hook/tool result boundary permits it. No promise of interrupting an arbitrary long-running shell command.

Hook handlers must be bounded, redact output and fail visibly. They never stop a prompt or a tool (every path exits 0), add nothing to the conversation while nothing is new, and say in one line when a session stops being protected and when it is protected again, once each per session (product owner, 2026-12-29). An unavailable companion must not freeze unrelated native operations indefinitely; return a concise coordination-unavailable state and preserve the native host's permission model. Human decides whether to continue outside coordinated mode. The adapter cannot label that continuation verified.

## CAP-01 real proof
Record client version, OS, exact installation configuration structure, explicit command path, tool enumeration/call, form-confirmation support, context insertion event and latency, disconnected behavior, and whether hook auto-responses can defeat approval intent. Use synthetic source without credentials. A fake MCP client is useful for unit tests but cannot satisfy real Claude/Codex capability evidence. If a client is unavailable, report NOT_TESTED and request the user's test output; do not infer support from documentation.

## Acceptance
Run the same define fixture through both hosts; confirm mandatory contract text is visible before an edit. Change an approved contract revision in the fixture, then show refreshed context at the next supported boundary. Test SDK stdout purity, invalid args, host disconnect, prompt-injection strings as data, and two simultaneous worktree sessions on the same machine. Plugin packaging is implementation work; this foundation is not installed into either native client.
