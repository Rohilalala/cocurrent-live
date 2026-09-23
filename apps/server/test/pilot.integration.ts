import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { createPool } from "../src/pool.js";
import { migrate } from "../src/migrate.js";
import { buildDemoServer } from "../src/demo-server.js";
import type { DemoRuntime } from "../src/demo-runtime.js";
import { hashPassword } from "../src/pilot/crypto.js";

/**
 * End-to-end gate for the authenticated pilot slice, against a REAL database.
 *
 * Opt-in: requires COCURRENT_TEST_DATABASE_URL pointing at a DEDICATED, EMPTY
 * database. It creates its own isolated synthetic accounts and projects and
 * touches no verification table.
 *
 *   COCURRENT_TEST_DATABASE_URL=postgresql://... pnpm --filter @cocurrent/server test:integration
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";
const ORIGIN = "http://localhost:4317";
const HOST = "localhost:4317";

/** Only /demo/* uses this; the pilot slice never reaches it. */
const stubRuntime = {
  readContext: async () => ({ ok: false as const, problems: [] }),
  readStatus: async () => ({ ok: false as const, problems: [] }),
  events: new EventEmitter(),
} as unknown as DemoRuntime;

const json = (res: { payload: string }): Record<string, unknown> =>
  JSON.parse(res.payload) as Record<string, unknown>;
const data = (res: { payload: string }): Record<string, unknown> =>
  json(res).data as Record<string, unknown>;

