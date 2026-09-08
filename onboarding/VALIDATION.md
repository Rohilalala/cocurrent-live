# Validation

How this package was checked, what passed, and what was deliberately not run.
Repeat any of it; every step is isolated from a real installation.

Base commit: `cac15abccaea2f9a7922d7b7d76d63f3a04aa1cb`.
Host: macOS, Darwin 25.6.0, arm64. Date: 2026-09-08.
Installed clients: Claude Code 2.1.263, codex-cli 0.153.0, opencode 1.18.27.

## Isolation

Nothing here touched a live server, a database, an existing pairing or the
machine's real Claude/Codex/OpenCode configuration.

| Tool | Isolation |
|---|---|
| Claude Code | `CLAUDE_CONFIG_DIR` pointed at a throwaway directory; a throwaway working directory |
| Codex | `CODEX_HOME` pointed at a throwaway directory; throwaway project directories |
| OpenCode | throwaway project directory holding its own `opencode.json`; read-only `opencode mcp list` |

## 1. Additions only

```bash
git diff --name-status <base>..HEAD    # every line must start with A
git status --porcelain                 # no staged or unstaged modification of a tracked file
git diff --stat <base>..HEAD -- ':!onboarding' ':!.claude-plugin' ':!plugins'   # empty
```

Result: **pass** — 18 added files, no `M`, `D` or `R` entries, and nothing
outside `onboarding/`, `.claude-plugin/` and `plugins/`. Application source,
tests, contracts, the connector, the MCP server, the `/co-current` generator,
Dockerfiles, Compose files, migrations, the root `README.md`, `AGENTS.md`,
package manifests and `pnpm-lock.yaml` are untouched.

`plugins/*` deliberately contains no `package.json`, so it is not picked up by
the `apps/*` and `packages/*` globs in `pnpm-workspace.yaml`. The repository has
no CI workflows to affect, and the added files are outside the `lint` and
`format:check` globs in the root `package.json`.

## 2. Manifests validate with official tooling

```bash
claude plugin validate .
claude plugin validate ./plugins/cocurrent-onboarding
claude plugin validate . --strict
claude plugin validate ./plugins/cocurrent-onboarding --strict
```

Result: **pass**, all four, exit 0. `--strict` treats warnings as errors, so
there are no unrecognised fields either.

## 3. Skills are discoverable from the real install layout

```bash
export CLAUDE_CONFIG_DIR=/tmp/cocurrent-marketplace-check
claude plugin marketplace add /absolute/path/to/this/checkout
claude plugin install cocurrent-onboarding@cocurrent
claude plugin list
claude plugin details cocurrent-onboarding
```

Result: **pass**. The marketplace registered as `cocurrent`; the plugin installed
as `cocurrent-onboarding@cocurrent` at scope `user`, version 0.1.0, enabled.
`details` reported:

```
Component inventory
  Skills (2)  doctor, setup
  Agents (0)
  Hooks (0)
  MCP servers (0)
  LSP servers (0)
```

Zero hooks and zero MCP servers is the point: installing this plugin cannot
duplicate the connector's hooks or register a second copy of the MCP server, and
nothing privileged runs on load.

The install cache contained **only** the plugin directory
(`<config>/plugins/cache/cocurrent/cocurrent-onboarding/0.1.0/`, holding
`.claude-plugin/`, `skills/doctor/SKILL.md`, `skills/setup/SKILL.md`,
`README.md`, `AGENTS.md`). `onboarding/` and the repository's `apps/` are not
there — which is why the skills reference neither.

### 3a. From the pushed remote branch

```bash
export CLAUDE_CONFIG_DIR=/tmp/cocurrent-remote-check
claude plugin marketplace add Rohilalala/cocurrent-live@codex/agent-onboarding-marketplace
claude plugin install cocurrent-onboarding@cocurrent
claude plugin details cocurrent-onboarding
```

Result: **pass**. The client cloned the repository at that ref, validated the
marketplace, registered it as `cocurrent` and installed the plugin, recording
`gitCommitSha` `b730bf70ff7060cfb69ffd09d909b74551739e8b` — the branch's first
commit. The inventory was again 2 skills, 0 hooks, 0 MCP servers, 0 agents.

Marketplace installation is therefore verified **locally from a path** and
**remotely from this branch**. It is *not* yet verified from the published
default branch: `claude plugin marketplace add Rohilalala/cocurrent-live` without
a ref resolves `main`, which will not carry the marketplace until this work is
merged.

