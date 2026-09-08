# Publishing the Cocurrent marketplace

This repository hosts its own Claude Code marketplace. That is a different thing
from being listed in Anthropic's directory, and this document keeps the two
apart.

## What is in the repository

```
.claude-plugin/marketplace.json          # the marketplace named "cocurrent"
plugins/cocurrent-onboarding/
  .claude-plugin/plugin.json             # the plugin manifest
  README.md
  skills/setup/SKILL.md
  skills/doctor/SKILL.md
```

Claude Code looks for `.claude-plugin/marketplace.json` at the **repository
root**. The plugin entry uses a relative `source` (`./plugins/cocurrent-onboarding`),
which is the same shape Anthropic's own directory uses for in-repo plugins.

## Installing it

Once this is on the repository's **default branch**:

```
/plugin marketplace add Rohilalala/cocurrent-live
/plugin install cocurrent-onboarding@cocurrent
/cocurrent-onboarding:setup
```

The same commands work outside a session:

```bash
claude plugin marketplace add Rohilalala/cocurrent-live
claude plugin install cocurrent-onboarding@cocurrent
```

Before the branch is merged, `Rohilalala/cocurrent-live` resolves the default
branch and will **not** contain the marketplace. Pin the branch explicitly:

```bash
claude plugin marketplace add Rohilalala/cocurrent-live@codex/agent-onboarding-marketplace
```

This is a large monorepo. Limiting the checkout to what the marketplace needs is
worth it:

```bash
claude plugin marketplace add Rohilalala/cocurrent-live --sparse .claude-plugin plugins
```

Scopes, from the installed CLI's own help:

- `claude plugin marketplace add --scope user|project|local` (default `user`)
- `claude plugin install --scope user|project|local` (default `user`)

`user` is right for an onboarding tool, which is about the person's machine
rather than one repository. Use `project` when a team wants it declared in the
repository they share.

## Activation

Skills load from the plugin cache; a skill's `SKILL.md` takes effect immediately,
and a newly installed plugin's skills are available in the next session. Only
hooks, MCP servers, agents and output styles need `/reload-plugins` or a restart
— this plugin ships none of those, so no restart is required for it.

Installing the plugin authenticates nothing and pairs nothing. It adds two
markdown skills.

## Verifying before you publish

```bash
claude plugin validate .                               # marketplace manifest
claude plugin validate ./plugins/cocurrent-onboarding  # plugin manifest
claude plugin validate . --strict                      # fail on warnings too
```

End to end, without touching your own configuration, by pointing
`CLAUDE_CONFIG_DIR` at a throwaway directory:

```bash
export CLAUDE_CONFIG_DIR=/tmp/cocurrent-marketplace-check
claude plugin marketplace add /absolute/path/to/this/checkout
claude plugin install cocurrent-onboarding@cocurrent
claude plugin details cocurrent-onboarding      # expect 2 skills, 0 hooks, 0 MCP servers
claude plugin list
```

The install cache holds **only the plugin directory**
(`<config>/plugins/cache/cocurrent/cocurrent-onboarding/<version>/`). Nothing
else from the repository is there, which is why the skills must not reference
`onboarding/`, `../../apps` or any sibling path.

## Releasing a new version

1. Bump `version` in `plugins/cocurrent-onboarding/.claude-plugin/plugin.json`
   and in the matching marketplace entry — they must agree.
2. Re-run the validation above.
3. `claude plugin tag plugins/cocurrent-onboarding` creates a
   `cocurrent-onboarding--v<version>` git tag and checks that the manifest and
   the enclosing marketplace entry agree.
4. Users pick it up with `/plugin marketplace update cocurrent` then
   `/plugin update cocurrent-onboarding`.

Keeping `version` set in the marketplace entry pins the plugin to that version.

## Our marketplace versus Anthropic's directory

|  | This marketplace | Anthropic's directory |
|---|---|---|
| Who publishes | we do, by committing to this repository | Anthropic curates |
| Review | none; whatever is on the branch is what installs | quality and security review, inclusion at Anthropic's discretion |
| How users add it | `/plugin marketplace add Rohilalala/cocurrent-live` | already present in Claude Code |
| Repository | this one | [anthropics/claude-plugins-official](https://github.com/anthropics/claude-plugins-official) (curated) and [anthropics/claude-plugins-community](https://github.com/anthropics/claude-plugins-community) (community, read-only mirror) |

Submitting, if we ever choose to: the community directory takes submissions at
`clau.de/plugin-directory-submission`; the in-app submission forms add a plugin to
the **community** marketplace, not the official one. Inclusion in the official
directory is Anthropic's decision. Before submitting, expect to need a clear
`README.md`, a valid `.claude-plugin/plugin.json`, an explicit license and a
stable public repository.

**Status: not submitted anywhere.** No listing in Anthropic's official directory
or community marketplace has been requested, granted or implied. Do not describe
this plugin as listed, accepted, approved or verified by Anthropic.

## Licensing

The repository has no selected open-source license (`CONTRIBUTING.md`). The
`license` field is therefore absent from both manifests rather than guessed. A
license should be chosen by the owner before the marketplace is promoted
publicly or submitted anywhere.
