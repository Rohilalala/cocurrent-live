# Isolated worktree setup

Run these commands one at a time from the local cocurrent-live repository after the planning commit exists. No parallel source work starts before isolation. Worktree paths are siblings of the repository, not nested application directories.

~~~sh
git status --short
git rev-parse main
git worktree add -b agent/aditya ../wt-aditya main
git worktree add -b agent/aditya-jee ../wt-aditya-jee main
git worktree add -b agent/satyam ../wt-satyam main
git worktree add -b agent/priyanshu ../wt-priyanshu main
git worktree add -b agent/aayush ../wt-aayush main
git worktree list
~~~

These setup commands are provided for kickoff; they have not been run by preparation. If a branch/path already exists, inspect it and reuse only after confirming ownership; never delete or force-reset it.

Each agent runs in its own worktree, reads root/local AGENTS.md and records the actual cwd and base SHA. Worktrees do not inherit ignored dependencies; install the accepted lockfile after FND-01. Shared database tests need unique resources.

Do not check out the same branch in two worktrees. Do not force-push, rewrite accepted commits, clean another worktree or mount participant directories writable in test runners.

## Integration
Coordinator issues prompts/INTEGRATE.md filled with exact accepted commit IDs and target branch. Keep primary main available for the human. Use a separate integration worktree if needed; create it before work begins.
For local accepted work, use controlled merge/cherry-pick per coordinator instructions and rerun root gates. Never assume that individually green branches compose. No GitHub PR auto-merge.

## Cross-machine alternative
Use a copy or Git bundle of the accepted baseline and a unique agent branch on each machine. At return, supply branch bundle plus exact base/head SHAs. The coordinator checks ancestry and duplicate patches before integrating. Do not rely on a local absolute path existing on another machine.
