import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import {
  type PilotAuthority,
  type PilotDevicePairingPreview,
  type PilotMembershipSummary,
  type PilotSessionInfo,
  PILOT_DEVICE_NAME_CHARS,
  deviceNameProblem,
  tidyDeviceName,
} from "@cocurrent/contracts";
import {
  MAX_PASSWORD_CHARS,
  MIN_PASSWORD_CHARS,
  credentialDigest,
  hashPassword,
  newCredential,
  newUserCode,
  normaliseUserCode,
  verifyPassword,
} from "./crypto.js";
import {
  type PilotConfig,
  type PilotUserRow,
  NOT_DELETED,
  assertBrowserOrigin,
  clearRateLimit,
  clearSessionCookie,
  clientKey,
  consumeRateLimit,
  normaliseTaskRole,
  requireBrowserUser,
  requireProductAdmin,
  setSessionCookie,
} from "./auth.js";
import { ANONYMOUS_BODY_LIMIT, refuseCredentials } from "./credential-gate.js";
import { PilotError, conflict, forbidden, invalid, notFound } from "./errors.js";
import { registerProjectRoutes } from "./project-routes.js";
import { RETRY_AFTER_SECONDS, capHeavyRequests } from "./inflight.js";
import { databaseBusy } from "../pool.js";
import { STORAGE_RETRY_AFTER_SECONDS, createStorage, serverFull, type Storage } from "./storage.js";
import { registerCollabOperations } from "../collab/operations.js";
import type { JoinPolicy } from "../collab/participants.js";
import { registerCollabDelivery } from "../collab/delivery.js";
import { registerConflictRoutes, type CollabConflicts } from "../collab/conflicts.js";
import { registerCollabTransport } from "../collab/transport.js";
import { registerCheckpointRoutes } from "../collab/handoff.js";
import { recordCompanyChange } from "../company/history.js";
import { can, resolveAccess, type Actor } from "../company/access.js";
import { clearApproverIfHeldBy, registerApproverRoutes } from "../company/approver.js";
import { addMembership, inTransaction, registerMemberRoutes } from "../company/members.js";
import { registerOperatorRoutes } from "../company/operator.js";
import { registerSettingsRoutes, settingsJoinPolicy } from "../company/settings-routes.js";
import { registerTeamRoutes } from "../company/teams.js";
import { registerDraftRoutes } from "../company/drafts.js";
import { registerKnowledgeImport } from "../company/knowledge.js";
import { registerReviewRoutes } from "../company/review.js";
import { registerRoomRoutes } from "../company/rooms.js";
import { registerCheckRoutes } from "../company/checks.js";
import { registerShareRoutes } from "../company/sharing.js";
import { registerThreadRoutes } from "../company/threads.js";
import { registerCompanyRoutes } from "../company/routes.js";
import type { CollabVerification } from "../collab/verification.js";
import { rollback } from "../pool.js";

/**
 * The writes still taken with the disk below its floor (storage.ts). Refusal is the default: a new
 * route waits until it is listed here. Listed is only what frees space, keeps people in control, or
 * keeps running work honest a few bytes at a time. Blob and snapshot posts check for themselves,
 * since what is already stored must still pass.
 */
const KEPT_BELOW_FLOOR = new Set(
  [
    "POST /auth/login",
    "POST /auth/logout",
    "POST /participants/heartbeat",
    "POST /rooms/:roomId/receipts",
    "POST /operations/:operation",
    "PUT /rooms/:roomId/blobs/:sha256",
    "POST /rooms/:roomId/snapshots",
    "POST /devices/:id/revoke",
    "PATCH /companies/:companyId/members/:userId",
    "DELETE /companies/:companyId/members/:userId",
    "PATCH /projects/:projectId/members/:memberId",
    "DELETE /projects/:projectId/members/:memberId",
    "DELETE /companies/:companyId/teams/:teamId",
    "DELETE /companies/:companyId/teams/:teamId/managers/:userId",
    "DELETE /projects/:projectId/drafts/:draftId/records/:recordId",
    "POST /projects/:projectId/rooms/:roomId/close",
    "POST /projects/:projectId/rooms/:roomId/participants/:participantId/release",
    "POST /operator/companies/:companyId/admins",
    "POST /operator/users/:userId/password",
    "POST /operator/users/:userId/sign-out",
    "POST /operator/users/:userId/revoke-devices",
    "POST /operator/users/:userId/disable",
    "POST /operator/users/:userId/enable",
  ].map((route) => route.replace(" ", " /pilot/v1")),
);

export interface PilotDeps {
  readonly pool: Pool;
  readonly config: PilotConfig;
  /**
   * Collaboration settings. When `joinPolicy` is absent a room join follows the project's room
   * settings (company dashboard D9, closing HD-B); pilot-serve-cli passes that same policy.
   */
  readonly collab?: {
    readonly joinPolicy?: JoinPolicy;
    /** Room verification (M4). Absent: every room reports setup_required. */
    readonly verification?: CollabVerification;
    /** Comparing teammates' saved work (CONFLICT-1). Absent: nothing is compared. */
    readonly conflicts?: CollabConflicts;
  };
  /** What each company stores (storage.ts). pilot-serve-cli hands one in for /metrics. */
  readonly storage?: Storage;
  /** Large requests in flight by member (inflight.ts); a test hands one in to read the counts. */
  readonly heavyHeld?: Map<string, number>;
}

export const ok = <T>(reply: FastifyReply, data: T, status = 200): FastifyReply =>
  reply.code(status).send({ ok: true, data });

/* ------------------------------------------------------------- validation */

export function bodyObject(req: FastifyRequest): Record<string, unknown> {
  const body: unknown = req.body;
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw invalid("a JSON object body is required");
  }
  return body as Record<string, unknown>;
}

/**
 * Reject any property we do not define. This is what makes it structurally
 * impossible to smuggle a prompt, transcript or secret into an event body.
 */
export function rejectUnknown(body: Record<string, unknown>, allowed: readonly string[]): void {
  const extra = Object.keys(body).filter((k) => !allowed.includes(k));
  if (extra.length > 0) {
    throw invalid("the request contains properties this route does not accept", [
      `unexpected: ${extra.slice(0, 8).join(", ")}`,
    ]);
  }
}

