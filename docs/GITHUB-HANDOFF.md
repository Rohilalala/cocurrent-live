# GitHub and cross-laptop handoff

Repository: https://github.com/Rohilalala/cocurrent-live. Visibility: public, as authorized by the owner. First implementation baseline: `460da9252808ad564384b509b48eef2218b08c5c`, tag `planning-v0.2.0`.

## Getting the correct source
Clone the repository on each of the three other laptops and follow that agent's complete W0 prompt for creating its isolated branch/worktree from the exact baseline. Aditya and Aditya Jee already have separate worktrees sharing the coordinator laptop's local repository. Do not create duplicate worktrees or reset their branches when main receives launch documentation.

## Returning work
Every agent returns the standard readable and schema-valid JSON report with exact implementation SHA, base, tests and remaining gates. A commit SHA identifies source but does not move its Git objects between laptops. Without authorized write access, create a local Git bundle for the agent's branch and send the bundle file through the human. A later explicit dispatch can authorize pushing only that agent's branch if write access exists. Never paste tokens into prompts or share the owner's GitHub credential across laptops.

The coordinator imports/reviews exact commits in an isolated integration worktree, runs relevant checks and decides acceptance. Public visibility gives the other laptops read/clone access, not collaborator push permission. GitHub handles for collaborators have not been provided; this publication does not send invitations or contact anyone.

No auto-merge or deployment. The repository contains a serious implementation foundation, not a finished Cocurrent product. No open-source license has been selected by the owner; publication alone does not select one.
