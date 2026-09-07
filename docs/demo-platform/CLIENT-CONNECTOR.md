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
| 5 | `/co-current convert … to JSON` | local drafting + `draft --validate knowledge` | — | locally checked |
| 6 | `/co-current convert to system prompt` | local drafting + `draft` | — | implemented (skill) |
| 7 | `/co-current publish` (note) | `POST /notes` | device (PM/Admin) | implemented |
| 7b | `publish-knowledge` (graph) | `GET /knowledge/full` + `POST /knowledge/import` | device (PM/Admin) | locally checked; **graph publication pending integration** |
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
| Blocking on required-context failure, with recovery text | locally checked; hook exit status verified live, Claude's reaction unverified |
| Unbound workspace non-interference | locally checked |
| Session activity reporting (best effort) | locally checked |
| Session state bound to origin/project/device, mismatch discarded | locally checked |
| `changes` reconciles against the server before reporting | locally checked |
| Draft validation via the shared runtime validator | locally checked |
| Browser opener suppressed (`--no-browser`, `COCURRENT_PILOT_NO_BROWSER=1`) | locally checked |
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

**Cached session state is stamped with its binding.** A Claude session id outlives a re-pairing
or a change of bound workspace, so state carries the origin, project and device it was captured
under. A mismatch is discarded rather than compared: `changes` reports that the recorded state
belongs to a different binding, and the hook simply delivers a full bundle. Comparing across
bindings would report a fabricated delta.

**`changes` re-checks the server before it describes anything cached.** That proves the
credential still authorises the caller (a revoked device is never served cached content as
authorized data) and detects a project that moved since this prompt's delivery. A newer bundle or
role is reported in a separate section; the prompt's own comparison baseline is deliberately left
untouched, because the hook owns that baseline and rewriting it would erase the delta the human
is reading.

**Graph replacement is not note publication.** `publish` sends a note. `publish-knowledge`
replaces the entire graph, and with no `--replace` it validates, prints the replacement impact
including the nodes that would be removed, and sends nothing. The expected-revision check means a
project that moved since the preview is refused with `CONFLICT`, never overwritten.

**Drafts are validated with the project's own validator.** `draft --validate knowledge` runs
`validateKnowledgeImport` from `@cocurrent/contracts` rather than restating its rules. An invalid
draft is still written so it can be corrected, but the exit status is non-zero and the problems
are printed, so nothing can describe an unvalidated or invalid draft as valid.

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

## Human rehearsal — exact commands

The runtime provisioned on 2026-09-07 (see CLIENT-INTEGRATION-EVIDENCE.md) is
already paired and installed. Server origin `http://127.0.0.1:14320`.

If the server is not running, start it with the supported entry point:

```
cd <repo>
export PATH="$HOME/.nvm/versions/node/v24.20.0/bin:$PATH"
COCURRENT_DATABASE_URL=postgresql://pilot:pilot@127.0.0.1:15453/pilot \
COCURRENT_PILOT_ENABLED=1 \
COCURRENT_PILOT_DATA_DIR=$HOME/cocurrent-a3-pilot-data \
COCURRENT_PILOT_WEB_DIR=$PWD/apps/web \
COCURRENT_PILOT_PORT=14320 \
  node apps/server/dist/pilot-serve-cli.js
```

(If the container is stopped: `docker start cc-aditya3-pilot-pg`.)

### Terminal 1 — the backend engineer (PM, taskRole backend)

```
cd ~/cocurrent-a3-workspace
claude
```

Then, inside that session, in order:

```
/co-current help
/co-current context
/co-current publish "<the fact the judge gives you>" --title "Judge fact" --with project
```

For the publish step, if the fact contains characters a shell would mangle, put
it in a file first and let Claude use the file form; the connector reads the
bytes and never retypes them.

### Terminal 2 — the frontend engineer (member, taskRole frontend)

Start this AFTER the publish above, in a separate terminal:

```
cd ~/cocurrent-a3-workspace-frontend
claude
```

```
/co-current context
```

The judge's fact appears here, byte for byte, because it was published to the
whole project. The backend-only requirement `req-refund` does NOT appear — that
is the audience boundary doing its job.

### Back in Terminal 1 — what moved

```
/co-current changes
```

It reads the `sessionKey` from the Cocurrent block already in that session's
context and reports the delta for that session only.

### What to watch for

- The Cocurrent block appears before Claude's first answer in each session,
  without any extra flags on `claude`.
- Terminal 2's first prompt gets a FULL bundle even though Terminal 1 already
  holds the same content — the sessions are independent.
- Nothing in either session prints a credential.

### Optional: prove revocation

Revoke the frontend device (dashboard, or `POST /pilot/v1/devices/<id>/revoke`
from a PM browser session), then send one more prompt in Terminal 2. It is
blocked, with recovery instructions, before Claude answers.

## Older sketch (superseded by the section above)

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

## Still pending

- **integration tested**: nothing. No row above has been run against Aditya 1's server.
- **human-Claude verified**: nothing. No workflow has been driven in a real `claude` session.
- Graph publication in particular is unproven end to end: the impact preview, the
  expected-revision guard and the CONFLICT path are covered only against a loopback fake.

## Last updated

2026-09-07
