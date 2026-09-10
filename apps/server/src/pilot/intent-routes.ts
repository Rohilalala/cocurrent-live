import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { Pool, PoolClient } from "pg";
import {
  PILOT_INTENT_LIMITS,
  PILOT_INTENT_PHASES,
  PILOT_TERMINAL_INTENT_PHASES,
  canonicalHash,
  type PilotDeclaredScope,
  type PilotIntentDecision,
  type PilotIntentPhase,
  type PilotWorkIntent,
} from "@cocurrent/contracts";
import { requireDevice, type DeviceActor } from "./auth.js";
import { consumeRateLimit } from "./auth.js";
import { conflict, forbidden, invalid, notFound } from "./errors.js";
import {
  compareAgainstActive,
  decideCoordinatedStart,
  parseDeclaredScope,
  scopesOverlap,
  type ActiveClaim,
} from "./intents.js";
import {
  bodyObject,
  ok,
  recordActivity,
  rejectUnknown,
  requireString,
  requireUuid,
  type PilotDeps,
} from "./routes.js";
import { resolveProjectActor } from "./project-routes.js";

/**
 * Declared work intent: the routes.
 *
 * Identity always comes from the credential. A declaration body carries no
 * project, member, user or role and is refused if it does, so one session can
 * neither declare on another's behalf nor claim a role it does not hold.
 *
 * A declaration is a CLAIM. It never becomes evidence, never becomes approval,
 * and `coordinatedStart: false` never means "you may not edit" — nothing here
 * can stop a filesystem write, and saying otherwise is the claim R10 forbids.
 */

interface IntentRow {
  readonly id: string;
  readonly project_id: string;
  readonly session_key: string;
  readonly member_id: string;
  readonly user_id: string;
  readonly username: string;
  readonly task_role: string;
  readonly summary: string;
  readonly phase: PilotIntentPhase;
  readonly progress: string;
  readonly paths: string[];
  readonly components: string[];
  readonly contracts: string[];
  readonly symbols: Record<string, string>;
  readonly base_context_revision: number;
  readonly revision: number;
  readonly request_id: string;
  readonly request_hash: string;
  readonly created_at: Date;
  readonly updated_at: Date;
  readonly lease_expires_at: Date;
  readonly ended_at: Date | null;
  readonly ended_reason: "finished" | "released" | "pm_released" | null;
}

const INTENT_SELECT = `
  SELECT i.id, i.project_id, i.session_key, i.member_id, i.user_id, u.username,
         i.task_role, i.summary, i.phase, i.progress,
         i.paths, i.components, i.contracts, i.symbols,
         i.base_context_revision, i.revision, i.request_id, i.request_hash,
         i.created_at, i.updated_at, i.lease_expires_at, i.ended_at, i.ended_reason
    FROM pilot_work_intents i
    JOIN pilot_users u ON u.id = i.user_id`;

const scopeOf = (row: IntentRow): PilotDeclaredScope => ({
  paths: row.paths,
  components: row.components,
  contracts: row.contracts,
  symbols: row.symbols,
});

/**
 * `stale` says the lease was not refreshed within its window. It says NOTHING
 * about whether that session's process is still running or still editing, and
 * the claim keeps being compared exactly as a fresh one is.
 */
const leaseStateOf = (row: IntentRow, now: Date): "active" | "stale" =>
  row.lease_expires_at.getTime() > now.getTime() ? "active" : "stale";

const claimOf = (row: IntentRow, now: Date): ActiveClaim => ({
  intentId: row.id,
  sessionKey: row.session_key,
  memberId: row.member_id,
  username: row.username,
  taskRole: row.task_role,
  summary: row.summary,
  phase: row.phase,
  scope: scopeOf(row),
  leaseState: leaseStateOf(row, now),
});

/**
 * Render one intent for a specific reader.
 *
 * The task summary and the declared scope are project-visible: coordination is
 * the point. The agent-written PROGRESS narrative is not — it goes to its
 * author, to a PM, and to a session whose own declared scope overlaps this one,
 * which is precisely the set of readers the update is about. Everyone else gets
 * `null`, not a truncation, so a reader can tell "nothing written" from "not
 * yours to read".
 */
