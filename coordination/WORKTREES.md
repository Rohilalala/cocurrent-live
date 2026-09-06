# Clone and worktree topology

The human first publishes this foundation and supplies a remote URL plus exact foundation SHA. Do not guess a URL, use an old repository or assume origin/main matches the dispatched commit. A tag named planning-v0.2.0 is a convenient marker only if the human also publishes that tag. The supplied exact commit is authoritative.

## Shared laptop: Aditya and Aditya Jee
Use ONE primary clone, e.g. a human-chosen `cocurrent-live` directory, and TWO sibling worktrees. Keep the primary checkout idle during parallel work. From that primary clone, verify the supplied foundation commit exists with `git show --no-patch <supplied-sha>`, then execute the following after replacing the angle-bracket SHA with the actual value (never paste placeholders as literal commands):

```sh
git worktree add ../cocurrent-aditya -b agent/aditya/w0 <supplied-sha>
git worktree add ../cocurrent-aditya-jee -b agent/aditya-jee/w0 <supplied-sha>
git worktree list
```

Launch Aditya's native AI with working directory cocurrent-aditya; launch Aditya Jee's in cocurrent-aditya-jee. Their working directories, branches and native sessions MUST differ. Worktrees share Git objects and refs, so do not use the same branch or run common-repository maintenance during active work. Never change directories into the other agent's worktree to patch a dependency.

Separate node_modules installs, .env, .cocurrent-local DB/socket/cache/logs and Compose project names. Use cc-aditya versus cc-aditya-jee. Default development API ports 4310 versus 4320; isolated PostgreSQL ports 5433 versus 5434. A shared pnpm cache managed normally by pnpm is okay; shared writable node_modules or runtime SQLite is not. Both may intentionally connect to the same shared PRODUCT server, but must enroll as distinct worktree/native sessions.

## Other laptops
Satyam, Priyanshu and Aayush each clone the same published repository on their own laptop. Each verifies the supplied base SHA and creates a local implementation worktree with their own `agent/<id>/w0` branch using the same pattern. Machine-group IDs are in STATE.json. A local worktree path has no meaning on another laptop; source sharing requires Git transport.

## Source transport
Agents may commit their assigned branch locally. A later dispatch may set pushAllowed=true for that agent branch after the human has published the remote. Without that authorization, export a Git bundle of the branch and provide the bundle file to the human. A report includes exact base/head SHA, branch, source transport and changed paths. Pasted prose is not an implementation artifact.

The coordinator fetches/imports source into an isolated integration worktree, reviews exact commits and tests combined changes. No automatic merge of PRs. Once accepted, publish a new shared baseline only under explicit authorization; next wave receives that exact SHA. Agents fetch it and create their next-wave worktree/branch from it. Do not rebase/reset dirty work, force-push, delete worktrees or silently reuse stale branches. If a branch already exists, inspect it and report its state instead of recreating it destructively.
