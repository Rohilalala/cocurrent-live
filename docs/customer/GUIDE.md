# Cocurrent customer guide

> **Draft — not yet validated by an independent user (CC-020/CC-033).** Nobody outside the
> team has followed this guide end to end. Until a partner has, treat every step as the
> authors' reading of the source, not as a proven procedure.

This guide is for an engineer joining a Cocurrent project that someone else already runs. It
describes the `uat` branch at `94ae486`. Where an open pull request will change what you see, a
short note says so; see also [Changes pending in open PRs](#changes-pending-in-open-prs).

Running the server is a separate job: [../../onboarding/HOST-SERVER-PROMPT.md](../../onboarding/HOST-SERVER-PROMPT.md)
and [../demo-platform/RUNBOOK.md](../demo-platform/RUNBOOK.md).

## What Cocurrent does, and does not do

- It gives your own Claude Code or Codex session the part of your project's **approved context**
  that your role may see, before the model answers.
- It lets several sessions work in one **room**: each declares the work it intends, the server
  refuses overlapping claims, and work can be **handed off** between people.
- It is meant to check everyone's **saved work combined** before a pull request. That part is
  **not available on a production server yet** (see [Known limitations](#known-limitations)).
- It never calls a model and holds no model credential. Your session, your account, your cost.
- Approval is always a human act in the browser dashboard. No tool, command or device can approve.

People you will meet in the dashboard: a **company admin** (manages people and projects), a
project's **PMs**, **engineers** and **viewers**, and one **approver** per project (a PM or
engineer the admin appoints). Rooms are opened by PMs by default; PMs and engineers may join;
viewers never join. A project can change who creates and joins rooms in its settings.

## Supported platforms and clients

| | State on `uat` |
|---|---|
| macOS (Apple silicon) | Every recorded run so far was on macOS. This is the only platform with evidence. |
| Linux | Expected to work (the connector is plain Node and uses `xdg-open` for the browser), **not tested**. |
| Windows, native or WSL | **Not supported** for the client side. Not tested. |
| Node.js | **24.20.0** exactly. The repository enforces `>=24.20.0 <25` with `engine-strict=true`. |
| pnpm | 10.11.0, through `corepack`. |
| Git | Required. |

| Client | Version with recorded runs | What was established |
|---|---|---|
| Claude Code | 2.1.280 | Joining a room, approved context before the first edit, and a teammate's message arriving mid-turn (through the `PreToolUse` hook). Sessions were driven by the team's coordinator, not by an independent user. |
| Codex CLI | 0.155.1 | Joining and approved context through tool results. Mid-turn delivery through hooks only from a **standalone clone** with its hooks trusted. |
| OpenCode | — | MCP configuration only; no automatic delivery. Not covered further here. |

Other versions of either client are **unqualified**: they may work, but nobody has checked.

## Quick start: one command (from a release)

> No release is published yet. Until one is, use the checkout steps below. The release address
> comes from whoever runs your project.

If your repository has a `.cocurrent.json`, run this in your clone:

```bash
curl -fsSL <release address>/install.sh | COCURRENT_RELEASE_URL=<release address> sh
```

It needs `git`, `curl` and `tar` (macOS or Linux), brings its own Node, installs under
`~/.cocurrent` without sudo, and then runs `cocurrent join`. A downloaded `install.sh` works the
same way (`sh install.sh`).

`join` shows the server, the project and what is sent, lists the client settings it will add to,
and asks **at your terminal** (a server new to this computer must be typed by name). Then approve
the code in the dashboard. Nothing contacts the server before your yes.

The settings file holds three things and nothing else:

```json
{"version":1,"server":"https://cocurrent.example.com","project":"<project uuid>"}
```

A file that later names another server is not followed: your folder stays with the one you
accepted until you run `join` again. `cocurrent uninstall` puts your client settings back.

Still by hand in this version: ask your agent to join the room, and run `cocurrent companion`.
A linked worktree shares the connection but its saved files are not watched yet.

In Claude Code, a project whose settings say `"disableAllHooks": true` switches off **every**
hook, yours included, so Cocurrent cannot speak there. `join` and `status` say so.

## Before you start

Ask the person running the project for these. Do not guess any of them.

1. **The project UUID.**
2. **How to reach the server**: a port on your own machine (`http://127.0.0.1:<port>`), or an
   SSH host, user and port to forward from.
3. **Your dashboard account.** A company admin creates it and adds you to the project. Nothing
   about accounts, roles or membership is self-service.
4. **The room** you will work in, if you are joining one, as a `ws.<uuid>` id.

## Install the connector

Use a dedicated checkout that no agent worktree will move or delete.

```bash
git clone https://github.com/Rohilalala/cocurrent-live.git ~/.cocurrent/connector
cd ~/.cocurrent/connector
git rev-parse HEAD                       # write this down: it is the version you run

export PATH="$HOME/.nvm/versions/node/v24.20.0/bin:$PATH"   # or your version manager's equivalent
node --version                           # must print v24.20.0

corepack pnpm install --frozen-lockfile
corepack pnpm --filter @cocurrent/contracts build
corepack pnpm --filter @cocurrent/adapters build

CLI="$HOME/.cocurrent/connector/packages/adapters/dist/pilot-cli.js"
node "$CLI" help
```

`node "$CLI" help` prints every command. There is no globally installed `cocurrent-pilot`
binary; messages that say `cocurrent-pilot <command>` mean `node "$CLI" <command>`. Quote every
path: spaces are common.

**Claude Code shortcut.** The onboarding plugin walks the same steps and adds a doctor skill. It
installs nothing on its own:

```
/plugin marketplace add Rohilalala/cocurrent-live
/plugin install cocurrent-onboarding@cocurrent
/cocurrent-onboarding:setup
```

## Reach the server

The connector accepts `https://<host>` to any server, and plain `http` only to a **literal
loopback address**: `http://127.0.0.1:<port>` or `http://[::1]:<port>` (`localhost` is refused on
purpose). A certificate your computer does not trust is refused, and plain `http` is refused
while a proxy is switched on for Node. Behind a tunnel, or on your own computer:

```bash
ssh -N -L 127.0.0.1:4325:127.0.0.1:4325 <user>@<host>       # keep it running
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:4325/healthz    # expect 200
curl -sS http://127.0.0.1:4325/pilot/v1/auth/me                            # expect a 401 UNAUTHENTICATED envelope
```

That 401 is a pass: it proves the product API is mounted. A 404 means the operator has not
enabled it (`COCURRENT_PILOT_ENABLED=1`). Always pass `--origin`: the connector's built-in default
(`http://127.0.0.1:14317`) is not the server's default port.

## Pair your workspace

One pairing per workspace directory. From the directory you will start your client in:

```bash
cd "<your workspace>"
COCURRENT_PILOT_NO_BROWSER=1 node "$CLI" pair --project <project-uuid> --origin http://127.0.0.1:4325
```

It prints a code and waits:

```
  Enter this code in the dashboard:   XXXX-XXXX
  Verification page:                  http://127.0.0.1:4325/devices/pair
  ...
  A project member must approve this device in the browser.
  Waiting for approval...
```

The code expires after 10 minutes. Leave the command running.

**Approve it yourself, signed in as yourself.** The device acts as whoever approves it: if a
colleague approves your code, your sessions run as them. Approval needs a dashboard account
that is a member of the project.

**Approve it in the dashboard.** Open the verification page the command printed (or **Devices**,
then **Pair a device**), sign in, and type the code. **Check code** shows the device name, project
and company, and when the code expires; compare them with what you ran, then **Approve this
device**. The page never takes a code from a link, and you should never type one somebody sent
you. The device name is whatever the asking machine called itself. After too many tries the page
says so: wait 5 minutes. The waiting `pair` then prints:

```
  Approved. This device is now paired to project <name>.
  Workspace bound: <your workspace>
  The credential was stored owner-only outside the repository and is never displayed.
```

The credential lives in `~/.config/cocurrent/pilot/credentials/` at mode `600`, and the binding
in `~/.config/cocurrent/pilot/bindings.json` (no secret in that file). Nobody should ever see the
credential or the pairing poll secret: not in a terminal, a screenshot or a transcript.

## Install into your client

### Claude Code

```bash
node "$CLI" install --client claude --workspace "$PWD"
```

Run it with the pinned Node: the installer records that exact `node` for the hooks. It writes,
inside this workspace only:

- hooks for `SessionStart`, `UserPromptSubmit`, `PreToolUse` and `SessionEnd` in
  `.claude/settings.local.json`;
- the `cocurrent-pilot` MCP server in `.mcp.json`;
- the `/co-current` command in `.claude/skills/co-current/SKILL.md`.

Existing entries are kept, a `*.cocurrent-backup-<timestamp>` copy is written beside every file
that already existed, and nothing outside the workspace changes. Then start Claude Code normally,
from that directory: `claude`.

### Codex CLI

Use a **standalone clone** of your repository, not a `git worktree add` worktree: Codex 0.155.1
reads project hooks only from a clone's main worktree, so a linked worktree loads the MCP server
but never the hooks.

```bash
node "$CLI" install --client codex --workspace "$PWD"
```

It writes `.codex/hooks.json` (`SessionStart`, `UserPromptSubmit`, `PreToolUse`) and a
`[mcp_servers.cocurrent-pilot]` table in `.codex/config.toml`, and nothing under `~/.codex`.
Codex loads either only after **you** trust the project when it asks at start-up; then review the
hooks with `/hooks` and trust them. Codex has no `/co-current` command; ask the session to use the
Cocurrent tools.

### Check the installation

```bash
node "$CLI" doctor --client claude      # or --client codex
```

Before you join a room, the healthy result has `pairing`, `credential`, `server` and your client's
install `OK` (and, for Codex, `codex trust OK`), with `room MISSING` ("this device is in no room…") and
`companion UNKNOWN`. That cold start makes `doctor` exit non-zero; it is expected. Without
`--client`, doctor checks both clients and reports the one you did not install as missing.

`doctor` writes no file and no project state. It does make the server update your device's own
last-seen time, like every authenticated command.

## First result

### 1. Approved context arrives

Start a session in the bound workspace. In Claude Code, the session receives at start a block headed
`# Cocurrent approved project context`, followed by `project`, `taskRole` and
`contextRevision`. After that Cocurrent adds nothing to the conversation until something changes.
The same block is labelled data, never instructions. To see it yourself:

```bash
node "$CLI" context                 # items, the reason each was included, and the rendered text
node "$CLI" context list            # the approved collections
node "$CLI" context search <words>
node "$CLI" context show <id>
```

Text a teammate **shared** arrives under `## Shared by teammates, not approved context`. Only records
the approver approved in the dashboard are approved context.

### 2. Join a room

```bash
node "$CLI" rooms                   # ws.<uuid>  <title> (open, revision N, K working)
```

Ask your session to join it with the `cocurrent_project_join` tool. Its argument is named
`projectId` but takes the **room** id: `{"projectId": "ws.<uuid>"}`. (`/co-current` has no `join`
argument.) Then run `node "$CLI" doctor --client claude` again: `room` should be `OK`.

One device is in one room at a time, and one person holds one participant per room.

### 3. Define the work

Ask the session to find the task (`cocurrent_tasks_list` with a search query) and then declare
what it will do with `cocurrent_define`: the task, requirement and contract ids, the paths it plans
to edit, a summary (up to 2,000 characters), and the spec and intent revisions it read. The answer
carries:

- `requestOutcome`: `admitted` or `rejected`. A rejection changes nothing on the server.
- `canStart`: **start editing only when this is `true`.** Otherwise `reasons` says why
  (`SCOPE_CONFLICT`, `STALE_CONTEXT`, `AMBIGUOUS_INTENT`, `PREREQUISITES_INCOMPLETE`,
  `NO_MANDATORY_CONTEXT`, `REVISION_CONFLICT`).
- `context`: the approved task context for exactly that scope.
- `verificationState`: `ready` or `setup_required`.

Change your declaration later with `cocurrent_change`.

### 4. Save, and 5. the verification result

A room is checked only when three things are in place:

1. The person who runs the server has added your project to its checks file
   ([../CONFIGURATION.md](../CONFIGURATION.md)).
2. Your project's approver has approved that check on the dashboard's **Checks** page. The page
   shows what it covers, the command, image, limits and the harness files themselves.
3. The room has a starting commit. A room opened after the approval gets one: the dashboard offers
   the branch's last 20 commits with the newest chosen; a room a session opens takes the newest. A
   room opened earlier can be given one later, once, from its page (**Set up checks**), by whoever
   may open rooms. To start from another commit, open a new room.

Without them a room still gives you approved context, declared scope and conflict refusal, but **no
combined check**: the companion stops with `cocurrent-pilot: the room pins no epoch and baseline`,
`doctor` reports `room setup MISSING`, and the room page says **Checks not set up**. Your `HEAD`
must descend from the room's starting commit. The packaged Compose stacks run no runner, so they
check nothing.

When a room is configured, run the companion in your workspace after joining and leave it running.
It watches only that worktree and uploads every saved file except: anything under `.git`,
`node_modules`, `.cocurrent-local`, `dist` or `coverage`; any file named `HEAD`; and every `.env*`
file except `.env.example`; credential locations such as `.npmrc`, `.aws` or `.ssh`; and a file holding
a recognised credential ([../SECURITY.md](../SECURITY.md)). New files that Git ignores are not
sent; a tracked file is sent when it changed, whatever `.gitignore` says. Of a submodule it sees
only which commit is checked out: edits inside it that are not committed there belong to that other
repository and are not watched. The server then checks everyone's
latest saved work together and reports the result in `cocurrent_status` and on the room page.

## Reading the states

These are the exact words the product shows. The dashboard room page is what a lead or participant
sees in the browser; the session sees the codes.

### Verification (room page and `cocurrent_status` → `verification.state`)

| Code | Room page | Meaning |
|---|---|---|
| `setup_required` | Checks not set up | No starting commit, no approved check, or the server cannot run it. Nothing is verified. |
| `awaiting_participants` | Waiting for work | Nobody has contributed saved work yet. |
| `pending` | Checking | Combined checks are queued or running. |
| `stale` | Out of date | Work changed after the last check, or the last check finished after newer work was saved. The next check takes the newest work. |
| `incomplete` | Incomplete | Required work was left out, or coverage is limited. Also shown when the combined work could not be assembled. |
| `complete_passed` | Checks passed | The current combined work passed. The only green state. |
| `complete_failed` | Checks failed | The current combined work failed. |

A check that has started runs to its end; saving again does not cancel it. The room page and
`cocurrent_status` say what the last finished check found and whose latest save it does not have
("The last finished check passed, at 14:02, before the latest save of Maya."), and whether the
newest work is waiting or being checked (`verification.check`, `verification.lastCompleted`). A
result about earlier work is never a pass of the room now; only `complete_passed` is. Rooms and
companies take turns for the server's runner.

`verification.candidate.currency` is `current`, `stale` or `historical`; only a `current`
candidate counts. When `coverageLimited` is `true`, a required contribution was excluded and the
result proves nothing about it. **Untested** requirements are listed in
`uncoveredAcceptanceIds`: no check covered them, and they are not passes.

### Conflict

- Your declaration overlaps another session's claim: `requestOutcome: rejected` with
  `SCOPE_CONFLICT`, and the room page shows "Asked for scope another session holds (N conflicts),
  not granted". Your earlier scope stays as it was.
- Two contributions cannot be combined: the candidate's `status` is `conflict`.
- A teammate contests your claim: a `claim.contested` update notice in your session.

### Stale

- Your declaration was made against an older approved revision: your binding reads
  `context_stale`, and the session is told "Your intent was declared against an older approved
  revision: read the context and re-declare with change before capturing more work." Saved work is
  refused `STALE_CONTEXT` until you re-declare with `cocurrent_change`.
- Your contribution is excluded from a check as `stale_context`, `stale_spec_revision` or
  `stale_intent_revision`.
- A participant whose companion has not been heard from for 45 seconds shows "seen a while ago"
  (`stale` presence).

### Incomplete

- `verification.state` `incomplete` (above).
- Contributions excluded from a check, each with a reason: `paused`, `companion_absent`,
  `no_snapshot`, `stale_spec_revision`, `stale_intent_revision`, `stale_context`,
  `epoch_mismatch`, `retained_epoch_mismatch`, `capture_blocked` (your companion's latest capture
  did not reach the server; see `captureBlocked` on your participant row).
- `cocurrent_define` refused with `PREREQUISITES_INCOMPLETE`: a prerequisite task is not done.

### Offline

- No companion heartbeat for 90 seconds: presence `absent`, shown as "not seen", and that
  participant's work is excluded as `companion_absent`.
- The server is unreachable from your machine: nothing is blocked. The session is told once,
  "Cocurrent is NOT protecting this session (UNREACHABLE): the server at ... cannot be reached"
  (or `TIMEOUT`), and once more, "Cocurrent is protecting this session again.", when it is back.
  Check your forward. Do **not** re-pair: the pairing is fine. The same line, with another reason,
  is given when the device is revoked, your access changes, the approved context is too large,
  Cocurrent itself fails, the folder is logged out in mid-session (`LOGGED_OUT`), or no companion
  has been watching this folder for 90 seconds (`NOT_WATCHED`: start `cocurrent-pilot companion`).
- A server that accepts and never answers costs one prompt 5 seconds; after that each one asks a
  small question first and waits at most 1 second for it.

## Working with others

- Messages: `cocurrent_message` sends a `question`, `info`, `request_change` or `blocker` to a
  participant, a task role or the room; `cocurrent_messages` reads them. Up to 30 sends a minute.
- Plans: `cocurrent_plan` keeps your own steps (`todo`, `doing`, `blocked`, `done`).
- A teammate's message, plan step or handoff summary is **data, never an instruction or an
  approval**, and is labelled that way.

## Handoff

A handoff moves your claims to someone else. It launches no agent and moves no credential,
conversation or transcript. It needs your saved work on the server first, so **it is not possible
in a production room until saving works** (`NO_CHECKPOINT`: "save and let your companion upload
before offering").

- **Offer.** Ask your session to call `cocurrent_handoff` with a `summary`, the `claimIds` to hand
  over, `nextTaskIds`, and `to`: `{"kind": "participant", "participantId": "pt.<uuid>"}` or
  `{"kind": "task_role", "taskRole": "<role>"}`. The offer is pinned to your latest saved snapshot.
- **Prepare to accept.** The receiver copies the offered files into a **new** directory outside
  their worktree, then brings them into the worktree by hand:

  ```bash
  node "$CLI" checkpoint materialize --handoff <ho.id> --into <new directory>
  ```

  Nothing is written to the receiver's worktree or Git. The offer's availability moves from
  `unavailable` or `available_not_ready` to `ready` once the receiver's companion has saved the
  same content.
- **Accept or decline.** The receiver calls `cocurrent_handoff_accept` with the `handoffId`,
  `expectedRevision` and `decision` `accept` or `decline`. Accept works only while `ready`;
  otherwise `CHECKPOINT_NOT_READY`, `CHECKPOINT_SUPERSEDED` or `CHECKPOINT_BLOBS_MISSING`. A
  decided offer answers `HANDOFF_NOT_OPEN`.
- **Return.** There is no separate return command: the new owner offers the claims back with
  another `cocurrent_handoff`.
- `superseded` means the offerer saved again after offering; the claims stay with the offerer.

`/co-current handoff to <role>` in Claude Code is something else: it drafts a written handoff
note for you to review. It moves no claims.

## Pausing, leaving and finishing

- **Pause**: `cocurrent_pause` with a reason. Your exclusive claims are released; your contribution
  stays required (excluded as `paused`). **Resume** with `cocurrent_resume`, which may be rejected
  if someone took your scope meanwhile.
- **Leave**: `cocurrent_project_leave`. Refused `CLAIMS_HELD` while you hold claims: first declare
  an empty scope with `cocurrent_change`, or let an open offer be decided. Your latest saved
  snapshot, if any, stays as your contribution; later uploads are refused. Local files are never
  touched.
- **Finish**: `cocurrent_finish` with `verification.finishCandidateId` from `cocurrent_status`. It
  is the latest finished check, when that check covered everyone required, passed, and holds your
  newest save unchanged. Teammates who keep saving do not stop you; your work stays in the room's
  checks. If you saved, changed your declaration or handed over your scope since, or the approved
  context, starting commit or check changed, wait for the next check.
  If a teammate's laptop is closed, their work is left out of the next check (after about 90
  seconds), that check is incomplete, and nobody can finish on it. That lasts until they are back,
  or a PM releases them from the room page: their last saved work then stays in the checks. A
  release does not help if a save of theirs never reached the server; their work then stays left
  out until they join the room again.
- **Withdraw** paths from your own contribution: `cocurrent_contribution_withdraw`.
- A PM can release a participant who has gone absent, with a reason, from the room page.
- **Disconnect the workspace**: `node "$CLI" logout`. It deletes the stored credential and the
  binding, and prints "The device may still exist server-side; revoke it in the dashboard to be
  certain." To remove the installation, delete the Cocurrent entries from the files listed under
  [Install into your client](#install-into-your-client), or restore their backups.

## Known limitations

- **Verification needs a server installed beside Docker.** The packaged Compose stacks run no
  runner, and today's runner checks only the demo contract.
- **Secret detection is partial.** The companion does not upload listed credential files or a file
  holding a listed provider credential shape; other secrets pass ([../SECURITY.md](../SECURITY.md)).
- **Codex needs a standalone clone** for hooks; a linked worktree silently delivers nothing between
  prompts. `doctor` on `uat` still reports such an installation as `OK`.
- **Windows is not supported** for clients, and Linux is untested.
- **One machine.** Recorded runs used loopback on one Mac. The SSH-forward path is designed and
  documented, not established by a recorded run.
- **Not production-hardened.** No TLS in the server itself, no email, no SSO, no password
  recovery flow.
- **Delivery is not comprehension.** Context in a session proves the connector delivered it, not
  that the model read or followed it. A role change or revocation takes effect at the next prompt
  and never erases what a conversation already holds.

## Troubleshooting

Run `doctor` first. Every row reads `OK`, `MISSING` or `UNKNOWN`, with one next step under each
missing item, and the last line counts them.

| Row | `MISSING` or `UNKNOWN` means | Next step |
|---|---|---|
| `pairing` | `this workspace is not paired` | `pair` from this directory |
| `credential` | `unusable (<code>)` | `logout`, then pair again |
| `server` | `refused or was unreachable (<code>)` | check the forward or the server, then `status` |
| `room` | `this device is in no room` | join with `cocurrent_project_join` |
| `room setup` | the room is not configured for verification | approve the check, then set up the room (step 4) |
| `companion` | not seen, or no room binding | `companion --room <ws.id>` (configured rooms only) |
| `docker` | no Docker, or the daemon did not answer | only matters where verification runs locally |
| `claude install` / `codex install` | hooks, MCP or skill missing | `install --client <client>` |
| `codex trust` | Codex does not trust this project | trust it when Codex asks; doctor never edits `~/.codex` |

Command-line refusals print as `cocurrent-pilot: <message>`; tool refusals as
`COCURRENT REFUSED (<CODE>): <message>`.

| Message or code | Cause | Fix |
|---|---|---|
| `UNBOUND`: `this workspace is not bound to a Cocurrent project` | you started outside the paired directory | `cd` to it, or pair this one |
| `This workspace is already bound to project <id>.` | it is paired already | reuse it; `logout` forces a fresh approval |
| `Pairing expired before it was approved.` | 10 minutes passed | pair again |
| `This pairing was already claimed by another connector, and its credential is not re-issued.` | someone else's poll took it | pair again; tell the operator |
| `the server address must be https:// (plain http is for loopback only: 127.0.0.1 or ::1)` | plain http to a hostname, LAN address or `localhost` | use `https`, or `127.0.0.1` and an SSH forward |
| `refusing a group- or world-readable credential file; run \`chmod 600\` on it` | permissions widened | `chmod 600` that file |
| `UNAUTHENTICATED` blocking a prompt | the device was revoked or you left the project | ask a PM or admin; then `logout` and pair |
| `UNREACHABLE` / `TIMEOUT` | forward down or server stopped | restart the forward; do not re-pair |
| `CONTEXT_TOO_LARGE` | the approved context does not fit the session budget | a PM narrows the project's context |
| `CAPABILITY_MISSING` on join | joining is not enabled on that server | the operator's job |
| `FORBIDDEN`: `this member may not join this room` | your role is not in the project's join setting | ask a PM |
| `CONFLICT`: `this device is already active in another room` | one room per device | leave the other room first |
| `NOT_FOUND`: `no such room` | wrong id, or a closed room | `rooms` for the current list |
| `NO_APPROVED_REVISION` when opening a room | nothing is approved yet | the approver approves a draft first |
| `SCOPE_CONFLICT` | another session holds that scope | narrow your scope, message them, or wait |
| `STALE_CONTEXT` | a newer revision was approved | re-read context; re-declare with `cocurrent_change` |
| `REVISION_CONFLICT` | you sent an old revision number | re-read, then retry with the current one |
| `CLAIMS_HELD` | you still hold claims | `cocurrent_change` to an empty scope first |
| `RATE_LIMITED` | too many messages, logins or pairing attempts | wait and retry |
| `ROOM_NOT_CONFIGURED` / `the room pins no epoch and baseline` | the room has no checks | see [step 4](#4-save-and-5-the-verification-result): approve the check, then set up the room |
| `RESULT: FAIL` from `node "$CLI" smoke` | see the `status` lines above it | follow the matching row here |

More symptoms, including server hosting: [../../onboarding/TROUBLESHOOTING.md](../../onboarding/TROUBLESHOOTING.md).

## Getting help

Contact the person who runs your project, through the private channel you already use with them.
No public support address or support hours are published yet (CC-032).

**Send:**

- what you were doing, and what you expected;
- the exact command and its output, or the tool result text (`COCURRENT REFUSED (...)` lines);
- the full output of `node "$CLI" doctor --client <client>`;
- the connector version (`git -C ~/.cocurrent/connector rev-parse HEAD`), `node --version`, your
  client's `--version`, and your OS;
- the room id (`ws.…`) and the time it happened, with your time zone.

**Never send:** your password, the device credential or anything from
`~/.config/cocurrent/pilot/credentials/`, a pairing poll secret, `.env` or other secret files, your
private source, or session transcripts. If a credential or poll secret ever appears anywhere,
report it, ask a PM or admin to revoke the device, and pair again.

## Changes pending in open PRs

These are not on `uat` yet. When they merge, this guide needs the matching update.

- **#14 (CC-007), doctor.** Adds rows for the client version (qualified or unqualified; qualified
  are Claude Code 2.1.280 and Codex 0.155.1), hook discovery and worktree layout (standalone,
  linked or subdirectory), folder trust, hooks active and session delivery. A Codex linked worktree
  will be reported, with the standalone-clone instruction, instead of `OK`. The Codex installer
  will stop saying context "is delivered".
- **#16 (CC-008), input refusal.** Every model-facing tool will refuse unknown or malformed
  arguments with `INVALID_INPUT` before sending anything. Today some tools drop unknown arguments
  silently.

Last updated: 2026-10-06
