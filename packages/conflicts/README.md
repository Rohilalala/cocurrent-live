# @cocurrent/conflicts

Live conflict engine: tells each coding session, seconds after a save, when its in-progress work and another session's in-progress work break each other. Deterministic (Git plumbing and the TypeScript compiler); no model. Design: [docs/conflict-engine](../../docs/conflict-engine/README.md).

| Layer | Finds | Kind |
|---|---|---|
| L0 | Overlapping edits in a shared file; both sessions changing the same function | `text_conflict`, `same_symbol_edit` |
| L1 | A changed/removed/renamed export that the other session's changed files use | `api_break` |
| L2 | Type errors that exist only when both sessions' work is combined (TypeScript) | `combined_type_error` |

Coverage per language (`node dist/cli.js languages`): TypeScript tier 3 (all layers); Python and Go tier 2 (text, same symbol, exported signatures the other session uses); every other text file tier 1 (text conflicts). Adding a tier 2 language = its official tree-sitter grammar package plus export/import rules in `src/languages.ts`.

## Local live mode

Two or more worktrees of one repository, plus a clean checkout of the baseline commit (with dependencies installed) for type resolution:

```sh
node packages/conflicts/dist/cli.js watch --base ../baseline --session A=../wt-a --session B=../wt-b --out /tmp/conflicts
```

Each session's agent reads its findings through a Claude Code hook, in that worktree's `.claude/settings.json`:

```json
{ "hooks": { "PostToolUse": [ { "matcher": "Edit|Write|MultiEdit",
  "hooks": [ { "type": "command", "command": "node /abs/packages/conflicts/dist/cli.js hook --session B --out /tmp/conflicts" } ] } ] } }
```

The hook delivers each new finding once as `additionalContext`, never blocks, and exits 0. `cli.js show --session B --out /tmp/conflicts` prints the current list.

## Library

```ts
const ws = new Workspace(baselineDir);           // long-lived; views are incremental
const { findings } = analyzePair(ws, overlayA, overlayB);
```
