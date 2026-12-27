import type { FastifyReply, FastifyRequest } from "fastify";
import type { Pool, PoolClient } from "pg";
import {
  PILOT_SESSION_COOKIE,
  type PilotAuthority,
  type PilotPublisherAuthority,
} from "@cocurrent/contracts";
import { credentialDigest, verifyPassword } from "./crypto.js";
import {
  PilotError,
  forbidden,
  invalid,
  notFound,
  rateLimited,
  unauthenticated,
} from "./errors.js";

export type Db = Pool | PoolClient;

export interface PilotConfig {
  readonly enabled: boolean;
  readonly dataDir: string;
  readonly webDir: string | null;
  readonly secureCookies: boolean;
  readonly allowedOrigins: readonly string[];
  readonly sessionTtlHours: number;
  /** COCURRENT_COMPANY_STORAGE_BYTES; absent: the default (storage.ts). */
  readonly companyStorageBytes?: number;
}

/* ----------------------------------------------------------------- cookies */

/**
 * Minimal cookie handling. One cookie is read and one is written, so a plugin
 * and its lockfile entry would buy nothing.
 */
export function readCookie(req: FastifyRequest, name: string): string | null {
  const header = req.headers.cookie;
  if (typeof header !== "string") return null;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    const raw = part.slice(eq + 1).trim();
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return null;
}

function cookieAttributes(config: PilotConfig, req: FastifyRequest): string {
  // Secure is omitted on loopback HTTP by design; the demo tunnel needs it, and
  // a Secure cookie would simply never be sent back over http://127.0.0.1.
  const secure = config.secureCookies || req.protocol === "https";
  return `Path=/; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
}

export function setSessionCookie(
  reply: FastifyReply,
  config: PilotConfig,
  req: FastifyRequest,
  token: string,
  maxAgeSeconds: number,
): void {
  reply.header(
    "set-cookie",
    `${PILOT_SESSION_COOKIE}=${encodeURIComponent(token)}; ${cookieAttributes(config, req)}; Max-Age=${String(maxAgeSeconds)}`,
  );
}

export function clearSessionCookie(
  reply: FastifyReply,
  config: PilotConfig,
  req: FastifyRequest,
): void {
  reply.header(
    "set-cookie",
    `${PILOT_SESSION_COOKIE}=; ${cookieAttributes(config, req)}; Max-Age=0`,
  );
}

/* -------------------------------------------------------------------- CSRF */

/**
 * A cookie-authenticated mutation must prove it came from our own origin.
 * SameSite=Lax already blocks cross-site POSTs in a current browser; this is
 * the server-side half, and it is the half that does not depend on the client.
 *
 * Device-credential requests carry no cookie and are exempt: there is no
 * ambient authority for a hostile page to borrow.
 */
export function assertBrowserOrigin(req: FastifyRequest, config: PilotConfig): void {
  const method = req.method.toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return;

  const origin = req.headers.origin;
  if (typeof origin !== "string" || origin === "") {
    throw forbidden("an Origin header is required on a browser mutation");
  }
  const allowed = new Set<string>([
    `${req.protocol}://${req.headers.host ?? ""}`,
    ...config.allowedOrigins,
  ]);
  if (!allowed.has(origin)) throw forbidden("Origin is not allowed for this service");
}

/* -------------------------------------------------------------- rate limit */

/**
 * Fixed-window counter in Postgres, so two server processes share one budget
 * and a restart does not reset it.
 *
 * ponytail: fixed window, not a sliding log. A burst at a window edge can reach
 * 2x the limit, which is irrelevant for a login and pairing throttle; move to a
 * sliding window only if a real abuse case appears.
 */