## 4. Client configuration mechanisms

**Codex** (isolated `CODEX_HOME`):

- `codex mcp add cocurrent-pilot --env … -- <node> <server>` printed
  `Added global MCP server 'cocurrent-pilot'.` and wrote
  `[mcp_servers.cocurrent-pilot]` with `command`, `args` and an
  `[mcp_servers.cocurrent-pilot.env]` table into `~/.codex/config.toml`. Global
  scope confirmed by the tool's own wording.
- A project `.codex/config.toml` declaring a second server **appeared** in
  `codex mcp list` run from that directory while
  `[projects."<path>"] trust_level = "trusted"` was present in the home config,
  and **disappeared** when that table was removed. Project-scoped MCP
  configuration therefore works on 0.153.0, and requires trust.

**OpenCode**: a project-level `opencode.json` with an `mcp.cocurrent-pilot`
entry appeared in `opencode mcp list` run from that directory, merged with the
global servers, with its `enabled` value honoured. Project scope works with no
trust step.

**Claude Code**: workspace scope is not configured by hand — the connector's
`install` writes `.claude/settings.local.json`, `.mcp.json` and
`.claude/skills/co-current/SKILL.md` inside one workspace, preserving existing
entries and writing timestamped backups. That behaviour is in
`packages/adapters/src/pilot-cli.ts` and is recorded as integration-tested in
`docs/demo-platform/CLIENT-INTEGRATION-EVIDENCE.md`; it was **not** re-run here.

## 5. Links, paths and commands resolve from a fresh checkout

Checked against the base commit's tree: every relative link in `onboarding/*.md`
resolves, and every repository path named in these documents exists — including
`docs/demo-platform/RUNBOOK.md`, `docs/demo-platform/WINDOWS-DOCKER-RUNBOOK.md`,
`docs/demo-platform/examples/knowledge-import.example.json`,
`infra/compose.product.yaml`, `infra/docker-entrypoint.sh`, `.node-version` and
`.gitattributes`. The pnpm filters `@cocurrent/contracts` and
`@cocurrent/adapters` match real package names.

Two claims in `docs/demo-platform/CLIENT-INTEGRATION-EVIDENCE.md` were re-checked
against the base commit rather than repeated: the supported entry point
`apps/server/src/pilot-serve-cli.ts` exists, and the proposal routes exist
(`apps/server/src/pilot/proposal-routes.ts`, registered from
`project-routes.ts`), so the "proposals are 404" blocker recorded there is stale.

## 6. No personal or demo configuration leaked

A scan of every added file found no home paths, no `/Users/...`, no participant
names, no non-loopback IP addresses, no UUIDs, no device names, no pairing codes
and no credentials. `pollSecret` and "device credential" appear only in
prohibitions against printing them.

## 7. Idempotence and visible failure — reasoned, not executed

These properties come from the shipped implementation and were read in source,
not exercised, because exercising them needs a live server and a real pairing:

- **Repeated setup reuses a valid binding.** `pair` refuses a workspace that is
  already bound (`This workspace is already bound to project <id>`), and
  `install` replaces Cocurrent hook and MCP entries by identity — the hook marker
  is the connector's own filename — so a second run cannot duplicate them.
- **A wrong workspace fails visibly.** `bindingForWorkspace` matches the
  directory or an ancestor, longest root wins; an unbound directory yields
  `UNBOUND`, and Claude Code started outside the bound workspace loads none of
  the workspace-scoped configuration at all.
- **A wrong project fails visibly.** The credential is bound server-side to one
  user, membership and project; the client cannot choose whose context it reads,
  and `identity` prints the project UUID the server resolved.
- **An unavailable server fails visibly.** `UNREACHABLE`/`TIMEOUT` from the
  connector, and a blocked prompt (exit 2) from the `UserPromptSubmit` hook when
  required context cannot be obtained.

## Not run, on purpose

- The connector was not built, no server was contacted, no device was paired, no
  credential was issued.
- No `claude`, `codex` or `opencode` model session was started — those spend the
  user's allowance and were not authorised for this task.
- Native-client context retrieval is therefore **not tested** for every client.
  A connector smoke pass would not have proven it either.
- No Docker stack was brought up; the host runbook was checked against the
  Compose file, Dockerfile and entrypoint in the tree, not executed.
- Mock endpoints were not used anywhere, and no cell in
  [COMPATIBILITY.md](COMPATIBILITY.md) is filled from one.
