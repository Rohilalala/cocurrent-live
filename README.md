# Cocurrent

Cocurrent gives every human-operated coding session the part of a project's
approved knowledge that its owner is actually allowed to see, before the model
answers — and records what was delivered, to whom, and when.

The reasoning stays in the person's own Claude Code or Codex session. Cocurrent
never calls a model and holds no model credential of its own. It supplies
shared context and keeps the record; the human still tells Claude what to do.

## What it does

A project lead publishes the project's knowledge once — requirements, contracts,
notes, documents. Every teammate then runs an ordinary `claude` in their own
workspace. When a session starts, Cocurrent gives it the slice of that knowledge
their role is authorised to receive, and after that adds nothing while nothing is
new. When the lead publishes a change, the next prompt in every bound session
carries it; when someone's role changes or their device is revoked, the next
prompt reflects that too. Cocurrent never stops a prompt or a tool: a session it
can no longer protect is told so in one line, and told again when it can.

### Organizations, projects, roles and devices

* **Organizations and projects** are created by a **Product Admin**, the single
  global authority that also creates users and memberships.
* Each membership carries two independent things: an **authority** (`pm` or
  `member`) and one **task role** (`backend`, `frontend`, `reviewer`, … —
  free-form, normalised to lowercase). A PM publishes and manages task roles
  inside their own project; a PM may never change the authority axis.
* Neither axis is ever read from a request body. Every request re-resolves
  identity and membership server-side from the credential alone.
* A laptop becomes an **authenticated device** through pairing: the connector
  asks for a pairing, a signed-in member of that project approves the shown code
  and device name on the dashboard's **Pair a device** page (`/devices/pair`,
  which posts `POST /pilot/v1/device-pairings/approve`),
  the device acts as whoever approved it, and the connector — not the browser —
  receives a device credential exactly once. Revoking a device takes effect on its next
  request.

Full matrix: [docs/demo-platform/API-CONTRACT.md §2](docs/demo-platform/API-CONTRACT.md).

### Knowledge graph, hierarchy, Context Inspector, documents

The browser dashboard is served from the same loopback origin as the API.
*Historical (2026-10-06):* the list below describes `apps/web`, which was
removed; `apps/dashboard` replaced it — see
[docs/company-dashboard/SPEC.md](docs/company-dashboard/SPEC.md) §8 for its
design and `apps/dashboard/src/router.ts` for the routes built today. It has no
Activity page; pairing approval and per-device revocation are on **Pair a device**
and **Devices**.

* **Hierarchy** — organizations, projects, members and their two axes.
* **Knowledge** — the project's typed graph of requirements and relationships.
  An import **replaces** the current document in full against an expected
  revision, and earlier revisions survive. Validation runs server-side and
  returns the replacement impact, including what would be removed, before
  anything is written.
* **Context Inspector** — exactly what a chosen member's session would receive,
  printed as the server returned it, with the rule that included each item
  (`project_wide`, `role_match`, `relationship_endpoints_included`, …). The
  selection rules are not reimplemented in the browser, so the inspector cannot
  disagree with what a device is actually served.
* **Files and notes** — uploading and sharing are deliberately separate acts. A
  private upload is in nobody's bundle, not even its uploader's. Sharing is a
  PM/Admin publication with an audience, attributed to the sharer, and only then
  is a document eligible for audience-filtered inclusion.
* **Proposals** — a member's write path: proposed, reviewed with a recorded
  reason, then published in one transaction.
* **Devices** and **Activity** — pairing approval, revocation, the audit trail
  and per-session delivery records.

### Ordinary Claude Code, and `/co-current`

Once per workspace:

```sh
node packages/adapters/dist/pilot-cli.js pair --project <projectId> --origin http://127.0.0.1:<port>
node packages/adapters/dist/pilot-cli.js install
```

Then, from that workspace, forever after:

```sh
claude
```

No `--mcp-config`, no `--plugin-dir`, no wrapper around the `claude` binary.
Installation is workspace-scoped: hooks in `<workspace>/.claude/settings.local.json`,
the skill in `<workspace>/.claude/skills/`, the MCP server in `<workspace>/.mcp.json`.
Global configuration is never rewritten, and Claude started anywhere else is
unaffected.

Inside the session, `/co-current` covers `status`, `context`, `changes`,
`publish`, `publish-knowledge`, `files`, `upload`, `share`, `propose`,
`explain`, `convert`, `check` and `handoff`. Proposal review, another member's
context preview and the project activity feed are browser-only by contract, and
the skill says so rather than pretending.