export async function consumeRateLimit(
  db: Db,
  bucketKey: string,
  limit: number,
  windowSeconds: number,
  lockSeconds: number,
  message: string,
): Promise<void> {
  const res = await db.query<{ locked: boolean }>(
    `INSERT INTO pilot_rate_limits (bucket_key, attempt_count, window_started_at)
     VALUES ($1, 1, now())
     ON CONFLICT (bucket_key) DO UPDATE SET
       attempt_count = CASE
         WHEN pilot_rate_limits.locked_until IS NOT NULL AND pilot_rate_limits.locked_until > now()
           THEN pilot_rate_limits.attempt_count
         WHEN pilot_rate_limits.window_started_at < now() - make_interval(secs => $3::double precision)
           THEN 1
         ELSE pilot_rate_limits.attempt_count + 1
       END,
       window_started_at = CASE
         WHEN pilot_rate_limits.locked_until IS NOT NULL AND pilot_rate_limits.locked_until > now()
           THEN pilot_rate_limits.window_started_at
         WHEN pilot_rate_limits.window_started_at < now() - make_interval(secs => $3::double precision)
           THEN now()
         ELSE pilot_rate_limits.window_started_at
       END,
       locked_until = CASE
         WHEN pilot_rate_limits.locked_until IS NOT NULL AND pilot_rate_limits.locked_until > now()
           THEN pilot_rate_limits.locked_until
         WHEN pilot_rate_limits.window_started_at >= now() - make_interval(secs => $3::double precision)
              AND pilot_rate_limits.attempt_count + 1 >= $2
           THEN now() + make_interval(secs => $4::double precision)
         ELSE NULL
       END
     RETURNING (locked_until IS NOT NULL AND locked_until > now()) AS locked`,
    [bucketKey, limit, windowSeconds, lockSeconds],
  );
  if (res.rows[0]?.locked === true) throw rateLimited(message);
}

/** Called after a success, so a legitimate user is not punished for typos. */
export async function clearRateLimit(db: Db, bucketKey: string): Promise<void> {
  await db.query("DELETE FROM pilot_rate_limits WHERE bucket_key = $1", [bucketKey]);
}

/**
 * Re-check a signed-in person's own password before an act that decides or grants access. A
 * wrong password is FORBIDDEN, not UNAUTHENTICATED: the session is still valid.
 */
export async function confirmPassword(
  db: Db,
  userId: string,
  password: unknown,
  bucketKey: string,
): Promise<void> {
  if (typeof password !== "string" || password === "") throw invalid("password is required");
  await consumeRateLimit(db, bucketKey, 5, 900, 900, "too many password attempts; try again later");
  const res = await db.query<{ password_hash: string }>(
    "SELECT password_hash FROM pilot_users WHERE id = $1 AND disabled_at IS NULL",
    [userId],
  );
  const hash = res.rows[0]?.password_hash;
  if (hash === undefined || !(await verifyPassword(password, hash))) {
    throw forbidden("the password is incorrect");
  }
  await clearRateLimit(db, bucketKey);
}

/**
 * SQL, true when the account `column` names is not marked deleted. Projects, companies,
 * memberships and devices are hidden by the views of migration 0022; accounts are not a view,
 * because a name stays on what its owner wrote. Every list of PEOPLE has to ask.
 */
export const notDeleted = (column: string) => `NOT EXISTS (SELECT 1 FROM cocurrent_deletions x
  WHERE x.undone_at IS NULL AND x.subject_id = ${column})`;
/** The same for a `pilot_users` row with alias `u`. */
export const NOT_DELETED = notDeleted("u.id");

/** Never a user-controlled string: only the peer address Fastify resolved. */
export function clientKey(req: FastifyRequest): string {
  return req.ip;
}

/* ---------------------------------------------------------------- identity */

export interface PilotUserRow {
  readonly id: string;
  readonly username: string;
  readonly display_name: string;
  readonly is_product_admin: boolean;
  readonly created_at: Date;
}

export interface BrowserActor {
  readonly kind: "user";
  readonly sessionId: string;
  readonly user: PilotUserRow;
  readonly sessionExpiresAt: Date;
}

/**
 * Who `resolveCaller` found, kept for the handler's own first lookup of the same request so a
 * write still resolves once. Taken, not read: any later lookup goes to the database again.
 */
const resolvedAhead = new WeakMap<FastifyRequest, BrowserActor | DeviceActor>();

function takeResolved<K extends "user" | "device">(req: FastifyRequest, kind: K) {
  const actor = resolvedAhead.get(req);
  if (actor?.kind !== kind) return undefined;
  resolvedAhead.delete(req);
  return actor as Extract<BrowserActor | DeviceActor, { kind: K }>;
}

/**
 * Whether the request's device credential or session resolves. Both are tried: a route that reads
 * only the cookie accepts it whatever the authorization header says. Refuses nothing itself.
 */
export async function resolveCaller(db: Db, req: FastifyRequest): Promise<boolean> {
  for (const lookup of [requireDevice, requireBrowserUser]) {
    try {
      resolvedAhead.set(req, await lookup(db, req));
      return true;
    } catch (cause) {
      if (!(cause instanceof PilotError && cause.code === "UNAUTHENTICATED")) throw cause;
    }
  }
  return false;
}

/**
 * The account behind the request, or null. Nothing is kept for the handler: it looks again once
 * the body is read, so a revocation during a slow upload still takes effect.
 */