describe.skipIf(DATABASE_URL === "")("pilot vertical slice", () => {
  let pool: Pool;
  let app: FastifyInstance;
  let dataDir: string;

  // Unique per run so repeated runs against one database cannot collide.
  const tag = randomUUID().slice(0, 8);
  const adminName = `admin-${tag}`;
  const memberName = `dev-${tag}`;
  const adminPassword = "correct horse battery staple";

  let adminCookie = "";
  let memberCookie = "";
  let memberUserId = "";
  let projectId = "";
  let memberMembershipId = "";
  let deviceCredential = "";
  let firstBundleHash = "";

  const asAdmin = (extra: Record<string, string> = {}): Record<string, string> => ({
    cookie: adminCookie,
    origin: ORIGIN,
    host: HOST,
    ...extra,
  });
  const asDevice = (extra: Record<string, string> = {}): Record<string, string> => ({
    authorization: `Bearer ${deviceCredential}`,
    host: HOST,
    ...extra,
  });

  beforeAll(async () => {
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    // Same convention as the other integration suites: one database serves
    // them all and the migrate suite deliberately leaves a synthetic appended
    // migration in the ledger, which the real migrator then rightly refuses.
    // Reset the schema so this file starts from a known-empty database.
    await pool.query("DROP SCHEMA IF EXISTS public CASCADE");
    await pool.query("CREATE SCHEMA public");
    await migrate(pool);
    dataDir = mkdtempSync(join(tmpdir(), "pilot-files-"));

    app = buildDemoServer({
      runtime: stubRuntime,
      tokenFile: join(dataDir, "demo-token"),
      token: "unused-demo-token",
      pilot: {
        pool,
        config: {
          enabled: true,
          dataDir,
          webDir: null,
          secureCookies: false,
          allowedOrigins: [ORIGIN],
          sessionTtlHours: 12,
        },
      },
    });
    await app.ready();

    await pool.query(
      `INSERT INTO pilot_users (id, username, username_key, display_name, password_hash, is_product_admin)
       VALUES ($1, $2, lower($2), $3, $4, true)`,
      [randomUUID(), adminName, "Bootstrap Admin", await hashPassword(adminPassword)],
    );
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });

  test("login issues an opaque session and a wrong password is refused", async () => {
    const bad = await app.inject({
      method: "POST",
      url: "/pilot/v1/auth/login",
      headers: { origin: ORIGIN, host: HOST },
      payload: { username: adminName, password: "not the password" },
    });
    expect(bad.statusCode).toBe(401);
    expect((json(bad).error as { code: string }).code).toBe("UNAUTHENTICATED");

    const res = await app.inject({
      method: "POST",
      url: "/pilot/v1/auth/login",
      headers: { origin: ORIGIN, host: HOST },
      payload: { username: adminName, password: adminPassword },
    });
    expect(res.statusCode).toBe(200);
    const setCookie = res.headers["set-cookie"];
    const raw = Array.isArray(setCookie) ? setCookie[0] : setCookie;
    expect(raw).toContain("HttpOnly");
    expect(raw).toContain("SameSite=Lax");
    // Loopback HTTP: Secure must be absent or the cookie never comes back.
    expect(raw).not.toContain("Secure");
    adminCookie = (raw ?? "").split(";")[0] ?? "";
    expect((data(res).user as { isProductAdmin: boolean }).isProductAdmin).toBe(true);
  });

  test("a mutation without an Origin header is refused", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/pilot/v1/organizations",
      headers: { cookie: adminCookie, host: HOST },
      payload: { name: `org-${tag}` },
    });
    expect(res.statusCode).toBe(403);
  });

  test("admin creates an organization, project, member and second user", async () => {
    // The operator creates the company with its first admin, here the same bootstrap account,
    // which then acts as that company's admin (docs/company-dashboard/SPEC.md D4, D12).
    const bootstrap = await pool.query<{ id: string }>(
      "SELECT id FROM pilot_users WHERE username_key = $1",
      [adminName],
    );
    const org = await app.inject({
      method: "POST",
      url: "/pilot/v1/organizations",
      headers: asAdmin(),
      payload: { name: `org-${tag}`, firstAdminUserId: bootstrap.rows[0]?.id },
    });
    expect(org.statusCode, org.payload).toBe(201);

    const project = await app.inject({
      method: "POST",
      url: "/pilot/v1/projects",
      headers: asAdmin(),
      payload: { organizationId: data(org).id, name: `project-${tag}` },
    });
    expect(project.statusCode).toBe(201);
    projectId = data(project).id as string;

    const user = await app.inject({
      method: "POST",
      url: "/pilot/v1/users",
      headers: asAdmin(),
      payload: {
        username: memberName,
        password: "another long enough password",
        displayName: "Backend Dev",
      },
    });
    expect(user.statusCode).toBe(201);
    memberUserId = data(user).id as string;

    const member = await app.inject({
      method: "POST",
      url: `/pilot/v1/projects/${projectId}/members`,
      headers: asAdmin(),
      payload: { userId: memberUserId, authority: "member", taskRole: "backend" },
    });
    expect(member.statusCode).toBe(201);
    memberMembershipId = data(member).memberId as string;

    // The admin joins as PM so PM-scoped rules are exercised too.
    const adminUser = await pool.query<{ id: string }>(
      "SELECT id FROM pilot_users WHERE username_key = $1",
      [adminName],
    );
    const pm = await app.inject({
      method: "POST",
      url: `/pilot/v1/projects/${projectId}/members`,
      headers: asAdmin(),
      payload: { userId: adminUser.rows[0]?.id, authority: "pm", taskRole: "reviewer" },
    });
    expect(pm.statusCode).toBe(201);

    const login = await app.inject({
      method: "POST",
      url: "/pilot/v1/auth/login",
      headers: { origin: ORIGIN, host: HOST },
      payload: { username: memberName, password: "another long enough password" },
    });
    expect(login.statusCode).toBe(200);
    const raw = login.headers["set-cookie"];
    memberCookie = ((Array.isArray(raw) ? raw[0] : raw) ?? "").split(";")[0] ?? "";
  });

  test("a member cannot import knowledge or change a role", async () => {
    const write = await app.inject({
      method: "POST",
      url: `/pilot/v1/projects/${projectId}/knowledge/import`,
      headers: { cookie: memberCookie, origin: ORIGIN, host: HOST },
      payload: {
        expectedKnowledgeRevision: 0,
        document: { schemaVersion: "1", title: "nope", nodes: [], edges: [] },
      },
    });
    expect(write.statusCode).toBe(403);

    const role = await app.inject({
      method: "PATCH",
      url: `/pilot/v1/projects/${projectId}/members/${memberMembershipId}`,
      headers: { cookie: memberCookie, origin: ORIGIN, host: HOST },
      payload: { taskRole: "frontend" },
    });
    expect(role.statusCode).toBe(403);
  });

  test("knowledge import replaces atomically and refuses a stale revision", async () => {
    const document = {
      schemaVersion: "1",
      title: "Slice graph",
      nodes: [
        {
          id: "req-1",
          kind: "requirement",
          title: "Everyone sees this",
          body: "project wide",
          roleKeys: [],
          sourceRefs: [],
        },
        {
          id: "con-1",
          kind: "contract",
          title: "Backend only",
          body: "role scoped",
          roleKeys: ["backend"],
          sourceRefs: [],
        },
        {
          id: "con-2",
          kind: "contract",
          title: "Frontend only",
          body: "role scoped",
          roleKeys: ["frontend"],
          sourceRefs: [],
        },
      ],
      edges: [{ id: "e1", source: "con-1", target: "req-1", type: "satisfies" }],
    };

    const broken = await app.inject({
      method: "POST",
      url: `/pilot/v1/projects/${projectId}/knowledge/import`,
      headers: asAdmin(),
      payload: {
        expectedKnowledgeRevision: 0,
        document: {
          ...document,
          edges: [{ id: "e9", source: "req-1", target: "ghost", type: "x" }],
        },
      },
    });
    expect(broken.statusCode).toBe(400);

    const first = await app.inject({
      method: "POST",
      url: `/pilot/v1/projects/${projectId}/knowledge/import`,
      headers: asAdmin(),
      payload: { expectedKnowledgeRevision: 0, document },
    });
    expect(first.statusCode).toBe(201);
    expect((data(first).revision as { revision: number }).revision).toBe(1);

    // Replaying the same expected revision must lose: the head has moved.
    const stale = await app.inject({
      method: "POST",
      url: `/pilot/v1/projects/${projectId}/knowledge/import`,
      headers: asAdmin(),
      payload: { expectedKnowledgeRevision: 0, document },
    });
    expect(stale.statusCode).toBe(409);
  });

  test("device pairing: preview, approve, and a credential issued exactly once", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/pilot/v1/device-pairings",
      headers: { host: HOST },
      payload: { deviceName: "laptop", projectId },
    });
    expect(created.statusCode).toBe(201);
    const pairingId = data(created).pairingId as string;
    const userCode = data(created).userCode as string;
    const pollSecret = data(created).pollSecret as string;

    const pending = await app.inject({
      method: "GET",
      url: `/pilot/v1/device-pairings/${pairingId}`,
      headers: { "x-cocurrent-pairing-secret": pollSecret, host: HOST },
    });
    expect(data(pending).state).toBe("pending");
    expect(data(pending).deviceCredential).toBeNull();

    // A wrong poll secret is indistinguishable from an unknown pairing.
    const wrongSecret = await app.inject({
      method: "GET",
      url: `/pilot/v1/device-pairings/${pairingId}`,
      headers: { "x-cocurrent-pairing-secret": "not-the-secret", host: HOST },
    });
    expect(wrongSecret.statusCode).toBe(404);

    const preview = await app.inject({
      method: "POST",
      url: "/pilot/v1/device-pairings/preview",
      headers: asAdmin(),
      payload: { userCode },
    });
    expect(preview.statusCode).toBe(200);
    expect(data(preview).deviceName).toBe("laptop");
    expect(data(preview).projectName).toBe(`project-${tag}`);

    const approved = await app.inject({
      method: "POST",
      url: "/pilot/v1/device-pairings/approve",
      headers: asAdmin(),
      payload: { userCode },
    });
    expect(approved.statusCode).toBe(200);
    // A browser is never handed a credential.
    expect(data(approved).deviceCredential).toBeNull();

    const twice = await app.inject({
      method: "POST",
      url: "/pilot/v1/device-pairings/approve",
      headers: asAdmin(),
      payload: { userCode },
    });
    expect(twice.statusCode).toBe(409);

    const claimed = await app.inject({
      method: "GET",
      url: `/pilot/v1/device-pairings/${pairingId}`,
      headers: { "x-cocurrent-pairing-secret": pollSecret, host: HOST },
    });
    expect(data(claimed).state).toBe("claimed");
    deviceCredential = data(claimed).deviceCredential as string;
    expect(typeof deviceCredential).toBe("string");

    // Issued exactly once; a replayed poll gets nothing.
    const replay = await app.inject({
      method: "GET",
      url: `/pilot/v1/device-pairings/${pairingId}`,
      headers: { "x-cocurrent-pairing-secret": pollSecret, host: HOST },
    });
    expect(data(replay).deviceCredential).toBeNull();
  });

  test("device identity resolves user, project, authority and role", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/pilot/v1/device/me",
      headers: asDevice(),
    });
    expect(res.statusCode).toBe(200);
    expect((data(res).user as { username: string }).username).toBe(adminName);
    expect((data(res).project as { id: string }).id).toBe(projectId);
    expect(data(res).authority).toBe("pm");
    expect(data(res).taskRole).toBe("reviewer");
    expect(data(res).latestSession).toBeNull();
  });

  test("context delivery selects by role and the inspector agrees exactly", async () => {
    const current = await app.inject({
      method: "GET",
      url: "/pilot/v1/context/current",
      headers: asDevice(),
    });
    expect(current.statusCode).toBe(200);
    const bundle = data(current).bundle as {
      bundleHash: string;
      taskRole: string;
      memberId: string;
      items: { sourceRef: string }[];
      renderedCharacters: number;
    };
    firstBundleHash = bundle.bundleHash;
    expect(bundle.taskRole).toBe("reviewer");
    // A reviewer sees the project-wide node and neither role-scoped contract.
    const refs = bundle.items.map((i) => i.sourceRef);
    expect(refs).toContain("knowledge:rev:1#req-1");
    expect(refs).not.toContain("knowledge:rev:1#con-1");
    expect(refs).not.toContain("knowledge:rev:1#con-2");
    // con-1's only edge endpoint is excluded, so the edge is dropped too.
    expect(refs.some((r) => r.startsWith("edge:"))).toBe(false);
    expect(bundle.renderedCharacters).toBeLessThanOrEqual(8000);

    const unchanged = await app.inject({
      method: "GET",
      url: `/pilot/v1/context/current?knownBundleHash=${firstBundleHash}`,
      headers: asDevice(),
    });
    expect(data(unchanged).unchanged).toBe(true);
    expect(data(unchanged).bundle).toBeNull();
    expect((data(unchanged).receipt as { bundleHash: string }).bundleHash).toBe(firstBundleHash);

    // The inspector must produce the same semantic bundle for the same member.
    const memberIdOfDevice = bundle.memberId;
    const preview = await app.inject({
      method: "GET",
      url: `/pilot/v1/projects/${projectId}/context-preview?memberId=${memberIdOfDevice}`,
      headers: asAdmin(),
    });
    expect(preview.statusCode).toBe(200);
    expect((data(preview).bundle as { bundleHash: string }).bundleHash).toBe(firstBundleHash);
  });

  test("a member cannot inspect another member's context", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/pilot/v1/projects/${projectId}/context-preview?memberId=${memberMembershipId}`,
      headers: { cookie: memberCookie, host: HOST },
    });
    // The member IS memberMembershipId, so this one is allowed.
    expect(res.statusCode).toBe(200);

    const other = await pool.query<{ id: string }>(
      "SELECT id FROM pilot_memberships WHERE project_id = $1 AND id <> $2 LIMIT 1",
      [projectId, memberMembershipId],
    );
    const denied = await app.inject({
      method: "GET",
      url: `/pilot/v1/projects/${projectId}/context-preview?memberId=${other.rows[0]?.id}`,
      headers: { cookie: memberCookie, host: HOST },
    });
    expect(denied.statusCode).toBe(403);
  });

  test("context.prepared is backed by an issued bundle and cannot be invented", async () => {
    const bogus = await app.inject({
      method: "POST",
      url: "/pilot/v1/sessions/events",
      headers: asDevice(),
      payload: { sessionKey: "s1", event: "context.prepared", bundleHash: "never-issued" },
    });
    expect(bogus.statusCode).toBe(400);

    const smuggle = await app.inject({
      method: "POST",
      url: "/pilot/v1/sessions/events",
      headers: asDevice(),
      payload: { sessionKey: "s1", event: "session.started", transcript: "secret prompt text" },
    });
    expect(smuggle.statusCode).toBe(400);

    const started = await app.inject({
      method: "POST",
      url: "/pilot/v1/sessions/events",
      headers: asDevice(),
      payload: { sessionKey: "s1", event: "session.started", client: "claude-code" },
    });
    expect(started.statusCode).toBe(200);

    const prepared = await app.inject({
      method: "POST",
      url: "/pilot/v1/sessions/events",
      headers: asDevice(),
      payload: { sessionKey: "s1", event: "context.prepared", bundleHash: firstBundleHash },
    });
    expect(prepared.statusCode).toBe(200);
    expect(typeof data(prepared).receivedAt).toBe("string");
  });

  test("a note publication returns the resulting revision and changes the hash", async () => {
    const before = await app.inject({
      method: "GET",
      url: "/pilot/v1/context/current",
      headers: asDevice(),
    });
    const beforeHash = (data(before).bundle as { bundleHash: string }).bundleHash;

    const note = await app.inject({
      method: "POST",
      url: `/pilot/v1/projects/${projectId}/notes`,
      headers: asAdmin(),
      payload: {
        title: "Decision",
        body: "We ship the slice first.",
        audience: { kind: "project" },
      },
    });
    expect(note.statusCode).toBe(201);
    const revisionFromMutation = data(note).contextRevision as number;
    // The account is also the operator, but operator authority never applies inside a
    // project (docs/company-dashboard/SPEC.md D4): the publication records its PM role.
    expect((data(note).actor as { authority: string }).authority).toBe("pm");

    const after = await app.inject({
      method: "GET",
      url: "/pilot/v1/context/current",
      headers: asDevice(),
    });
    const afterBundle = data(after).bundle as { bundleHash: string; contextRevision: number };
    expect(afterBundle.contextRevision).toBe(revisionFromMutation);
    expect(afterBundle.bundleHash).not.toBe(beforeHash);
  });

  test("a role change restages context and preserves the prepared role", async () => {
    const deviceMember = await pool.query<{ id: string }>(
      `SELECT m.id FROM pilot_memberships m
         JOIN pilot_devices d ON d.user_id = m.user_id AND d.project_id = m.project_id
        WHERE m.project_id = $1 LIMIT 1`,
      [projectId],
    );
    const membershipId = deviceMember.rows[0]?.id;

    const patched = await app.inject({
      method: "PATCH",
      url: `/pilot/v1/projects/${projectId}/members/${membershipId}`,
      headers: asAdmin(),
      payload: { taskRole: "backend" },
    });
    expect(patched.statusCode).toBe(200);

    const after = await app.inject({
      method: "GET",
      url: "/pilot/v1/context/current",
      headers: asDevice(),
    });
    const bundle = data(after).bundle as { taskRole: string; items: { sourceRef: string }[] };
    // The next fetch reflects the new role: backend now sees con-1 and its edge.
    expect(bundle.taskRole).toBe("backend");
    const refs = bundle.items.map((i) => i.sourceRef);
    expect(refs).toContain("knowledge:rev:1#con-1");
    expect(refs).toContain("edge:rev:1#e1");

    const sessions = await app.inject({
      method: "GET",
      url: `/pilot/v1/projects/${projectId}/sessions`,
      headers: asAdmin(),
    });
    const rows = (data(sessions).sessions as Record<string, unknown>[]).filter(
      (s) => s.sessionKey === "s1",
    );
    expect(rows).toHaveLength(1);
    const row = rows[0] as Record<string, unknown>;
    // Frozen at issue time; the role change did not rewrite it.
    expect(row.preparedTaskRole).toBe("reviewer");
    expect(row.preparedBundleHash).toBe(firstBundleHash);
    expect(row.currentTaskRole).toBe("backend");
    expect(row.contextStale).toBe(true);
    // Observed freshness, not a process state.
    expect(["recent", "earlier", "none", "ended"]).toContain(row.recentActivity);
    expect(row.recentActivity).toBe("recent");
    expect(row.endedAt).toBeNull();
  });

  test("private uploads stay out of context until an explicit share", async () => {
    const upload = await app.inject({
      method: "POST",
      url: `/pilot/v1/projects/${projectId}/files`,
      headers: asAdmin({
        "content-type": "text/markdown",
        "x-cocurrent-filename": "runbook.md",
      }),
      payload: "# Runbook\n\nRestart the service.\n",
    });
    expect(upload.statusCode).toBe(201);
    const fileId = (data(upload).file as { id: string; visibility: string }).id;
    expect((data(upload).file as { visibility: string }).visibility).toBe("private");

    const binary = await app.inject({
      method: "POST",
      url: `/pilot/v1/projects/${projectId}/files`,
      headers: asAdmin({ "content-type": "text/plain", "x-cocurrent-filename": "bin.txt" }),
      payload: Buffer.from([0x68, 0x69, 0x00, 0x21]),
    });
    expect(binary.statusCode).toBe(400);

    const wrongType = await app.inject({
      method: "POST",
      url: `/pilot/v1/projects/${projectId}/files`,
      headers: asAdmin({ "content-type": "image/png", "x-cocurrent-filename": "x.png" }),
      payload: "not an image",
    });
    expect(wrongType.statusCode).toBe(415);

    const beforeShare = await app.inject({
      method: "GET",
      url: "/pilot/v1/context/current",
      headers: asDevice(),
    });
    const beforeRefs = (data(beforeShare).bundle as { items: { sourceRef: string }[] }).items.map(
      (i) => i.sourceRef,
    );
    // Uploaded by this very user, and still absent: private means private.
    expect(beforeRefs).not.toContain(`file:${fileId}`);

    // A member must not even see another member's private upload.
    const peek = await app.inject({
      method: "GET",
      url: `/pilot/v1/projects/${projectId}/files/${fileId}`,
      headers: { cookie: memberCookie, host: HOST },
    });
    expect(peek.statusCode).toBe(404);

    const shared = await app.inject({
      method: "POST",
      url: `/pilot/v1/projects/${projectId}/files/${fileId}/share`,
      headers: asAdmin(),
      payload: { audience: { kind: "project" } },
    });
    expect(shared.statusCode).toBe(200);
    // The SHARER's authority, recorded at share time, and separate from the
    // uploader's: the PM role, since operator authority never applies in a project (D4).
    expect((data(shared).file as { sharedByAuthority: string }).sharedByAuthority).toBe("pm");

    const afterShare = await app.inject({
      method: "GET",
      url: "/pilot/v1/context/current",
      headers: asDevice(),
    });
    const afterRefs = (data(afterShare).bundle as { items: { sourceRef: string }[] }).items.map(
      (i) => i.sourceRef,
    );
    expect(afterRefs).toContain(`file:${fileId}`);
  });

  test("cross-project reads answer NOT_FOUND rather than FORBIDDEN", async () => {
    const org = await app.inject({
      method: "POST",
      url: "/pilot/v1/organizations",
      headers: asAdmin(),
      payload: {
        name: `other-org-${tag}`,
        firstAdminUserId: (
          await pool.query<{ id: string }>("SELECT id FROM pilot_users WHERE username_key = $1", [
            adminName,
          ])
        ).rows[0]?.id,
      },
    });
    const other = await app.inject({
      method: "POST",
      url: "/pilot/v1/projects",
      headers: asAdmin(),
      payload: { organizationId: data(org).id, name: `other-${tag}` },
    });
    const otherId = data(other).id as string;

    const asMember = await app.inject({
      method: "GET",
      url: `/pilot/v1/projects/${otherId}/knowledge`,
      headers: { cookie: memberCookie, host: HOST },
    });
    expect(asMember.statusCode).toBe(404);

    // A device is confined to the project it was paired to.
    const asOtherProject = await app.inject({
      method: "GET",
      url: `/pilot/v1/projects/${otherId}/knowledge`,
      headers: asDevice(),
    });
    expect(asOtherProject.statusCode).toBe(404);
  });

  test("mixed credentials are refused rather than resolved", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/pilot/v1/projects/${projectId}/knowledge`,
      headers: { ...asDevice(), cookie: adminCookie },
    });
    expect(res.statusCode).toBe(400);
    expect((json(res).error as { code: string }).code).toBe("INVALID_INPUT");
  });

  test("logout invalidates the session server-side", async () => {
    const login = await app.inject({
      method: "POST",
      url: "/pilot/v1/auth/login",
      headers: { origin: ORIGIN, host: HOST },
      payload: { username: memberName, password: "another long enough password" },
    });
    const raw = login.headers["set-cookie"];
    const cookie = ((Array.isArray(raw) ? raw[0] : raw) ?? "").split(";")[0] ?? "";

    const before = await app.inject({
      method: "GET",
      url: "/pilot/v1/auth/me",
      headers: { cookie, host: HOST },
    });
    expect(before.statusCode).toBe(200);

    await app.inject({
      method: "POST",
      url: "/pilot/v1/auth/logout",
      headers: { cookie, origin: ORIGIN, host: HOST },
    });

    // The same cookie value must now fail: clearing it client-side is not enough.
    const after = await app.inject({
      method: "GET",
      url: "/pilot/v1/auth/me",
      headers: { cookie, host: HOST },
    });
    expect(after.statusCode).toBe(401);
  });

  test("a revoked device fails its next request", async () => {
    const devices = await app.inject({
      method: "GET",
      url: "/pilot/v1/devices",
      headers: asAdmin(),
    });
    const list = json(devices).data as { id: string }[];
    const deviceId = list[0]?.id;

    const stillWorks = await app.inject({
      method: "GET",
      url: "/pilot/v1/device/me",
      headers: asDevice(),
    });
    expect(stillWorks.statusCode).toBe(200);

    const revoked = await app.inject({
      method: "POST",
      url: `/pilot/v1/devices/${deviceId}/revoke`,
      headers: asAdmin(),
    });
    expect(revoked.statusCode).toBe(200);

    const after = await app.inject({
      method: "GET",
      url: "/pilot/v1/device/me",
      headers: asDevice(),
    });
    expect(after.statusCode).toBe(401);
  });

  test("the existing demo routes are untouched by the pilot mount", async () => {
    const unauth = await app.inject({ method: "GET", url: "/demo/status" });
    expect(unauth.statusCode).toBe(401);
    // The demo envelope, not the pilot one: two separate contracts on one port.
    expect(JSON.parse(unauth.payload)).toEqual({
      ok: false,
      error: { code: "UNAUTHENTICATED", message: "missing or bad token" },
    });
  });
});
