# Dependency proposal — `chokidar@5.0.0` for `@cocurrent/companion`

Package-local proposal from the companion assignment (`aditya-jee`). **Root lockfile adoption is
Coordinator 1's decision**; nothing here changes a root manifest, the workspace file or `pnpm-lock.yaml`.

## What is proposed

| | |
|---|---|
| Package | `chokidar` |
| Version | **`5.0.0`**, pinned exactly — no range, no caret |
| Declared in | `apps/companion/package.json` `dependencies` |
| Imported by | `apps/companion/watcher/index.mjs` only (a single dynamic `import('chokidar')`) |

## Rationale

`docs/SNAPSHOTS.md` names the event source directly: *"Chokidar v5 reports saved-file events."* The
scheduler in `proof/lib/scheduler.mjs` was written against explicit `notifySaved` calls, which is honest
but is not evidence that a real watcher delivers, settles or filters correctly. This dependency is what
turns synthetic notifications into a real event source.

Nothing else in the pilot needs it, and the surface used is small: `watch(root, options)`, the
`add`/`change`/`unlink`/`addDir`/`unlinkDir`/`ready`/`error` events, and `close()`.

## Compatibility

The 5.0.0 tagged manifest is ESM-only and requires `node >= 20.19.0`. The pinned project runtime is
**Node 24.20.0** (`engines.node: ">=24.20.0 <25"` at the composite candidate root), so it qualifies. The
companion package declares the same engine range.

Verified against the tagged manifest at
`https://raw.githubusercontent.com/paulmillr/chokidar/5.0.0/package.json` and the watcher API at
`https://github.com/paulmillr/chokidar#readme`.

## Two API facts this adapter relies on, rather than assumes

- **No glob support.** Chokidar dropped globs in v4, so `ignored` is a *predicate function* over absolute
  paths, never a glob string. `createIgnorePredicate` is that function.
- **`close()` is asynchronous.** Teardown is awaited in `stop()` and `rebind()`, so a closed watcher is
  observably closed rather than best-effort.

`followSymlinks: false` keeps the watcher from descending through a symlinked directory, and the ignore
predicate refuses anything resolving at or above the bound root.

## Scope limits this proposal does NOT ask for

No transport, no upload, no cache, no sequence persistence, no IPC, no native client, and no root
toolchain change. The adapter forwards **dirty hints** only; every capture remains a full
baseline-relative overlay computed by the existing `captureOverlay`.

## Installation footprint observed

Installed and exercised in an isolated composite worktree with pinned **pnpm 10.11.0** and a private
dependency directory. The actual installed tree and versions are recorded in the CMP-01-07 report.