function intentPayload(row: IntentRow, now: Date, progressVisible: boolean): PilotWorkIntent {
  return {
    intentId: row.id,
    projectId: row.project_id,
    sessionKey: row.session_key,
    memberId: row.member_id,
    username: row.username,
    taskRole: row.task_role,
    summary: row.summary,
    phase: row.phase,
    progress: progressVisible ? row.progress : null,
    scope: scopeOf(row),
    baseContextRevision: row.base_context_revision,
    revision: row.revision,
    declaredAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    leaseExpiresAt: row.lease_expires_at.toISOString(),
    leaseState: leaseStateOf(row, now),
    endedAt: row.ended_at?.toISOString() ?? null,
    endedReason: row.ended_reason,
  };
}

/** Every claim that has not explicitly ended, expired or not. */
async function liveIntents(db: { query: Pool["query"] }, projectId: string): Promise<IntentRow[]> {
  const res = await db.query<IntentRow>(
    `${INTENT_SELECT} WHERE i.project_id = $1 AND i.ended_at IS NULL
      ORDER BY i.updated_at DESC, i.id`,
    [projectId],
  );
  return res.rows;
}

/**
 * Canonical content of a declaration, for idempotency.
 *
 * CONTENT only. The transport credential, the requestId itself and the
 * expected-revision checks are all excluded: those are authentication and
 * concurrency control, not what the session declared. The fields are listed
 * explicitly rather than spread, because the canonical encoder refuses an
 * absent optional and a spread would carry one in.
 */
const declarationHash = (input: Declaration): string =>
  canonicalHash({
    sessionKey: input.sessionKey,
    summary: input.summary,
    phase: input.phase,
    progress: input.progress,
    scope: input.scope,
  });

interface Declaration {
  readonly requestId: string;
  readonly sessionKey: string;
  readonly summary: string;
  readonly phase: PilotIntentPhase;
  readonly progress: string;
  readonly scope: PilotDeclaredScope;
  readonly expectedContextRevision: number | undefined;
  readonly expectedRevision: number | undefined;
}

function parseDeclaration(body: Record<string, unknown>): Declaration {
  rejectUnknown(body, [
    "requestId",
    "sessionKey",
    "summary",
    "phase",
    "progress",
    "scope",
    "expectedContextRevision",
    "expectedRevision",
  ]);
  const phase = body.phase;
  if (typeof phase !== "string" || !PILOT_INTENT_PHASES.includes(phase as PilotIntentPhase)) {
    throw invalid(`phase must be one of ${PILOT_INTENT_PHASES.join(", ")}`);
  }
  let progress = "";
  if (body.progress !== undefined) {
    if (typeof body.progress !== "string") throw invalid("progress must be a string");
    if (body.progress.length > PILOT_INTENT_LIMITS.maxProgressChars) {
      throw invalid(`progress exceeds ${String(PILOT_INTENT_LIMITS.maxProgressChars)} characters`);
    }
    progress = body.progress.trim();
  }
  const expected = (field: "expectedContextRevision" | "expectedRevision"): number | undefined => {
    const value = body[field];
    if (value === undefined) return undefined;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
      throw invalid(`${field} must be a non-negative integer`);
    }
    return value;
  };
  return {
    requestId: requireString(body, "requestId", PILOT_INTENT_LIMITS.maxRequestIdChars),
    sessionKey: requireString(body, "sessionKey", PILOT_INTENT_LIMITS.maxRequestIdChars),
    summary: requireString(body, "summary", PILOT_INTENT_LIMITS.maxSummaryChars),
    phase: phase as PilotIntentPhase,
    progress,
    scope: parseDeclaredScope(body.scope ?? {}),
    expectedContextRevision: expected("expectedContextRevision"),
    expectedRevision: expected("expectedRevision"),
  };
}

