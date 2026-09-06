# Current worktree topology

There are SIX development sessions across four laptops. Aditya, Aditya Jee and Aditya 2 share one local Git repository but have three separate worktrees, branches, indexes and ignored runtime directories. Satyam, Priyanshu and Aayush each use their own laptop clone/worktree. Preparing a worktree does not start its native agent.

Aditya and Aditya Jee retain foundation commit 460da9252808ad564384b509b48eef2218b08c5c unless a later reviewed integration explicitly changes it. New sessions resolve tag launch-v0.2.1 to their exact base SHA. The newer tag contains coordination/report updates and descends from the original runtime foundation. Do not reset existing work to the tag merely to synchronize documents.

Branches: agent/aditya/w0, agent/aditya-jee/w0, agent/aditya-2/w0, agent/satyam/w0, agent/priyanshu/w0 and agent/aayush/w0. Create no duplicate branch/worktree when one already exists. Aditya 2 uses development API 4360, isolated DB 5438 and Compose project cc-aditya-2. These are conventions; no service is running simply because a port number is assigned.

The coordinator creates the third local worktree. Other-laptop agents follow their complete prompts to clone the public repository and create their own worktree. Never share writable node_modules, .env, local SQLite, sockets, cache or native credentials. Shared Git objects/refs do not make working files shared; do not copy another agent's uncommitted files or merge their branch without a reviewed dispatch.

Cross-laptop source requires a Git bundle or an explicitly authorized branch push with actual write access. Public clone access is read-only. Reports contain exact source identity plus transport, not just prose. No force push, destructive reset, automatic PR merge or silent ownership takeover.
