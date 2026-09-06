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

## Observed root lockfile delta (for Coordinator 1 / Aditya)

Installed and exercised in an isolated composite worktree detached at the shared candidate
`8a2565aa25f4a8b9c8113a7747af6c4707df55d4`, with `apps/companion/**` overlaid from an exact commit on
`agent/aditya-jee/w0`. The workspace glob `apps/*` picks the package up with **no root change**, exactly as
the comment in `pnpm-workspace.yaml` anticipates.

`pnpm install` with pinned **pnpm 10.11.0** produced a 20-line addition to `pnpm-lock.yaml` and nothing else:

```yaml
  apps/companion:
    dependencies:
      chokidar:
        specifier: 5.0.0
        version: 5.0.0

  chokidar@5.0.0:
    resolution: {integrity: sha512-TQMmc3w+5AxjpL8iIiwebF73dRDF4fBIieAqGn9RGCWaEVwQ6Fb2cGe31Yns0RRIzii5goJ1Y7xbMwo1TxMplw==}
    engines: {node: '>= 20.19.0'}

  readdirp@5.1.1:
    resolution: {integrity: sha512-Kko+Y5XQ6fM+Ce3dq3m9YGxnacYZYl9cA1wZjaF3Vbry2L3i1qVg8+CAgNPsXRArPMUMCaOR7oa9Nqntc43JKA==}
    engines: {node: '>= 20.19.0'}
```

`readdirp@5.1.1` is chokidar's only transitive dependency. Two packages, no peer conflicts, no build scripts
(installed with `--ignore-scripts`). Both declare `node >= 20.19.0`; the pinned runtime is 24.20.0.

**That lockfile change is deliberately NOT committed to `agent/aditya-jee/w0`.** It exists only as an
uncommitted proposal in the composite worktree
(`PROPOSED-lockfile-delta-for-aditya-1.patch`), because `pnpm-lock.yaml` is a root file owned by
Coordinator 1 / Aditya. Neither the candidate nor any moving tip was merged into this branch.

Adding `apps/companion/package.json` also brings the package into the root `oxlint` scope for the first
time. It was the only package in the candidate producing findings; those are fixed, and
`oxlint --deny-warnings apps packages` now exits 0 with the package overlaid.