export async function callerUserId(db: Db, req: FastifyRequest): Promise<string | null> {
  if (!(await resolveCaller(db, req))) return null;
  const actor = resolvedAhead.get(req) as BrowserActor | DeviceActor;
  resolvedAhead.delete(req);
  return actor.kind === "device" ? actor.userId : actor.user.id;
}

/**
 * The account a page is showing, sent by the dashboard with every request once someone is signed
 * in. A browser has one cookie for all its tabs: without this, a tab still showing one person
 * acts as whoever signed in after them. Absent: nothing is checked.
 */
export const ACCOUNT_HEADER = "x-cocurrent-account";
/** The refusal's first detail. It names nobody: only that the page is behind. */
export const ACCOUNT_CHANGED = "ACCOUNT_CHANGED";

/**
 * Resolve the browser session from the cookie. The session row is re-read on
 * EVERY request, so a logout, an expiry or a revocation takes effect on the
 * very next call rather than at the next token refresh.
 */
export async function requireBrowserUser(db: Db, req: FastifyRequest): Promise<BrowserActor> {
  const ahead = takeResolved(req, "user");
  if (ahead !== undefined) return ahead;
  const token = readCookie(req, PILOT_SESSION_COOKIE);
  if (token === null || token === "") throw unauthenticated("a signed-in session is required");

  const header = req.headers[ACCOUNT_HEADER];
  const shown = typeof header === "string" ? header : null;

  // The account is part of the match, so a refused request writes nothing: not even last_seen_at.
  const res = await db.query<{
    session_id: string;
    expires_at: Date;
    id: string;
    username: string;
    display_name: string;
    is_product_admin: boolean;
    created_at: Date;
  }>(
    `UPDATE pilot_sessions s
        SET last_seen_at = now()
       FROM pilot_users u
      WHERE s.token_sha256 = $1
        AND s.revoked_at IS NULL
        AND s.expires_at > now()
        AND u.id = s.user_id
        AND u.disabled_at IS NULL
        AND ($2::text IS NULL OR u.id::text = $2)
      RETURNING s.id AS session_id, s.expires_at,
                u.id, u.username, u.display_name, u.is_product_admin, u.created_at`,
    [credentialDigest(token), shown],
  );
  const row = res.rows[0];
  if (row === undefined && shown !== null) {
    const live = await db.query(
      `SELECT 1 FROM pilot_sessions s JOIN pilot_users u ON u.id = s.user_id
        WHERE s.token_sha256 = $1 AND s.revoked_at IS NULL AND s.expires_at > now()
          AND u.disabled_at IS NULL`,
      [credentialDigest(token)],
    );
    if (live.rows.length > 0) {
      throw new PilotError("CONFLICT", "this browser is signed in as a different account", [
        ACCOUNT_CHANGED,
      ]);
    }
  }
  if (row === undefined) throw unauthenticated("the session is expired or was signed out");
  return {
    kind: "user",
    sessionId: row.session_id,
    sessionExpiresAt: row.expires_at,
    user: {
      id: row.id,
      username: row.username,
      display_name: row.display_name,
      is_product_admin: row.is_product_admin,
      created_at: row.created_at,
    },
  };
}

export interface DeviceActor {
  readonly kind: "device";
  readonly deviceId: string;
  readonly deviceName: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly userId: string;
  readonly username: string;
  readonly memberId: string;
  readonly authority: PilotAuthority;
  readonly taskRole: string;
  readonly contextRevision: number;
}

/**
 * Resolve a device credential.
 *
 * Revocation AND current membership are checked here, on every authenticated
 * request: the join requires a live pilot_memberships row for the device's user
 * in the device's project, so revoking the device or removing the member stops
 * the very next call. A device never carries a cached role — task_role is read
 * fresh each time.
 *
 * A credential that no longer resolves to an authorised member answers
 * UNAUTHENTICATED, not FORBIDDEN: the credential itself has ceased to identify
 * anyone this service will act for.
 *
 * `last_seen_at` is written at most once a minute per device (CC-035): a read
 * then commits nothing and flushes no WAL. The authenticating read says whether
 * the stored value is older than 60 s (or absent); only then is it updated, and
 * that UPDATE repeats the condition so concurrent requests write it once.
 */