/** The decision body shared by the declare and read routes. */
function decisionFor(
  row: IntentRow,
  others: readonly IntentRow[],
  contextRevision: number,
  now: Date,
): PilotIntentDecision {
  const mine = scopeOf(row);
  const conflicts = compareAgainstActive(
    mine,
    others.filter((o) => o.id !== row.id).map((o) => claimOf(o, now)),
  );
  /*
   * A claim that has ended holds no lease at all, so a finished session is
   * never reported as eligible to start.
   */
  const hasLiveLease = row.ended_at === null && leaseStateOf(row, now) === "active";
  const decision = decideCoordinatedStart(hasLiveLease, conflicts);
  return {
    intent: intentPayload(row, now, true),
    conflicts,
    scopeEligibility: decision.scopeEligibility,
    coordinatedStart: decision.coordinatedStart,
    reasons: decision.reasons,
    contextRevision,
    serverTime: now.toISOString(),
  };
}

export function registerIntentRoutes(app: FastifyInstance, deps: PilotDeps): void {
  const { pool } = deps;

  /* ------------------------------------------------------------- declare */

  app.post("/work-intents", async (req, reply) => {
    const device = await requireDevice(pool, req);
    await consumeRateLimit(
      pool,
      `work-intents:${device.deviceId}`,
      PILOT_INTENT_LIMITS.maxDeclarationsPerDevicePerMinute,
      60,
      60,
      "too many intent declarations; slow down",
    );
    const declaration = parseDeclaration(bodyObject(req));
    const hash = declarationHash(declaration);

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const row = await applyDeclaration(client, device, declaration, hash);
      const project = await client.query<{ context_revision: number }>(
        "SELECT context_revision FROM pilot_projects WHERE id = $1",
        [device.projectId],
      );
      const contextRevision = project.rows[0]?.context_revision ?? 0;
      const others = await liveIntents(client, device.projectId);
      await client.query("COMMIT");

      const now = new Date();
      const body = decisionFor(row, others, contextRevision, now);
      await recordActivity(pool, {
        projectId: device.projectId,
        action: "intent.declared",
        actorKind: "device",
        actorId: device.deviceId,
        actorLabel: device.deviceName,
        subjectRef: `intent:${row.id}`,
        detail: {
          phase: row.phase,
          revision: row.revision,
          conflicts: body.conflicts.length,
          coordinatedStart: body.coordinatedStart,
        },
      });
      return ok(reply, body, row.revision === 1 ? 201 : 200);
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  });

  /* ---------------------------------------------------- this session's own */

  /**
   * Reconnect path. After a restart a session asks what its own claim is and
   * what has since overlapped it, rather than assuming its local copy is still
   * true.
   */
  app.get("/work-intents/current", async (req, reply) => {
    const device = await requireDevice(pool, req);
    const query = (req.query ?? {}) as { sessionKey?: unknown };
    const sessionKey =
      typeof query.sessionKey === "string" && query.sessionKey !== "" ? query.sessionKey : null;
    if (sessionKey === null) throw invalid("sessionKey is required");

    const res = await pool.query<IntentRow>(
      `${INTENT_SELECT} WHERE i.project_id = $1 AND i.session_key = $2 AND i.ended_at IS NULL`,
      [device.projectId, sessionKey],
    );
    const row = res.rows[0];
    if (row === undefined) throw notFound("this session has no live declared intent");
    if (row.member_id !== device.memberId) {
      /* Indistinguishable from absent: a caller may not probe another session. */
      throw notFound("this session has no live declared intent");
    }
    const project = await pool.query<{ context_revision: number }>(
      "SELECT context_revision FROM pilot_projects WHERE id = $1",
      [device.projectId],
    );
    const others = await liveIntents(pool, device.projectId);
    return ok(reply, decisionFor(row, others, project.rows[0]?.context_revision ?? 0, new Date()));
  });

  /* ---------------------------------------------------------- project view */

  app.get<{ Params: { projectId: string } }>(
    "/projects/:projectId/work-intents",
    async (req, reply) => {
      const projectId = requireUuid(req.params.projectId, "projectId");
      const actor = await resolveProjectActor(deps, req, projectId, "either", false);
      const rows = await liveIntents(pool, projectId);
      const project = await pool.query<{ context_revision: number }>(
        "SELECT context_revision FROM pilot_projects WHERE id = $1",
        [projectId],
      );
      const now = new Date();
      const isPm = actor.access.membership?.authority === "pm" || actor.isProductAdmin;
      const viewerMemberId = actor.access.membership?.memberId ?? null;
      /* The reader's OWN live scopes decide which progress notes are about them. */
      const mine = rows.filter((r) => r.member_id === viewerMemberId);
      return ok(reply, {
        intents: rows.map((row) => {
          const own = row.member_id === viewerMemberId;
          const affected = mine.some(
            (m) => m.id !== row.id && scopesOverlap(scopeOf(m), scopeOf(row)),
          );
          return intentPayload(row, now, isPm || own || affected);
        }),
        contextRevision: project.rows[0]?.context_revision ?? 0,
        serverTime: now.toISOString(),
      });
    },
  );

  /* -------------------------------------------------------------- release */

  /**
   * A PM releases someone else's claim.
   *
   * This is the explicit resolution path an unrefreshed lease needs: without
   * it an abandoned claim would keep warning forever, and expiry alone must
   * never be treated as the participant having stopped.
   */
  app.post<{ Params: { projectId: string; intentId: string } }>(
    "/projects/:projectId/work-intents/:intentId/release",
    async (req, reply) => {
      const projectId = requireUuid(req.params.projectId, "projectId");
      const intentId = requireUuid(req.params.intentId, "intentId");
      const actor = await resolveProjectActor(deps, req, projectId, "either", true);
      if (actor.access.membership?.authority !== "pm" && !actor.isProductAdmin) {
        throw forbidden("only a PM may release another session's claim");
      }
      /*
       * Two statements, not one data-modifying CTE: a CTE's own writes are not
       * visible to the rest of the same query, so a joined SELECT beside it
       * would read the row as it was BEFORE the release.
       */
      const updated = await pool.query<{ id: string }>(
        `UPDATE pilot_work_intents
            SET phase = 'released', ended_at = now(), ended_reason = 'pm_released',
                revision = revision + 1, updated_at = now()
          WHERE id = $1 AND project_id = $2 AND ended_at IS NULL
          RETURNING id`,
        [intentId, projectId],
      );
      if (updated.rows[0] === undefined) {
        throw notFound("no live claim with that id in this project");
      }
      const res = await pool.query<IntentRow>(`${INTENT_SELECT} WHERE i.id = $1`, [intentId]);
      const row = res.rows[0];
      if (row === undefined) throw notFound("no live claim with that id in this project");
      await recordActivity(pool, {
        projectId,
        action: "intent.released",
        actorKind: actor.kind,
        actorId: actor.kind === "device" ? (actor.deviceId ?? actor.userId) : actor.userId,
        actorLabel: actor.username,
        subjectRef: `intent:${row.id}`,
        detail: { sessionKey: row.session_key, reason: "pm_released" },
      });
      return ok(reply, { intent: intentPayload(row, new Date(), true) });
    },
  );
}

