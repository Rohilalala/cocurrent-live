# Live integration pipeline

## Three levels of evidence
1. Coordination risk: task/path overlap, out-of-scope saves, stale context or a touched approved contract. Cheap and immediate; overlap is a warning/risk, not proof of a Git conflict.
2. Text assembly: private Git assembly of complete participant snapshots against the same baseline. A conflict is evidence that that selected assembly cannot be produced automatically. A clean assembly says nothing about API behavior.
3. Configured correctness checks: TypeScript compilation, approved contract assertions and deterministic integration tests over the assembled tree. These catch different-file incompatibilities which Git cannot see. They prove only the executed acceptance coverage.

## Candidate selection
Use latest acknowledged snapshots for active, fresh sessions on the same epoch and approved context revision. The two-session demo requires both designated participants; if either is missing, return incomplete. For five sessions, show included and excluded identities with reasons and never display an unqualified project-wide green when an expected participant is absent. Snapshot hashes sorted by session ID, epoch, spec revision, immutable check-profile digest, runner-image digest and policy version define the candidate identity.

Each accepted relevant snapshot supersedes queued older candidates; cancel a running obsolete job when supported, otherwise let it finish as historical and schedule the latest. Debounce to avoid starting a full pipeline on every keystroke. Keep one expensive job active on the 16GB host and bounded queue length (latest candidate plus one in-flight). A database uniqueness constraint deduplicates identities; a worker retry has a separate attempt ID.

## Private assembly algorithm
Prepare a private bare Git object store containing B. For each overlay create a private index from B, write validated blobs/deletions/modes and form a synthetic commit parented by B. Assemble in stable session-ID order using merge-tree or equivalent private-tree operations; aggregate commits preserve ancestry to B. Never write a synthetic ref/index into a participant's checkout. If two overlays contain identical changes, deduplicate naturally; different changes to the same lines create a conflict finding. Three-way tests must prove that independent cumulative changes survive the chosen ancestry construction. Do not claim all pairwise compatibility from one arbitrary ordering.

A path one participant saved must come out of the assembly exactly as saved, and nothing nobody saved may change: where Git would follow one participant's rename and move another's edit, the assembly is a conflict. A file added to a folder that another participant renamed stays where it was saved. A saved name Git will not store (`git~1`, `.git.`) refuses the run.

## Check profile
The project lead approves a profile containing an immutable runner image digest, fixed executable plus argv arrays, relative working directories, check IDs/acceptance mappings, timeouts, CPU/memory/PID limits and test fixture digest. No shell strings from a graph/model request. Install dependencies during an operator-controlled image build; runtime checks use offline preinstalled dependencies and disabled network. A lockfile/profile mismatch yields setup_required, not an automatic internet-enabled install.

What the runner accepts (`checkProfileViolation`, `apps/runner/src/demo-runner.ts`): exactly one command, `/usr/local/bin/node` with a `.mjs` harness under `/checks` that is one of the trusted files, then `--candidate /candidate`; at least one acceptance id, none twice; an image pinned by `sha256:` digest, the digest of the configured `imageRef`, built for the daemon's platform; the fixed isolation of SECURITY.md "Test isolation"; and limits up to 10 minutes, 1 MiB of output, 4 GiB of memory, 4 CPUs, 1,024 processes and 2 GiB of scratch. The maximums are ceilings: the operator picks the values and the approver approves them with the digest. The project may hold 50,000 files, 25 MiB each, 1 GiB together. The published schema's `pnpm` form can be approved but never runs.

When the trusted folder has a `check.json` at its top, the runner also requires that it can be run, and lays the project out as it says. The starting harness is `apps/runner/src/check-harness.mjs` (its header says how to use it): the participants' listed source paths and the operator's copies of everything else, mounted read-only, commands run one after another with only the named folders writable, and a pass only when each ends with 0 and shows that it ran. With a `check.json`, a run whose commands passed while something saved was not looked at is `incomplete` and names it (CONFIGURATION.md).

The harness is the same for every language (`apps/runner/recipes`, CONFIGURATION.md "Other languages"): the image holds Node beside the language's tools, `/usr/local/bin/node` stays the only accepted executable, a command proves it ran by a Jest, Vitest or JUnit XML report, and a built program runs only from a folder `check.json` names under `runnable`.

Initial TS profile: `pnpm typecheck`, `pnpm test:contracts`, `pnpm test:integration` after the fixture project implements those scripts. This is a contract for the fixture, not a claim those commands currently exist. Preserve trusted acceptance tests outside participant overlays and mount them read-only; developer tests may supplement but cannot silently replace lead-approved acceptance checks. Any intentional acceptance/profile change requires new approval and invalidates prior evidence.

## Status and findings
queued -> assembling -> conflict OR checking -> passed/failed; any active state can become cancelled/superseded; missing prerequisites yield incomplete/setup_required. Store candidate inputs, attempt, actual exits, durations, bounded logs, coverage and excluded participants. Never clear a current failure using an older pass. Events may arrive out of order; consumers compare revisions and candidate identities.

A useful finding says: `ctr.email: frontend expects email; assembled backend response omits email. account-integration failed for candidate X (sessions A:7, B:9), spec 3. Update implementation or propose a contract revision.` It must not say a requirement is violated unless an actual mapped check or explicit declaration supports the claim.

## Trusted check entrypoint invariant
Resolve profile commands from the immutable acceptance harness root (for example /checks in the runner image), using its trusted package.json, lockfile, compiler/test configuration and scripts. Candidate source is mounted separately at /candidate and is the subject under test. Never resolve `pnpm test:integration` from a participant-editable package.json: changing that script to `true` must not manufacture a pass. The harness explicitly imports/compiles the candidate source through reviewed paths and keeps its expected assertions read-only. A candidate lockfile/dependency change requires a new approved image/profile before verification. RUN-02 must include a negative case which tampers with candidate package scripts and test configuration while the trusted failing assertion still fails.

## Implementation ownership
Aditya 2 owns apps/runner: private Git assembly, trusted harness execution, cancellation and runner evidence. Priyanshu owns packages/analysis: deterministic findings and reproducible verification cases. Aditya owns server scheduling/shared types. Interfaces move through review; no shared write ownership is implied by cross-component tests.
