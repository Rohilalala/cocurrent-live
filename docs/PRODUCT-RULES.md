# Non-negotiable product rules

R01. Human intent is authoritative but must be resolved to approved records before Cocurrent grants canStart. A native agent may propose a mapping; the server validates it. A missing or refused canStart never holds up work (R19).

R02. Approved specification, declared intent, observed snapshot and verification candidate are separate versioned objects. No transition implicitly edits another object.

R03. Requirements JSON exists for stable IDs, explicit typed dependencies, provenance, deterministic routing and validation. It is not a prompt dump, a code index or a secret source of inferred truth.

R04. Only the project's designated approver can approve or reject specification/contract revisions: one PM or engineer of the project, appointed by a company admin, with every appointment recorded. Approval is a signed-in human act in the company dashboard with a password re-check, bound to proposal digest and expected active revision. Sessions and device credentials may request approval but never approve, reject, or change members, roles, the approver or settings; an agent boolean is insufficient. (Amended 2026-09-24 by docs/company-dashboard/SPEC.md D2 and D3.)

R05. New context includes task, implementing requirements, affected components, provided/consumed contracts, governing constraints/decisions and acceptance/check mappings. Relevant global constraints must be explicitly tagged global. Never silently truncate mandatory records.

R06. Native skills instruct the agent to load context before the first edit and at supported checkpoints; nothing waits for it (R19). Human and native client remain in control. The MCP protocol alone does not inject arbitrary instructions into an already running agent.

R07. Chokidar notices filesystem events. Reconciliation establishes what actually exists. Git classifies text assembly; compilers and approved tests establish only their respective properties. None alone discovers complete product meaning.

R08. No external inference or background AI. Manual conversion and task interpretation use the user's existing native allowance. Additional context and tool handling still consume native tokens.

R09. Every pass is attached to exact epoch, ordered participant snapshot identities, spec revision, runner image and check-profile digest. On any relevant change, that pass becomes historical.

R10. Session claims and leases are advisory coordination. Overlap requires explicit resolution before canStart; the watcher cannot stop all filesystem writes. Offline or bypassed work cannot be called coordinated.

R11. Pending/unapproved contract changes never become active context. Alert affected consumers to a proposal, but continue to label the old approved contract as authoritative until approval.

R12. Source transport is project-scoped and authenticated. Never transfer .env, .git, credentials, native transcripts or unrelated files. No model credentials are requested.

R13. New projects may load context before tests/builds exist. Their verification state is setup_required. Green appears only after an approved executable profile and exact candidate pass.

R14. No auto-merge, no deployment and no silent source mutation. The product runner uses private Git objects and ephemeral execution directories.

R15. Automatic work is limited to explicitly paired/bound sessions, approved paths and fixed check profiles. No arbitrary command execution from JSON, file content or agent tool arguments.

R16. Limit handling is user-mediated. A paused agent writes memory/checkpoint and relinquishes scope. Cocurrent does not observe a 5-hour provider quota or move credentials between accounts.

R17. Findings must name affected task/contract/file, evidence, revision, severity and action. Debounce transients; deduplicate by stable finding key; clear findings only with newer relevant evidence.

R18. Requirements graph coverage is as good as approved mappings and source completeness. Unmapped files and untested criteria remain visible gaps, not inferred success.

R19. Cocurrent never stops a prompt, a tool or a save, whatever fails. While nothing is new it adds nothing to the agent's conversation. A session it stops protecting is told so in one line, once, and told once when it is protected again; silence never stands for safety. This replaces the earlier rule that work waits for approved context. (Product owner, 2026-12-29.)