export async function requireDevice(db: Db, req: FastifyRequest): Promise<DeviceActor> {
  const ahead = takeResolved(req, "device");
  if (ahead !== undefined) return ahead;
  const header = req.headers.authorization;
  const match = typeof header === "string" ? /^Bearer\s+(\S+)$/.exec(header) : null;
  if (match?.[1] === undefined) throw unauthenticated("a device credential is required");

  const res = await db.query<{
    device_id: string;
    device_name: string;
    project_id: string;
    project_name: string;
    context_revision: number;
    user_id: string;
    username: string;
    member_id: string;
    authority: PilotAuthority;
    task_role: string;
    seen_stale: boolean;
  }>(
    `SELECT d.id AS device_id, d.name AS device_name,
            p.id AS project_id, p.name AS project_name, p.context_revision,
            u.id AS user_id, u.username,
            m.id AS member_id, m.authority, m.task_role,
            (d.last_seen_at IS NULL OR d.last_seen_at < now() - interval '60 seconds') AS seen_stale
       FROM pilot_devices d, pilot_projects p, pilot_users u, pilot_memberships m
      WHERE d.credential_sha256 = $1
        AND d.revoked_at IS NULL
        AND p.id = d.project_id
        AND u.id = d.user_id
        AND u.disabled_at IS NULL
        AND m.project_id = d.project_id
        AND m.user_id = d.user_id`,
    [credentialDigest(match[1])],
  );
  const row = res.rows[0];
  if (row === undefined) {
    throw unauthenticated("the device credential is revoked or no longer identifies a member");
  }
  if (row.seen_stale) {
    await db.query(
      `UPDATE pilot_devices SET last_seen_at = now()
        WHERE id = $1 AND revoked_at IS NULL
          AND (last_seen_at IS NULL OR last_seen_at < now() - interval '60 seconds')`,
      [row.device_id],
    );
  }
  return {
    kind: "device",
    deviceId: row.device_id,
    deviceName: row.device_name,
    projectId: row.project_id,
    projectName: row.project_name,
    contextRevision: row.context_revision,
    userId: row.user_id,
    username: row.username,
    memberId: row.member_id,
    authority: row.authority,
    taskRole: row.task_role,
  };
}

/* ----------------------------------------------------------- authorisation */

export interface ProjectAccess {
  readonly projectId: string;
  readonly isProductAdmin: boolean;
  /** Null when the caller is an Admin who is not a member of this project. */
  readonly membership: {
    readonly memberId: string;
    readonly authority: PilotAuthority;
    readonly taskRole: string;
  } | null;
  readonly contextRevision: number;
}

/** True when the caller may publish knowledge, notes and file shares here. */
export function canPublish(access: ProjectAccess): boolean {
  return access.membership?.authority === "pm";
}

/** Authority recorded ON a publication. Admin outranks a PM membership. */
export function publisherAuthority(access: ProjectAccess): PilotPublisherAuthority {
  return access.isProductAdmin ? "admin" : "pm";
}

export function requirePublisher(access: ProjectAccess): PilotPublisherAuthority {
  if (!canPublish(access)) throw forbidden("only a PM or Product Admin may publish here");
  return publisherAuthority(access);
}

/**
 * Resolve what this signed-in user may do in this project.
 *
 * A non-member who is not a Product Admin gets NOT_FOUND, never FORBIDDEN, so
 * an outsider cannot use the API to discover which project ids exist.
 */
export async function requireProjectAccess(
  db: Db,
  user: PilotUserRow,
  projectId: string,
): Promise<ProjectAccess> {
  const res = await db.query<{
    context_revision: number;
    member_id: string | null;
    authority: PilotAuthority | null;
    task_role: string | null;
  }>(
    `SELECT p.context_revision, m.id AS member_id, m.authority, m.task_role
       FROM pilot_projects p
       LEFT JOIN pilot_memberships m ON m.project_id = p.id AND m.user_id = $2
      WHERE p.id = $1`,
    [projectId, user.id],
  );
  const row = res.rows[0];
  if (row === undefined) throw notFound("no such project");
  // Project content is read only as a project member: the operator (D4) and a company admin
  // who is not a member (D5) are answered exactly as for a project that does not exist.
  if (row.member_id === null) throw notFound("no such project");
  return {
    projectId,
    isProductAdmin: false,
    contextRevision: row.context_revision,
    membership:
      row.member_id === null || row.authority === null || row.task_role === null
        ? null
        : { memberId: row.member_id, authority: row.authority, taskRole: row.task_role },
  };
}

export function requireProductAdmin(user: PilotUserRow): void {
  if (!user.is_product_admin) throw forbidden("this action requires Product Admin");
}

/** The one shared normalisation rule, re-exported for the server's callers. */
export { normalisePilotTaskRole as normaliseTaskRole } from "@cocurrent/contracts";