/**
 * Create or advance this session's single live claim, inside the caller's
 * transaction.
 *
 * Idempotency is content-based: replaying a requestId with identical canonical
 * content is a no-op that returns the existing state, and replaying it with
 * DIFFERENT content is a conflict rather than a silent second write. A requestId
 * that has already been superseded is no longer remembered — an
 * `expectedRevision` is what protects a stale retry, which is why it exists.
 */
async function applyDeclaration(
  client: PoolClient,
  device: DeviceActor,
  declaration: Declaration,
  hash: string,
): Promise<IntentRow> {
  const replay = await client.query<IntentRow>(
    `${INTENT_SELECT} WHERE i.project_id = $1 AND i.request_id = $2 FOR UPDATE OF i`,
    [device.projectId, declaration.requestId],
  );
  const previous = replay.rows[0];
  if (previous !== undefined) {
    if (previous.request_hash !== hash) {
      throw conflict("this requestId was already used with different content");
    }
    if (previous.session_key !== declaration.sessionKey || previous.member_id !== device.memberId) {
      throw conflict("this requestId belongs to another session");
    }
    return previous;
  }

  const project = await client.query<{ context_revision: number }>(
    "SELECT context_revision FROM pilot_projects WHERE id = $1",
    [device.projectId],
  );
  const contextRevision = project.rows[0]?.context_revision;
  if (contextRevision === undefined) throw notFound("no such project");
  if (
    declaration.expectedContextRevision !== undefined &&
    declaration.expectedContextRevision !== contextRevision
  ) {
    throw conflict(
      `the project context has moved to revision ${String(contextRevision)}; re-read it and declare again`,
    );
  }

  const liveRes = await client.query<IntentRow>(
    `${INTENT_SELECT} WHERE i.device_id = $1 AND i.session_key = $2 AND i.ended_at IS NULL
     FOR UPDATE OF i`,
    [device.deviceId, declaration.sessionKey],
  );
  const live = liveRes.rows[0];
  const terminal = PILOT_TERMINAL_INTENT_PHASES.includes(declaration.phase);

  if (live === undefined) {
    if (declaration.expectedRevision !== undefined && declaration.expectedRevision !== 0) {
      throw conflict("this session holds no live claim; declare with no expectedRevision");
    }
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO pilot_work_intents
         (id, project_id, device_id, member_id, user_id, session_key, task_role,
          summary, phase, progress, paths, components, contracts, symbols,
          base_context_revision, revision, request_id, request_hash,
          lease_expires_at, ended_at, ended_reason)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb,
               $15, 1, $16, $17,
               now() + make_interval(secs => $18::int),
               CASE WHEN $19::boolean THEN now() ELSE NULL END,
               CASE WHEN $19::boolean THEN $20::text ELSE NULL END)
       RETURNING id`,
      [
        randomUUID(),
        device.projectId,
        device.deviceId,
        device.memberId,
        device.userId,
        declaration.sessionKey,
        device.taskRole,
        declaration.summary,
        declaration.phase,
        declaration.progress,
        declaration.scope.paths,
        declaration.scope.components,
        declaration.scope.contracts,
        JSON.stringify(declaration.scope.symbols),
        contextRevision,
        declaration.requestId,
        hash,
        PILOT_INTENT_LIMITS.leaseSeconds,
        terminal,
        declaration.phase === "finished" ? "finished" : "released",
      ],
    );
    return await readIntent(client, inserted.rows[0]?.id ?? "");
  }

  if (
    declaration.expectedRevision !== undefined &&
    declaration.expectedRevision !== live.revision
  ) {
    throw conflict(
      `this claim is at revision ${String(live.revision)}; re-read it before declaring again`,
    );
  }
  await client.query(
    `UPDATE pilot_work_intents
        SET summary = $2, phase = $3, progress = $4,
            paths = $5, components = $6, contracts = $7, symbols = $8::jsonb,
            revision = revision + 1, updated_at = now(),
            request_id = $9, request_hash = $10,
            lease_expires_at = now() + make_interval(secs => $11::int),
            ended_at = CASE WHEN $12::boolean THEN now() ELSE NULL END,
            ended_reason = CASE WHEN $12::boolean THEN $13::text ELSE NULL END
      WHERE id = $1`,
    [
      live.id,
      declaration.summary,
      declaration.phase,
      declaration.progress,
      declaration.scope.paths,
      declaration.scope.components,
      declaration.scope.contracts,
      JSON.stringify(declaration.scope.symbols),
      declaration.requestId,
      hash,
      PILOT_INTENT_LIMITS.leaseSeconds,
      terminal,
      declaration.phase === "finished" ? "finished" : "released",
    ],
  );
  return await readIntent(client, live.id);
}

async function readIntent(client: PoolClient, id: string): Promise<IntentRow> {
  const res = await client.query<IntentRow>(`${INTENT_SELECT} WHERE i.id = $1`, [id]);
  const row = res.rows[0];
  if (row === undefined) throw notFound("the declared intent could not be read back");
  return row;
}
