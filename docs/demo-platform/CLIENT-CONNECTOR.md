# Cocurrent local connector (Aditya 3)

The local half of the pilot: device pairing, per-prompt context delivery into an ordinary
`claude` session, and the `/co-current` command surface.

Built against the frozen contract at `45ad094`. Owner: Aditya 3.

## What the employee does

Once, per workspace:

```
cocurrent-pilot pair --project <projectId> --origin http://127.0.0.1:14317
cocurrent-pilot install
```

Then, forever after:

```
cd <their project>
claude
```

No `--mcp-config`, no `--plugin-dir`, no wrapper around the `claude` executable.

## Command matrix

Status vocabulary:

- **implemented** — code exists and compiles.
- **locally checked** — proven by an automated test against a loopback server or pure function.
- **integration tested** — proven against Aditya 1's running server. **Nothing is here yet:** the
  contract compiles, which is not the same as the endpoints existing.
- **human-Claude verified** — a person drove it in a real `claude` session. Nothing is here yet.

| # | Workflow | Route(s) | Auth | Status |
|---|---|---|---|---|
| 1 | `/co-current help` | — | — | locally checked |
| 2 | `/co-current status` | `GET /device/me` | device | implemented |
| 3 | `/co-current context` | `GET /context/current` | device | locally checked |
| 4 | `/co-current changes` | `GET /context/current` + session state | device | locally checked |
| 5 | `/co-current convert … to JSON` | local drafting + `draft` | — | implemented (skill) |
| 6 | `/co-current convert to system prompt` | local drafting + `draft` | — | implemented (skill) |
| 7 | `/co-current publish` | `POST /notes` | device (PM/Admin) | implemented |
| 8 | `/co-current files` | `GET /files` | device | implemented |
| 9 | `/co-current upload @file` | `POST /files` raw bytes | device | locally checked (validation) |
| 10 | `/co-current share <f> with <aud>` | `POST /files/:id/share` | device (PM/Admin) | implemented |
| 11 | `/co-current explain <req>` | `GET /context/current` | device | implemented (skill) |
| 12 | `/co-current propose "…"` | `POST /proposals` | device | implemented |
| 13 | `/co-current check @f against project` | local reasoning | — | implemented (skill) |
| 14 | `/co-current handoff to <role>` | local drafting + `draft` | — | implemented (skill) |

Hooks and setup:

| Capability | Status |
|---|---|
| Device pairing, expiry, single-issue credential | locally checked |
| Owner-only credential storage, symlink and mode refusal | locally checked |
| SessionStart full delivery (new and resumed) | locally checked |
| UserPromptSubmit refresh, per-session hash state | locally checked |
| Blocking on required-context failure, with recovery text | locally checked |
| Unbound workspace non-interference | locally checked |
| Session activity reporting (best effort) | locally checked |
| Workspace-scoped idempotent install, preserving existing config | locally checked |

### Not available from a device credential

Browser-only by contract §12.2. The skill reports these as unavailable rather than pretending:

- proposal review and proposal publication (the human review transition is a browser act)
- another member's context preview
- the project activity feed and the cross-session activity list

## Design decisions worth knowing

**`/co-current` is a project skill, not a plugin.** A plugin namespaces its skills as
`/<plugin>:<skill>`, which is not the requested command root. A skill at
`<workspace>/.claude/skills/co-current/SKILL.md` gives the bare `/co-current`. Verified against
the installed client (2.1.263), whose personal skills appear unqualified and whose plugin skills
appear qualified. `disable-model-invocation: true` keeps it a deliberate human command.

**Installation is workspace-scoped.** Hooks go in `<workspace>/.claude/settings.local.json`, the
skill in `<workspace>/.claude/skills/`, the MCP server in `<workspace>/.mcp.json`. The user's
global configuration is never rewritten, and Claude started in any other directory is completely
unaffected. Existing entries in those files are preserved and a timestamped backup is written.

**Session identity comes from the hook, not from a file scan.** Claude Code 2.1.263 exports no
session id to an MCP server, so a command cannot learn it directly. The `UserPromptSubmit` hook
does receive it, so it publishes the derived `sessionKey` into the injected context block, and
`changes` takes that key as an explicit argument. There is deliberately no "most recent session"
fallback: another session's baseline would produce a confidently wrong delta.

**`changes` keeps identities and digests, never bodies.** A removed item is reported as
`<kind> item no longer in this member's authorized context`. Nothing a member may no longer read
can be re-emitted from local state, and a revocation is re-checked against the server before any
comparison is described.

**Exact bytes never pass through the model.** `publish --body-file` and `upload <path>` read
bytes from disk and send them unchanged. The CLI then prints what the *server stored*, so
fidelity is evidenced by the server's own record rather than by the model having repeated the
text.

## Honest limits

- The hook refreshes context **before a new prompt**. It cannot interrupt a response already
  running: a role change or a revocation takes effect on the next prompt, not the current one.
- Injecting context proves the connector **prepared** it. It is not evidence that the model read,
  understood or followed it. `context.prepared` means exactly that and nothing more.
- Revoking a role does **not** erase what is already in a conversation's history.
- `recentActivity` describes when the server last received an event. It is never a claim that a
  Claude process is running; a paused laptop and a closed session are indistinguishable.
- `SessionEnd` is best effort. An abrupt termination never reaches it, so absence of
  `session.ended` must not be read as "still online".
- Pilot publication is not verification approval, and a pilot knowledge graph is not the approved
  verification graph.

## Smoke check for Aditya 1

Invokes no model:

```
cocurrent-pilot smoke --workspace <bound workspace>
```

It runs status, fetches a full bundle, re-fetches with the returned hash to prove the unchanged
path, and validates the hook's stdout as JSON. It prints `RESULT: PASS` or `RESULT: FAIL`.

## Human rehearsal (after the server is up)

1. `cocurrent-pilot pair --project <id>` on each laptop; a member approves each in the dashboard.
2. `cocurrent-pilot install` in each bound workspace.
3. `cocurrent-pilot smoke` on each — expect `RESULT: PASS`.
4. `cd <workspace> && claude`. Ask anything; the Cocurrent block appears before the answer.
5. In the dashboard, publish a note to one role. On the *other* laptop, send another prompt: the
   note appears for the addressed role and not for the other.
6. `/co-current status`, `/co-current context`, `/co-current changes` in the running session.
7. Revoke the device in the dashboard. The next prompt in that session is blocked with recovery
   instructions.

Step 5 onward requires Aditya 1's server to be running; none of it is proven yet.

## Run / test

```
pnpm --filter @cocurrent/adapters build
pnpm --filter @cocurrent/adapters test
```

Node 24.20.0 (the repo pins `>=24.20.0 <25`; Node 26 is refused by pnpm).

## Last updated

2026-09-07