Command matrix and pairing guide:
[docs/demo-platform/CLIENT-CONNECTOR.md](docs/demo-platform/CLIENT-CONNECTOR.md).

## Published project knowledge is not approved verification

These are two different systems in one repository, and the boundary is
deliberate.

| | Pilot knowledge (`/pilot/v1`) | Approved verification (`/demo/*`) |
|---|---|---|
| what it holds | a project's published requirements, notes and documents | a lead-approved graph, check profile and spec revision, with recorded digests |
| who advances it | a PM or Product Admin, from the dashboard or `/co-current` | only an explicit human lead approval record naming the exact digests |
| what it starts | `pilot-serve-cli.js` — room verification with the constrained runner when `COCURRENT_COLLAB_RUNNER_CONFIG` is set, or explicitly none with `COCURRENT_COLLAB_VERIFICATION=off` ([docs/CONFIGURATION.md](docs/CONFIGURATION.md)) | `demo-cli.js` plus a trusted bootstrap, a private Git assembly and a constrained container runner |

Publishing pilot knowledge never approves, replaces or advances a verification
specification, profile or spec revision. The pilot server verifies only rooms
pinned to a lead-approved profile, and never writes an approval itself.

The pilot quickstart below starts the **pilot** only. The approved-verification
demo needs additional setup — preparation, an explicit lead approval record, its
own PostgreSQL database and a container runtime — described in
[demo/README.md](demo/README.md).

## Getting started

* **[Quickstart](docs/demo-platform/RUNBOOK.md)** — clone to a signed-in
  browser and a paired device, on one machine, loopback only.
* **[Configuration reference](docs/CONFIGURATION.md)** — every environment
  variable the product reads, and how configuration is loaded.
* **[Claude setup, pairing and commands](docs/demo-platform/CLIENT-CONNECTOR.md)**
* **[Architecture](docs/SYSTEM-DESIGN.md)** and
  **[authorization model](docs/demo-platform/API-CONTRACT.md)**
* **[Development and testing](CONTRIBUTING.md)**
* **[Troubleshooting](docs/demo-platform/RUNBOOK.md#11-troubleshooting)**

Planning material — the PRD, decision records, contracts, delivery prompts and
the original session plan — is kept and indexed in
[docs/REPOSITORY-MAP.md](docs/REPOSITORY-MAP.md) and [prompts/INDEX.md](prompts/INDEX.md).

## Verification status

Recorded evidence, not intent. Each row links the document that contains the
commands and results.

| area | status |
|---|---|
| Pilot API, auth, pairing, context delivery, knowledge import, proposals | implemented, with unit and PostgreSQL integration suites |
| Dashboard against the real backend | 33 browser checks against a running server — [DASH-03](coordination/reports/aditya-2/DASH-03-INTEGRATED-BROWSER-RUN.md) |
| Dashboard through the supported entry point | load and sign-in confirmed — [DASH-04](coordination/reports/aditya-2/DASH-04-SERVE-CLI-CHECK.md) |
| Connector against the real backend | 31 numbered results, including pairing, byte-fidelity publication, role-scoped inclusion and revocation — [CLIENT-INTEGRATION-EVIDENCE.md](docs/demo-platform/CLIENT-INTEGRATION-EVIDENCE.md) |
| Human-driven Claude session | publication in one session and retrieval in a fresh session, **on the same Mac**, confirmed by the repository owner |

### Limitations

* **One machine.** Every result above was produced on a single Mac over
  loopback. Cross-laptop operation is designed for and documented, but it has
  **not** been established by any recorded run.
* **No native-client verification beyond the above.** Several connector results
  are marked *hook executable*: the hook binary was invoked directly with a
  simulated payload. They show what the connector emits and what it exits with.
  They do **not** show how Claude Code reacts inside a running session —
  injection, and how the one-line "not protecting" message is shown, remain
  unverified there.
* **Proposals are not yet exercised end to end.** The routes landed after the
  dashboard and connector evidence runs, so neither has driven the
  pending → accepted → published path against a server.
* **Not production-hardened.** Loopback only, no TLS termination, no email,
  OAuth, password recovery, SSO, file deletion or websockets. Do not deploy this
  as it stands.
* **Preparing context is not evidence a model used it.** `context.prepared`
  means the connector prepared and delivered a bundle, and nothing more. A role
  change or a revocation takes effect on the *next* prompt, and never erases
  what is already in a conversation's history.
* `pnpm format:check` fails on 108 files. That is a pre-existing repository
  condition, unrelated to any recent change.

## Licensing

**No open-source license has been selected by the owner.** Nothing here is
published to npm, and every package is marked `private`. Choose licensing before
representing this as an open-source project.
