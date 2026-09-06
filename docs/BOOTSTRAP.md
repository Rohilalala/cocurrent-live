# Installation, pairing and verification setup boundary

These are implementation requirements for the initial installer, not commands that exist in the planning scaffold. Aditya and Satyam implement the secure setup jointly; Aditya owns server auth/profile storage, Satyam owns native configuration, and the companion owns its local binding.

## Human-operated setup

The operator starts the private server and creates the first local administrator/device enrollment capability. The human uses the shipped local terminal setup flow to redeem a one-time invite, choose the private HTTPS server and repository root, and store its device credential with owner-only permissions. Secrets are entered in the terminal, not pasted into a native model prompt or MCP argument. This is the installation exception to the command-driven product workflow. The project.join MCP tool takes only projectId and binds an already paired member device.

The setup CLI must present target server identity/TLS trust, intended project, worktree root and allowed source paths before enrolling. It must not read native Claude/Codex auth files. An operator can create/revoke invites/devices through this local administrative setup boundary; no public multi-tenant account system is in scope. The exact CLI executable is supplied by FND-01/CAP-02 and recorded in installation docs after testing, not guessed here.

FND-01 status: the setup/pairing CLI does NOT exist yet, and neither does a device credential store. The server's operation boundary therefore requires a bearer credential to be present but cannot verify one; a present token is never treated as authenticated, and every operation is refused with CAPABILITY_MISSING. No enrollment, invite or device record can be created today. The only executables FND-01 supplies are `pnpm migrate` (apply schema) and the API's `/healthz` and `/readyz` endpoints.

## Profile and baseline setup

The operator builds an offline runner image and stores a candidate profile matching specs/check-profile.schema.json in the server's profile registry. A profile contains only fixed allowed commands, immutable image/fixture digests, acceptance mapping and resource bounds; source tests cannot edit the trusted acceptance bundle. Profiles are immutable by digest. Preparing a profile does not activate it.

The lead invokes the project configure command with baselineCommit, profileId and expectedConfigurationRevision. The native confirmation shows the exact baseline, profile/image/fixture hashes, allowed checks, limits and affected sessions. Server checks lead identity, source object availability and profile validity before confirmation; approval is single-use and compare-and-swap. Activation creates a new epoch, invalidates prior candidate evidence and requires all sessions to reconcile. It never modifies a user's branch or silently fetches arbitrary URLs from model input.

An initial project may have approved requirements while no profile exists; then it can supply context but verification is setup_required. A configure failure cannot create a partially active epoch. A snapshot cannot choose its own base or test commands independently of active configuration.

## Schema and migration bootstrap

Migrations are ordered, forward-only `.sql` files in apps/server/migrations, applied inside one transaction under a PostgreSQL advisory lock, with each applied file's SHA-256 recorded in `cocurrent_migrations`. Editing a file after it has been applied is refused: migrations are append-only, so a schema change is always a new file. `pnpm migrate` exits 2 when no database is configured and 1 when a migration fails; it never guesses a connection.

Readiness is deliberately stricter than liveness. `/readyz` fails while configuration is incomplete, the database is unreachable, or the applied schema version is behind the migrations on disk, so a freshly started API on an unmigrated database reports not_ready instead of accepting coordination traffic. Verify against a dedicated empty database before pointing it at anything holding approved history, and take the backup described in docs/OPERATIONS.md first.

## Runtime transport

Device API calls are authenticated and project-scoped. Events include explicit projectId query with membership checks. Heartbeat is an automatic companion endpoint, not a user slash action. Blob namespace uses the authenticated binding plus verified project/session headers; validate those selectors server-side. Worker result writes use a trusted service identity/internal service call, not a member MCP tool. The runner receives private blob volume references scoped by authorized candidate inputs and cannot select another project's arbitrary files.

## Trusted check entrypoint invariant

Resolve profile commands from the immutable acceptance harness root (for example /checks in the runner image), using its trusted package.json, lockfile, compiler/test configuration and scripts. Candidate source is mounted separately at /candidate and is the subject under test. Never resolve `pnpm test:integration` from a participant-editable package.json: changing that script to `true` must not manufacture a pass. The harness explicitly imports/compiles the candidate source through reviewed paths and keeps its expected assertions read-only. A candidate lockfile/dependency change requires a new approved image/profile before verification. RUN-02 must include a negative case which tampers with candidate package scripts and test configuration while the trusted failing assertion still fails.