export function requireString(body: Record<string, unknown>, field: string, max: number): string {
  const value = body[field];
  if (typeof value !== "string" || value.trim() === "") {
    throw invalid(`${field} is required`);
  }
  if (value.length > max) throw invalid(`${field} exceeds ${String(max)} characters`);
  return value.trim();
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function requireUuid(value: unknown, field: string): string {
  if (typeof value !== "string" || !UUID.test(value)) throw invalid(`${field} must be a UUID`);
  return value;
}

const USERNAME = /^[a-z0-9][a-z0-9._-]{2,63}$/;

/* ------------------------------------------------------------------ plugin */

export function registerPilot(app: FastifyInstance, deps: PilotDeps): void {
  void app.register(
    async (scope: FastifyInstance) => {
      scope.setErrorHandler(async (thrown: FastifyError, req, reply) => {
        let err = thrown;
        if (databaseBusy(err)) {
          req.log.error({ err }, "too busy to serve");
          void reply.header("retry-after", String(RETRY_AFTER_SECONDS));
          // 503 so that any client sends it again, companions of every age included.
          const busy = "the server is busy; retry shortly";
          err = new PilotError("RATE_LIMITED", busy, ["SERVER_BUSY"], 503) as never;
        }
        if (err instanceof PilotError) {
          if (err.status === 507) {
            void reply.header("retry-after", String(STORAGE_RETRY_AFTER_SECONDS));
          }
          return reply.code(err.status).send({
            ok: false,
            error: {
              code: err.code,
              message: err.message,
              requestId: req.id,
              ...(err.details.length === 0 ? {} : { details: err.details }),
            },
          });
        }
        const status = typeof err.statusCode === "number" ? err.statusCode : 500;
        if (status === 413) {
          return reply.code(413).send({
            ok: false,
            error: {
              code: "PAYLOAD_TOO_LARGE",
              message: "the request body is too large",
              requestId: req.id,
            },
          });
        }
        // Fastify refuses an unparseable content type before the handler runs,
        // so the upload route never sees it. Folding this into the generic 400
        // below would report a disallowed media type as a malformed body.
        if (status === 415) {
          return reply.code(415).send({
            ok: false,
            error: {
              code: "UNSUPPORTED_MEDIA_TYPE",
              message: "this route does not accept that content type",
              requestId: req.id,
            },
          });
        }
        if (status >= 400 && status < 500) {
          return reply.code(400).send({
            ok: false,
            error: { code: "INVALID_INPUT", message: "malformed request", requestId: req.id },
          });
        }
        // Only the error's code (a SQLSTATE for PostgreSQL) or name is logged: the `err`
        // serializer (operability.ts) drops the message. No body, header or path.
        req.log.error({ err }, "pilot request failed");
        return reply.code(500).send({
          ok: false,
          error: { code: "INTERNAL", message: "internal error", requestId: req.id },
        });
      });

      scope.setNotFoundHandler(async (req, reply) =>
        reply.code(404).send({
          ok: false,
          error: { code: "NOT_FOUND", message: "no such route", requestId: req.id },
        }),
      );

      const storage =
        deps.storage ??
        createStorage({
          pool: deps.pool,
          dataDir: deps.config.dataDir,
          limitBytes: deps.config.companyStorageBytes,
        });

      // CC-027: below the disk floor, before any body is read. Reads and unknown routes pass.
      scope.addHook("onRequest", async (req) => {
        const { method, routeOptions } = req;
        if (method === "GET" || method === "HEAD" || routeOptions.url === undefined) return;
        if (KEPT_BELOW_FLOOR.has(`${method} ${routeOptions.url}`)) return;
        if (await storage.belowFloor()) throw serverFull();
      });

      // CC-024: one member's large requests are bounded, before their bodies are read.
      capHeavyRequests(scope, deps.pool, deps.heavyHeld);

      // CC-021: before every handler, the child scopes' routes included.
      scope.addHook("preHandler", refuseCredentials(deps.pool));

      registerAuthRoutes(scope, deps);
      registerAdminRoutes(scope, deps);
      registerPairingRoutes(scope, deps);
      registerProjectRoutes(scope, deps, storage);
      registerCompanyRoutes(scope, deps);
      registerDraftRoutes(scope, deps, storage);
      registerApproverRoutes(scope, deps);
      registerMemberRoutes(scope, deps);
      registerTeamRoutes(scope, deps);
      registerSettingsRoutes(scope, deps, storage);
      registerOperatorRoutes(scope, deps, storage);
      registerKnowledgeImport(scope, deps);
      registerReviewRoutes(scope, deps);
      registerThreadRoutes(scope, deps);
      registerShareRoutes(scope, deps);
      registerRoomRoutes(scope, deps);
      registerCheckRoutes(scope, deps);
      registerCollabOperations(scope, {
        pool: deps.pool,
        // Room joins follow the project's settings (company dashboard D9, closing HD-B).
        joinPolicy: deps.collab?.joinPolicy ?? settingsJoinPolicy(deps.pool),
        verification: deps.collab?.verification,
      });
      registerCollabDelivery(scope, { pool: deps.pool, config: deps.config });
      registerCollabTransport(scope, {
        pool: deps.pool,
        blobRoot: join(deps.config.dataDir, "collab"),
        storage,
        verification: deps.collab?.verification,
        conflicts: deps.collab?.conflicts,
      });
      // Only where saved work is compared: elsewhere nothing more is asked for or kept.
      if (deps.collab?.conflicts !== undefined) {
        registerConflictRoutes(scope, {
          pool: deps.pool,
          blobRoot: join(deps.config.dataDir, "collab"),
          storage,
          budgetBytes: deps.collab.conflicts.budgetBytes,
          listed: (roomId) => deps.collab?.conflicts?.admitted(roomId),
        });
      }
      registerCheckpointRoutes(scope, deps.pool);
    },
    { prefix: "/pilot/v1" },
  );
}

/* -------------------------------------------------------------------- auth */

async function membershipsOf(pool: Pool, userId: string): Promise<PilotMembershipSummary[]> {
  const res = await pool.query<{
    project_id: string;
    project_name: string;
    organization_id: string;
    organization_name: string;
    authority: PilotAuthority;
    task_role: string;
  }>(
    `SELECT p.id AS project_id, p.name AS project_name,
            o.id AS organization_id, o.name AS organization_name,
            m.authority, m.task_role
       FROM pilot_memberships m
       JOIN pilot_projects p ON p.id = m.project_id
       JOIN pilot_organizations o ON o.id = p.organization_id
      WHERE m.user_id = $1
      ORDER BY o.name, p.name`,
    [userId],
  );
  return res.rows.map((r) => ({
    projectId: r.project_id,
    projectName: r.project_name,
    organizationId: r.organization_id,
    organizationName: r.organization_name,
    authority: r.authority,
    taskRole: r.task_role,
  }));
}

export function publicUser(u: PilotUserRow): PilotSessionInfo["user"] {
  return {
    id: u.id,
    username: u.username,
    displayName: u.display_name,
    isProductAdmin: u.is_product_admin,
    createdAt: u.created_at.toISOString(),
  };
}

function registerAuthRoutes(app: FastifyInstance, deps: PilotDeps): void {
  const { pool, config } = deps;

  app.post("/auth/login", { bodyLimit: ANONYMOUS_BODY_LIMIT }, async (req, reply) => {
    assertBrowserOrigin(req, config);
    const body = bodyObject(req);
    rejectUnknown(body, ["username", "password"]);
    const username = requireString(body, "username", 64).toLowerCase();
    const password = body.password;
    if (typeof password !== "string" || password === "") throw invalid("password is required");

    // Per (username, client address), so one attacker cannot lock out a user
    // globally and one address cannot spray many usernames unnoticed.
    const bucket = `login:${username}:${clientKey(req)}`;
    await consumeRateLimit(pool, bucket, 5, 900, 900, "too many sign-in attempts; try again later");

    const res = await pool.query<
      PilotUserRow & { password_hash: string; disabled_at: Date | null }
    >(
      `SELECT id, username, display_name, is_product_admin, created_at, password_hash, disabled_at
         FROM pilot_users u WHERE username_key = $1 AND ${NOT_DELETED}`,
      [username],
    );
    const row = res.rows[0];
    // One message for both failures: an unknown username must not be
    // distinguishable from a wrong password.
    const rejection = new PilotError("UNAUTHENTICATED", "the username or password is incorrect");
    if (row === undefined) throw rejection;
    if (!(await verifyPassword(password, row.password_hash))) throw rejection;
    // Said only after the password matched, so it discloses nothing to a guesser.
    if (row.disabled_at !== null) {
      throw new PilotError("UNAUTHENTICATED", "this account is disabled; ask your company admin");
    }

    await clearRateLimit(pool, bucket);

    const token = newCredential();
    const ttlSeconds = config.sessionTtlHours * 3600;
    const session = await pool.query<{ expires_at: Date }>(
      `INSERT INTO pilot_sessions (id, user_id, token_sha256, expires_at)
       VALUES ($1, $2, $3, now() + make_interval(secs => $4::double precision))
       RETURNING expires_at`,
      [randomUUID(), row.id, credentialDigest(token), ttlSeconds],
    );
    setSessionCookie(reply, config, req, token, ttlSeconds);

    const info: PilotSessionInfo = {
      user: publicUser(row),
      memberships: await membershipsOf(pool, row.id),
      sessionExpiresAt: (session.rows[0]?.expires_at ?? new Date()).toISOString(),
    };
    return ok(reply, info);
  });

  app.post("/auth/logout", async (req, reply) => {
    assertBrowserOrigin(req, config);
    const actor = await requireBrowserUser(pool, req);
    // Server-side invalidation. Clearing the cookie alone would leave a stolen
    // token usable for the rest of its lifetime.
    await pool.query("UPDATE pilot_sessions SET revoked_at = now() WHERE id = $1", [
      actor.sessionId,
    ]);
    clearSessionCookie(reply, config, req);
    return ok(reply, { loggedOut: true });
  });

  app.get("/auth/me", async (req, reply) => {
    const actor = await requireBrowserUser(pool, req);
    const info: PilotSessionInfo = {
      user: publicUser(actor.user),
      memberships: await membershipsOf(pool, actor.user.id),
      sessionExpiresAt: actor.sessionExpiresAt.toISOString(),
    };
    return ok(reply, info);
  });
}

/* ---------------------------------------------------------- administration */

function registerAdminRoutes(app: FastifyInstance, deps: PilotDeps): void {
  const { pool, config } = deps;

  app.get("/users", async (req, reply) => {
    const actor = await requireBrowserUser(pool, req);
    requireProductAdmin(actor.user);
    const res = await pool.query<PilotUserRow>(
      `SELECT id, username, display_name, is_product_admin, created_at
         FROM pilot_users u WHERE ${NOT_DELETED} ORDER BY username_key`,
    );
    return ok(reply, res.rows.map(publicUser));
  });

  app.post("/users", async (req, reply) => {
    assertBrowserOrigin(req, config);
    const actor = await requireBrowserUser(pool, req);
    requireProductAdmin(actor.user);
    const body = bodyObject(req);
    rejectUnknown(body, ["username", "password", "displayName", "isProductAdmin"]);

    const username = requireString(body, "username", 64).toLowerCase();
    if (!USERNAME.test(username)) {
      throw invalid("username must be 3-64 characters of a-z, 0-9, dot, dash or underscore");
    }
    const displayName = requireString(body, "displayName", 120);
    const password = body.password;
    if (
      typeof password !== "string" ||
      password.length < MIN_PASSWORD_CHARS ||
      password.length > MAX_PASSWORD_CHARS
    ) {
      throw invalid(
        `password must be ${String(MIN_PASSWORD_CHARS)}-${String(MAX_PASSWORD_CHARS)} characters`,
      );
    }
    const isProductAdmin = body.isProductAdmin === true;

    const created = await pool
      .query<PilotUserRow>(
        `INSERT INTO pilot_users (id, username, username_key, display_name, password_hash, is_product_admin)
         VALUES ($1, $2, lower($2), $3, $4, $5)
         RETURNING id, username, display_name, is_product_admin, created_at`,
        [randomUUID(), username, displayName, await hashPassword(password), isProductAdmin],
      )
      .catch((err: unknown) => {
        if (isUniqueViolation(err)) throw conflict("that username is already taken");
        throw err;
      });
    const row = created.rows[0];
    if (row === undefined) throw new PilotError("INTERNAL", "internal error");
    return ok(reply, publicUser(row), 201);
  });

  app.get("/organizations", async (req, reply) => {
    const actor = await requireBrowserUser(pool, req);
    // Only the caller's own companies; the operator's company overview is its own console (D4).
    const res = await pool.query<{ id: string; name: string; created_at: Date }>(
      `SELECT o.id, o.name, o.created_at
         FROM pilot_organizations o
         JOIN pilot_company_members cm ON cm.organization_id = o.id AND cm.user_id = $1
        ORDER BY o.name_key`,
      [actor.user.id],
    );
    return ok(
      reply,
      res.rows.map((r) => ({ id: r.id, name: r.name, createdAt: r.created_at.toISOString() })),
    );
  });

  app.post("/organizations", async (req, reply) => {
    assertBrowserOrigin(req, config);
    const actor = await requireBrowserUser(pool, req);
    requireProductAdmin(actor.user);
    const body = bodyObject(req);
    rejectUnknown(body, ["name", "firstAdminUserId"]);
    const name = requireString(body, "name", 120);
    // A company is born with its first admin, who is not the operator (D4, D13).
    const firstAdminUserId = requireUuid(body.firstAdminUserId, "firstAdminUserId");
    const client = await pool.connect();
    let broken: Error | undefined;
    try {
      await client.query("BEGIN");
      const admin = await client.query(
        "SELECT 1 FROM pilot_users WHERE id = $1 AND disabled_at IS NULL",
        [firstAdminUserId],
      );
      if (admin.rowCount === 0) throw notFound("no such user");
      const res = await client
        .query<{ id: string; name: string; created_at: Date }>(
          `INSERT INTO pilot_organizations (id, name, name_key, created_by)
           VALUES ($1, $2, lower($2), $3) RETURNING id, name, created_at`,
          [randomUUID(), name, firstAdminUserId],
        )
        .catch((err: unknown) => {
          if (isUniqueViolation(err)) throw conflict("that organization name is already used");
          throw err;
        });
      const row = res.rows[0];
      if (row === undefined) throw new PilotError("INTERNAL", "internal error");
      await client.query(
        `INSERT INTO pilot_company_members (organization_id, user_id, role, added_by)
         VALUES ($1, $2, 'admin', $3)`,
        [row.id, firstAdminUserId, actor.user.id],
      );
      await client.query(
        `INSERT INTO pilot_operator_actions (id, organization_id, actor_user_id, target_user_id, action)
         VALUES ($1, $2, $3, $4, 'company.created')`,
        [randomUUID(), row.id, actor.user.id, firstAdminUserId],
      );
      await client.query("COMMIT");
      return ok(
        reply,
        { id: row.id, name: row.name, createdAt: row.created_at.toISOString() },
        201,
      );
    } catch (err) {
      broken = await rollback(client);
      throw err;
    } finally {
      client.release(broken);
    }
  });

  app.get("/projects", async (req, reply) => {
    const actor = await requireBrowserUser(pool, req);
    const res = await pool.query<ProjectRow>(
      `${PROJECT_SELECT}
         JOIN pilot_memberships m ON m.project_id = p.id AND m.user_id = $1
        ORDER BY o.name, p.name`,
      [actor.user.id],
    );
    return ok(reply, res.rows.map(projectPayload));
  });

  app.post("/projects", async (req, reply) => {
    assertBrowserOrigin(req, config);
    const actor = await requireBrowserUser(pool, req);
    const body = bodyObject(req);
    rejectUnknown(body, ["organizationId", "name"]);
    const organizationId = requireUuid(body.organizationId, "organizationId");
    const name = requireString(body, "name", 120);

    // Only the company's admins create its projects (D12); anyone outside it cannot tell the
    // company exists.
    const org = await pool.query<{ role: string }>(
      "SELECT role FROM pilot_company_members WHERE organization_id = $1 AND user_id = $2",
      [organizationId, actor.user.id],
    );
    const role = org.rows[0]?.role;
    if (role === undefined) throw notFound("no such organization");
    if (role !== "admin") throw forbidden("only a company admin creates projects");

    const created = await pool
      .query<{ id: string }>(
        `INSERT INTO pilot_projects (id, organization_id, name, name_key, created_by)
         VALUES ($1, $2, $3, lower($3), $4) RETURNING id`,
        [randomUUID(), organizationId, name, actor.user.id],
      )
      .catch((err: unknown) => {
        if (isUniqueViolation(err)) {
          throw conflict("that project name is already used in this organization");
        }
        throw err;
      });
    const id = created.rows[0]?.id;
    if (id === undefined) throw new PilotError("INTERNAL", "internal error");
    const res = await pool.query<ProjectRow>(`${PROJECT_SELECT} WHERE p.id = $1`, [id]);
    const row = res.rows[0];
    if (row === undefined) throw new PilotError("INTERNAL", "internal error");
    await recordActivity(pool, {
      projectId: id,
      action: "project.created",
      actorKind: "user",
      actorId: actor.user.id,
      actorLabel: actor.user.username,
      subjectRef: `project:${id}`,
      detail: { name },
    });
    return ok(reply, projectPayload(row), 201);
  });

  app.get<{ Params: { projectId: string } }>("/projects/:projectId/members", async (req, reply) => {
    const actor = await requireBrowserUser(pool, req);
    const projectId = requireUuid(req.params.projectId, "projectId");
    // Members read the list; a company admin outside the project reads it to manage it (D5).
    const access = await resolveAccess(pool, companyActor(actor), projectId);
    if (!can(access, "project.read") && access.companyRole !== "admin") {
      throw notFound("no such project");
    }
    const res = await pool.query<MemberRow>(MEMBER_SELECT, [projectId]);
    return ok(reply, res.rows.map(memberPayload));
  });

  app.post<{ Params: { projectId: string } }>(
    "/projects/:projectId/members",
    async (req, reply) => {
      assertBrowserOrigin(req, config);
      const actor = await requireBrowserUser(pool, req);
      const projectId = requireUuid(req.params.projectId, "projectId");
      const access = await resolveAccess(pool, companyActor(actor), projectId);
      const body = bodyObject(req);
      rejectUnknown(body, ["userId", "authority", "taskRole"]);
      const userId = requireUuid(body.userId, "userId");
      const authority = body.authority;
      if (authority !== "pm" && authority !== "member" && authority !== "viewer") {
        throw invalid('authority must be "pm", "member" or "viewer"');
      }
      // A PM adds engineers and viewers; only a company admin makes someone a PM (D12).
      if (!can(access, authority === "pm" ? "members.manage.pms" : "members.manage.engineers")) {
        throw forbidden(
          authority === "pm"
            ? "only a company admin makes someone a PM"
            : "only a PM or company admin adds members",
        );
      }
      const taskRole = normaliseTaskRole(body.taskRole);
      if (taskRole === null) throw invalid("taskRole is required");

      // Project members come from the project's company. Only a company admin adds a person to
      // the company (D12), so an admin's addition of an outside account makes them a company
      // member too; a PM can only add people who are already in it.
      // One transaction, so the company row addMembership locks is the one just checked or added.
      const { id: memberId } = await inTransaction(pool, async (db) => {
        const inCompany = await db.query(
          "SELECT 1 FROM pilot_company_members WHERE organization_id = $1 AND user_id = $2",
          [access.organizationId, userId],
        );
        if (inCompany.rowCount === 0) {
          const user = await db.query(
            "SELECT 1 FROM pilot_users WHERE id = $1 AND disabled_at IS NULL",
            [userId],
          );
          if (access.companyRole !== "admin" || user.rowCount === 0)
            throw notFound("no such company member");
          const added = await db.query(
            `INSERT INTO pilot_company_members (organization_id, user_id, role, added_by)
             VALUES ($1, $2, 'member', $3) ON CONFLICT DO NOTHING`,
            [access.organizationId, userId, actor.user.id],
          );
          if ((added.rowCount ?? 0) > 0) {
            await recordCompanyChange(db, {
              organizationId: access.organizationId,
              actorId: actor.user.id,
              action: "member.added",
              targetId: userId,
              newRole: "member",
            });
          }
        }
        // A person removed earlier gets their own record back (migration 0016).
        return addMembership(db, projectId, userId, authority, taskRole);
      });
      await recordActivity(pool, {
        projectId,
        action: "member.added",
        actorKind: "user",
        actorId: actor.user.id,
        actorLabel: actor.user.username,
        subjectRef: `member:${memberId}`,
        detail: { authority, taskRole },
      });
      const res = await pool.query<MemberRow>(`${MEMBER_SELECT} AND m.id = $2`, [
        projectId,
        memberId,
      ]);
      const row = res.rows[0];
      if (row === undefined) throw new PilotError("INTERNAL", "internal error");
      return ok(reply, memberPayload(row), 201);
    },
  );

  app.patch<{ Params: { projectId: string; memberId: string } }>(
    "/projects/:projectId/members/:memberId",
    async (req, reply) => {
      assertBrowserOrigin(req, config);
      const actor = await requireBrowserUser(pool, req);
      const projectId = requireUuid(req.params.projectId, "projectId");
      const memberId = requireUuid(req.params.memberId, "memberId");
      const access = await resolveAccess(pool, companyActor(actor), projectId);
      const body = bodyObject(req);
      rejectUnknown(body, ["taskRole", "authority"]);

      if (!can(access, "members.manage.engineers")) {
        throw forbidden("only a PM or company admin may change a membership");
      }
      // A PM switches engineers and viewers; making or unmaking a PM is a company admin's (D12).
      if (body.authority !== undefined && !can(access, "members.manage.pms")) {
        const current = await pool.query<{ authority: string }>(
          "SELECT authority FROM pilot_memberships WHERE id = $1 AND project_id = $2",
          [memberId, projectId],
        );
        const from = current.rows[0]?.authority;
        if (from === undefined) throw notFound("no such member in this project");
        if (from === "pm" || body.authority === "pm") {
          throw forbidden("only a company admin makes or unmakes a PM");
        }
      }

      const updates: string[] = [];
      const values: unknown[] = [memberId, projectId];
      let taskRole: string | null = null;
      if (body.taskRole !== undefined) {
        taskRole = normaliseTaskRole(body.taskRole);
        if (taskRole === null) throw invalid("taskRole is not a valid role");
        values.push(taskRole);
        updates.push(`task_role = $${String(values.length)}`);
      }
      let authority: string | null = null;
      if (body.authority !== undefined) {
        if (body.authority !== "pm" && body.authority !== "member" && body.authority !== "viewer") {
          throw invalid('authority must be "pm", "member" or "viewer"');
        }
        authority = body.authority;
        values.push(authority);
        updates.push(`authority = $${String(values.length)}`);
      }
      if (updates.length === 0) throw invalid("nothing to change");
      // Orders context deliveries across role or authority changes at an unchanged
      // contextRevision (docs/mcp-collaboration/PLAN.md §2.3 D2).
      updates.push("generation = generation + 1");
      // One transaction: an approver who becomes a viewer holds the slot no longer (D3), and no
      // re-appointment can land between the clearing and the demotion (approver.ts lock order).
      await inTransaction(pool, async (db) => {
        if (authority === "viewer") {
          const target = await db.query<{ user_id: string }>(
            "SELECT user_id FROM pilot_memberships WHERE id = $1 AND project_id = $2",
            [memberId, projectId],
          );
          const targetUser = target.rows[0]?.user_id;
          if (targetUser !== undefined) await clearApproverIfHeldBy(db, projectId, targetUser);
        }
        const updated = await db.query(
          `UPDATE pilot_memberships SET ${updates.join(", ")} WHERE id = $1 AND project_id = $2`,
          values,
        );
        if (updated.rowCount === 0) throw notFound("no such member in this project");
      });

      if (taskRole !== null) {
        await recordActivity(pool, {
          projectId,
          action: "member.role_changed",
          actorKind: "user",
          actorId: actor.user.id,
          actorLabel: actor.user.username,
          subjectRef: `member:${memberId}`,
          detail: { taskRole },
        });
      }
      if (authority !== null) {
        await recordActivity(pool, {
          projectId,
          action: "member.authority_changed",
          actorKind: "user",
          actorId: actor.user.id,
          actorLabel: actor.user.username,
          subjectRef: `member:${memberId}`,
          detail: { authority },
        });
      }
      const res = await pool.query<MemberRow>(`${MEMBER_SELECT} AND m.id = $2`, [
        projectId,
        memberId,
      ]);
      const row = res.rows[0];
      if (row === undefined) throw notFound("no such member in this project");
      return ok(reply, memberPayload(row));
    },
  );
}

/** The company dashboard's view of a signed-in browser user. */
export function companyActor(actor: { sessionId: string; user: PilotUserRow }): Actor {
  return {
    kind: "user",
    userId: actor.user.id,
    isOperator: actor.user.is_product_admin,
    sessionId: actor.sessionId,
  };
}

/* ------------------------------------------------------- shared SQL bits */

export const PROJECT_SELECT = `
  SELECT p.id, p.name, p.context_revision, p.created_at,
         o.id AS organization_id, o.name AS organization_name
    FROM pilot_projects p
    JOIN pilot_organizations o ON o.id = p.organization_id`;

export interface ProjectRow {
  readonly id: string;
  readonly name: string;
  readonly context_revision: number;
  readonly created_at: Date;
  readonly organization_id: string;
  readonly organization_name: string;
}

export function projectPayload(r: ProjectRow): Record<string, unknown> {
  return {
    id: r.id,
    organizationId: r.organization_id,
    organizationName: r.organization_name,
    name: r.name,
    contextRevision: r.context_revision,
    createdAt: r.created_at.toISOString(),
  };
}

export const MEMBER_SELECT = `
  SELECT m.id AS member_id, m.project_id, m.authority, m.task_role, m.created_at,
         u.id AS user_id, u.username, u.display_name,
         (SELECT count(*) FROM pilot_devices d
           WHERE d.user_id = u.id AND d.project_id = m.project_id
             AND d.revoked_at IS NULL) AS device_count
    FROM pilot_memberships m
    JOIN pilot_users u ON u.id = m.user_id
   WHERE m.project_id = $1`;

export interface MemberRow {
  readonly member_id: string;
  readonly project_id: string;
  readonly authority: PilotAuthority;
  readonly task_role: string;
  readonly created_at: Date;
  readonly user_id: string;
  readonly username: string;
  readonly display_name: string;
  readonly device_count: string;
}

export function memberPayload(r: MemberRow): Record<string, unknown> {
  return {
    memberId: r.member_id,
    projectId: r.project_id,
    userId: r.user_id,
    username: r.username,
    displayName: r.display_name,
    authority: r.authority,
    taskRole: r.task_role,
    createdAt: r.created_at.toISOString(),
  };
}

/** Postgres unique-violation. Turns a race into CONFLICT, not a 500. */
export function isUniqueViolation(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === "23505";
}

export interface ActivityInput {
  readonly projectId: string;
  readonly action: string;
  readonly actorKind: "user" | "device";
  readonly actorId: string;
  readonly actorLabel: string;
  readonly subjectRef: string;
  readonly detail: Readonly<Record<string, string | number | boolean>>;
}

/**
 * Audit. `detail` carries small scalars only — counts, names, revisions. Never
 * a document body, note text, file content, proposal text, credential or path.
 */
export async function recordActivity(
  db: { query: Pool["query"] },
  input: ActivityInput,
): Promise<void> {
  await db.query(
    `INSERT INTO pilot_activity (id, project_id, action, actor_kind, actor_id, actor_label, subject_ref, detail)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
    [
      randomUUID(),
      input.projectId,
      input.action,
      input.actorKind,
      input.actorId,
      input.actorLabel,
      input.subjectRef,
      JSON.stringify(input.detail),
    ],
  );
}

/* ---------------------------------------------------------------- pairing */

function registerPairingRoutes(app: FastifyInstance, deps: PilotDeps): void {
  const { pool, config } = deps;
  const PAIRING_TTL_SECONDS = 600;

  // Unauthenticated on purpose: this is how a connector that holds no
  // credential asks to be paired. It creates only a short-lived request that a
  // signed-in member must then approve.
  app.post("/device-pairings", { bodyLimit: ANONYMOUS_BODY_LIMIT }, async (req, reply) => {
    const body = bodyObject(req);
    rejectUnknown(body, ["deviceName", "projectId"]);
    requireString(body, "deviceName", PILOT_DEVICE_NAME_CHARS);
    // Judged before any trim, which would hide a control character at either end.
    const named = tidyDeviceName(body.deviceName as string);
    const nameProblem = deviceNameProblem(named);
    if (nameProblem !== null) throw invalid(nameProblem);
    const deviceName = named.trim();
    const projectId = requireUuid(body.projectId, "projectId");

    await consumeRateLimit(
      pool,
      `pairing-create:${clientKey(req)}`,
      20,
      600,
      600,
      "too many pairing requests; try again later",
    );

    const project = await pool.query("SELECT 1 FROM pilot_projects WHERE id = $1", [projectId]);
    if (project.rowCount === 0) throw notFound("no such project");

    const pollSecret = newCredential();
    // Retry on the astronomically unlikely code collision rather than 500.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const userCode = newUserCode();
      const created = await pool
        .query<{ id: string; expires_at: Date }>(
          `INSERT INTO pilot_device_pairings
             (id, project_id, device_name, user_code, poll_secret_sha256, expires_at)
           VALUES ($1, $2, $3, $4, $5, now() + make_interval(secs => $6::double precision))
           RETURNING id, expires_at`,
          [
            randomUUID(),
            projectId,
            deviceName,
            userCode,
            credentialDigest(pollSecret),
            PAIRING_TTL_SECONDS,
          ],
        )
        .catch((err: unknown) => {
          if (isUniqueViolation(err)) return null;
          throw err;
        });
      if (created === null) continue;
      const row = created.rows[0];
      if (row === undefined) break;
      await recordActivity(pool, {
        projectId,
        action: "device.pairing_requested",
        actorKind: "user",
        actorId: row.id,
        actorLabel: deviceName,
        subjectRef: `pairing:${row.id}`,
        detail: { deviceName },
      });
      return ok(
        reply,
        {
          pairingId: row.id,
          userCode,
          pollSecret,
          expiresAt: row.expires_at.toISOString(),
          verificationPath: "/devices/pair",
        },
        201,
      );
    }
    throw new PilotError("INTERNAL", "could not allocate a pairing code");
  });

  // Connector poll. Authenticated by the poll secret ONLY; a browser cookie is
  // meaningless here and is never consulted.
  app.get<{ Params: { id: string } }>("/device-pairings/:id", async (req, reply) => {
    const pairingId = requireUuid(req.params.id, "id");
    const secret = req.headers["x-cocurrent-pairing-secret"];
    if (typeof secret !== "string" || secret === "") {
      throw new PilotError("UNAUTHENTICATED", "the pairing poll secret is required");
    }

    const res = await pool.query<{
      id: string;
      project_id: string;
      project_name: string;
      device_name: string;
      state: string;
      expires_at: Date;
      expired: boolean;
      device_id: string | null;
      user_id: string | null;
    }>(
      `SELECT dp.id, dp.project_id, p.name AS project_name, dp.device_name, dp.state,
              dp.expires_at, (dp.expires_at <= now()) AS expired,
              dp.device_id, dp.approved_by AS user_id
         FROM pilot_device_pairings dp
         JOIN pilot_projects p ON p.id = dp.project_id
        WHERE dp.id = $1 AND dp.poll_secret_sha256 = $2`,
      [pairingId, credentialDigest(secret)],
    );
    const row = res.rows[0];
    // An unknown id and a wrong secret are the same answer: neither may confirm
    // that a pairing exists.
    if (row === undefined) throw notFound("no such pairing");

    const base = {
      pairingId: row.id,
      deviceName: row.device_name,
      projectId: row.project_id,
      projectName: row.project_name,
      expiresAt: row.expires_at.toISOString(),
    };

    if (row.state === "pending") {
      return ok(reply, {
        ...base,
        state: row.expired ? "expired" : "pending",
        deviceId: null,
        deviceCredential: null,
      });
    }
    if (row.state === "claimed") {
      // Issued exactly once. Every later poll sees the credential withheld.
      return ok(reply, {
        ...base,
        state: "claimed",
        deviceId: row.device_id,
        deviceCredential: null,
      });
    }

    // state === "approved": issue the one credential, atomically.
    if (row.expired) {
      return ok(reply, { ...base, state: "expired", deviceId: null, deviceCredential: null });
    }
    const credential = newCredential();
    const client = await pool.connect();
    let broken: Error | undefined;
    try {
      await client.query("BEGIN");
      // Re-read under a row lock so two simultaneous polls cannot both issue.
      const locked = await client.query<{ state: string; approved_by: string }>(
        `SELECT state, approved_by FROM pilot_device_pairings
          WHERE id = $1 AND expires_at > now() FOR UPDATE`,
        [pairingId],
      );
      const current = locked.rows[0];
      if (current === undefined || current.state !== "approved") {
        await client.query("ROLLBACK");
        throw conflict("this pairing has already been claimed or has expired");
      }
      const deviceId = randomUUID();
      await client.query(
        `INSERT INTO pilot_devices (id, project_id, user_id, name, credential_sha256)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          deviceId,
          row.project_id,
          current.approved_by,
          row.device_name,
          credentialDigest(credential),
        ],
      );
      await client.query(
        `UPDATE pilot_device_pairings
            SET state = 'claimed', device_id = $2, claimed_at = now()
          WHERE id = $1`,
        [pairingId, deviceId],
      );
      await client.query("COMMIT");
      await recordActivity(pool, {
        projectId: row.project_id,
        action: "device.credential_issued",
        actorKind: "device",
        actorId: deviceId,
        actorLabel: row.device_name,
        subjectRef: `device:${deviceId}`,
        detail: { deviceName: row.device_name },
      });
      return ok(reply, {
        ...base,
        state: "claimed",
        deviceId,
        deviceCredential: credential,
      });
    } catch (err) {
      broken = await rollback(client);
      throw err;
    } finally {
      client.release(broken);
    }
  });

  /**
   * Preview and approve share one lookup and one throttle bucket, so preview
   * cannot be used to brute-force a code that approve would have refused.
   */
  const lookupByCode = async (
    req: FastifyRequest,
    user: PilotUserRow,
  ): Promise<{
    row: {
      id: string;
      project_id: string;
      project_name: string;
      organization_name: string;
      device_name: string;
      state: string;
      expires_at: Date;
      expired: boolean;
    };
    userCode: string;
  }> => {
    const body = bodyObject(req);
    rejectUnknown(body, ["userCode"]);
    const raw = requireString(body, "userCode", 32);
    const userCode = normaliseUserCode(raw);
    if (userCode === null) throw notFound("no such pairing code");

    const res = await pool.query<{
      id: string;
      project_id: string;
      project_name: string;
      organization_name: string;
      device_name: string;
      state: string;
      expires_at: Date;
      expired: boolean;
      is_member: boolean;
    }>(
      `SELECT dp.id, dp.project_id, p.name AS project_name, o.name AS organization_name,
              dp.device_name, dp.state, dp.expires_at, (dp.expires_at <= now()) AS expired,
              EXISTS (SELECT 1 FROM pilot_memberships m
                       WHERE m.project_id = dp.project_id AND m.user_id = $2) AS is_member
         FROM pilot_device_pairings dp
         JOIN pilot_projects p ON p.id = dp.project_id
         JOIN pilot_organizations o ON o.id = p.organization_id
        WHERE dp.user_code = $1`,
      [userCode, user.id],
    );
    const row = res.rows[0];
    // A non-member must not learn that a code exists.
    if (row === undefined || !row.is_member) {
      throw notFound("no such pairing code");
    }
    return { row, userCode };
  };

  app.post("/device-pairings/preview", async (req, reply) => {
    assertBrowserOrigin(req, config);
    const actor = await requireBrowserUser(pool, req);
    await consumeRateLimit(
      pool,
      `pairing-code:${actor.sessionId}`,
      10,
      300,
      300,
      "too many pairing code attempts; try again shortly",
    );
    const { row, userCode } = await lookupByCode(req, actor.user);
    if (row.expired) throw notFound("no such pairing code");
    const preview: PilotDevicePairingPreview = {
      pairingId: row.id,
      userCode,
      deviceName: row.device_name,
      projectId: row.project_id,
      projectName: row.project_name,
      organizationName: row.organization_name,
      state: row.state as PilotDevicePairingPreview["state"],
      expiresAt: row.expires_at.toISOString(),
    };
    // Read-only: no state change and no audit event.
    return ok(reply, preview);
  });

  app.post("/device-pairings/approve", async (req, reply) => {
    assertBrowserOrigin(req, config);
    const actor = await requireBrowserUser(pool, req);
    await consumeRateLimit(
      pool,
      `pairing-code:${actor.sessionId}`,
      10,
      300,
      300,
      "too many pairing code attempts; try again shortly",
    );
    const { row, userCode } = await lookupByCode(req, actor.user);
    // The caller has already been shown this code by preview, so an expiry here
    // is a CONFLICT rather than the NOT_FOUND an unknown code gets.
    if (row.expired) throw conflict("this pairing code has expired");

    const updated = await pool.query<{ approved_at: Date }>(
      `UPDATE pilot_device_pairings
          SET state = 'approved', approved_by = $2, approved_at = now()
        WHERE id = $1 AND state = 'pending' AND expires_at > now()
        RETURNING approved_at`,
      [row.id, actor.user.id],
    );
    if (updated.rowCount === 0) throw conflict("this pairing has already been approved or claimed");

    await recordActivity(pool, {
      projectId: row.project_id,
      action: "device.pairing_approved",
      actorKind: "user",
      actorId: actor.user.id,
      actorLabel: actor.user.username,
      subjectRef: `pairing:${row.id}`,
      detail: { deviceName: row.device_name },
    });
    return ok(reply, {
      pairingId: row.id,
      userCode,
      deviceName: row.device_name,
      projectId: row.project_id,
      projectName: row.project_name,
      state: "approved",
      approvedAt: (updated.rows[0]?.approved_at ?? new Date()).toISOString(),
      approvedByUsername: actor.user.username,
      // Never a credential to a browser. The connector claims it on its poll.
      deviceCredential: null,
    });
  });

  app.get("/devices", async (req, reply) => {
    const actor = await requireBrowserUser(pool, req);
    const res = await pool.query<{
      id: string;
      name: string;
      project_id: string;
      project_name: string;
      user_id: string;
      username: string;
      created_at: Date;
      last_seen_at: Date | null;
      revoked_at: Date | null;
    }>(
      `SELECT d.id, d.name, d.project_id, p.name AS project_name,
              d.user_id, u.username, d.created_at, d.last_seen_at, d.revoked_at
         FROM pilot_devices d
         JOIN pilot_projects p ON p.id = d.project_id
         JOIN pilot_users u ON u.id = d.user_id
        WHERE d.user_id = $1
           OR EXISTS (SELECT 1 FROM pilot_memberships m
                       WHERE m.project_id = d.project_id AND m.user_id = $1
                         AND m.authority = 'pm')
        ORDER BY d.created_at DESC`,
      // Not the operator: device names, projects and times of use are company content (D4).
      [actor.user.id],
    );
    return ok(
      reply,
      res.rows.map((r) => ({
        id: r.id,
        name: r.name,
        projectId: r.project_id,
        projectName: r.project_name,
        userId: r.user_id,
        username: r.username,
        createdAt: r.created_at.toISOString(),
        lastSeenAt: r.last_seen_at?.toISOString() ?? null,
        revokedAt: r.revoked_at?.toISOString() ?? null,
      })),
    );
  });

  app.post<{ Params: { id: string } }>("/devices/:id/revoke", async (req, reply) => {
    assertBrowserOrigin(req, config);
    const actor = await requireBrowserUser(pool, req);
    const deviceId = requireUuid(req.params.id, "id");
    // Own device, or a PM in that device's project, or a Product Admin. The table: the device of
    // something marked deleted is revoked too, so an undo does not bring it back working, and the
    // answer stays the one for a device that never existed.
    const res = await pool.query<{
      revoked_at: Date;
      project_id: string;
      name: string;
      visible: boolean;
    }>(
      `UPDATE pilot_device_records d
          SET revoked_at = COALESCE(d.revoked_at, now())
        WHERE d.id = $1
          AND (d.user_id = $2
               OR $3::boolean
               OR EXISTS (SELECT 1 FROM pilot_memberships m
                           WHERE m.project_id = d.project_id AND m.user_id = $2
                             AND m.authority = 'pm'))
        RETURNING d.revoked_at, d.project_id, d.name,
                  EXISTS (SELECT 1 FROM pilot_devices v WHERE v.id = d.id) AS visible`,
      [deviceId, actor.user.id, actor.user.is_product_admin],
    );
    const row = res.rows[0];
    if (row === undefined) throw notFound("no such device");
    await recordActivity(pool, {
      projectId: row.project_id,
      action: "device.revoked",
      actorKind: "user",
      actorId: actor.user.id,
      actorLabel: actor.user.username,
      subjectRef: `device:${deviceId}`,
      detail: { deviceName: row.name },
    });
    if (!row.visible) throw notFound("no such device");
    return ok(reply, { deviceId, revokedAt: row.revoked_at.toISOString() });
  });
}
