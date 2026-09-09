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
 * Does a context read have an atomic consistency point?
 *
 * The reader takes the project's context revision and then reads knowledge,
 * notes and files. A publication that commits BETWEEN those reads is the case
 * that matters: if the reader can see the new note while still reporting the
 * old revision, the receipt, the delivery provenance row and every downstream
 * staleness comparison describe a state that never existed.
 *
 * The interleaving is forced deterministically rather than raced: the pool is
 * wrapped so the revision read parks until the publication has COMMITTED.
 *
 * Opt-in, like every *.integration.ts here:
 *   COCURRENT_TEST_DATABASE_URL=postgresql://... pnpm test:integration
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";
const ORIGIN = "http://localhost:4317";
const HOST = "localhost:4317";

/** Read a property through a proxy, keeping a method bound to the real object. */
const passThrough = (target: object, prop: string | symbol): unknown => {
  const value = Reflect.get(target, prop) as unknown;
  return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
};

/** The exact statement loadContextSources opens with. */
const REVISION_READ = "SELECT context_revision FROM pilot_projects";

const stubRuntime = {
  readContext: async () => ({ ok: false as const, problems: [] }),
  readStatus: async () => ({ ok: false as const, problems: [] }),
  events: new EventEmitter(),
} as unknown as DemoRuntime;

const json = (res: { payload: string }): Record<string, unknown> =>
  JSON.parse(res.payload) as Record<string, unknown>;
const data = (res: { payload: string }): Record<string, unknown> =>
  json(res).data as Record<string, unknown>;

describe.skipIf(DATABASE_URL === "")("pilot context snapshot consistency", () => {
  let pool: Pool;
  let app: FastifyInstance;
  let dataDir: string;

  const tag = randomUUID().slice(0, 8);
  const adminName = `ctxadmin-${tag}`;
  const adminPassword = "correct horse battery staple";

  let adminCookie = "";
  let projectId = "";
  let deviceCredential = "";

  /* ----------------------------------------------------------------- gate */
  let armed = false;
  let reached!: () => void;
  let release!: () => void;
  let reachedPromise: Promise<void> = Promise.resolve();
  let releasePromise: Promise<void> = Promise.resolve();

  const armRevisionRead = (): void => {
    armed = true;
    reachedPromise = new Promise<void>((r) => (reached = r));
    releasePromise = new Promise<void>((r) => (release = r));
  };

  const asAdmin = (extra: Record<string, string> = {}): Record<string, string> => ({
    cookie: adminCookie,
    origin: ORIGIN,
    host: HOST,
    ...extra,
  });
  const asDevice = (): Record<string, string> => ({
    authorization: `Bearer ${deviceCredential}`,
    host: HOST,
  });

  beforeAll(async () => {
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    await pool.query("DROP SCHEMA IF EXISTS public CASCADE");
    await pool.query("CREATE SCHEMA public");
    await migrate(pool);
    dataDir = mkdtempSync(join(tmpdir(), "pilot-consistency-"));

    /*
     * Park the FIRST armed revision read after it has returned its row, so the
     * publication below commits inside the reader's own read sequence.
     *
     * The gate is applied to the pool AND to every client it hands out, so it
     * survives the reader moving from `pool.query` to a transaction on its own
     * client — and would re-arm if that move were ever reverted. The publisher
     * takes a different client and is never parked, because the gate is
     * one-shot: `armed` is cleared by the first read that trips it.
     */
    const gate = async (text: string): Promise<void> => {
      if (!armed || !text.includes(REVISION_READ)) return;
      armed = false;
      reached();
      await releasePromise;
    };
    const gatedQuery =
      (target: { query: (...a: unknown[]) => Promise<unknown> }) =>
      async (...args: unknown[]): Promise<unknown> => {
        const text = typeof args[0] === "string" ? args[0] : "";
        const result = await target.query(...args);
        await gate(text);
        return result;
      };
    const gatedPool = new Proxy(pool, {
      get(target, prop) {
        if (prop === "query") {
          return gatedQuery(target as unknown as { query: (...a: unknown[]) => Promise<unknown> });
        }
        if (prop === "connect") {
          return async (): Promise<unknown> => {
            const client = await target.connect();
            return new Proxy(client, {
              get(c, p) {
                if (p === "query") {
                  return gatedQuery(
                    c as unknown as { query: (...a: unknown[]) => Promise<unknown> },
                  );
                }
                return passThrough(c, p);
              },
            });
          };
        }
        return passThrough(target, prop);
      },
    }) as Pool;

    app = buildDemoServer({
      runtime: stubRuntime,
      tokenFile: join(dataDir, "demo-token"),
      token: "unused-demo-token",
      pilot: {
        pool: gatedPool,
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
      [randomUUID(), adminName, "Consistency Admin", await hashPassword(adminPassword)],
    );

    const login = await app.inject({
      method: "POST",
      url: "/pilot/v1/auth/login",
      headers: { origin: ORIGIN, host: HOST },
      payload: { username: adminName, password: adminPassword },
    });
    adminCookie = (login.headers["set-cookie"] as string).split(";")[0] ?? "";

    const org = await app.inject({
      method: "POST",
      url: "/pilot/v1/organizations",
      headers: asAdmin(),
      payload: { name: `org-${tag}` },
    });
    const project = await app.inject({
      method: "POST",
      url: "/pilot/v1/projects",
      headers: asAdmin(),
      payload: { organizationId: data(org).id, name: `project-${tag}` },
    });
    projectId = data(project).id as string;

    const adminUser = await pool.query<{ id: string }>(
      "SELECT id FROM pilot_users WHERE username_key = $1",
      [adminName],
    );
    await app.inject({
      method: "POST",
      url: `/pilot/v1/projects/${projectId}/members`,
      headers: asAdmin(),
      payload: { userId: adminUser.rows[0]?.id, authority: "pm", taskRole: "reviewer" },
    });

    const pairing = await app.inject({
      method: "POST",
      url: "/pilot/v1/device-pairings",
      headers: { host: HOST },
      payload: { deviceName: "consistency-laptop", projectId },
    });
    const pairingId = data(pairing).pairingId as string;
    await app.inject({
      method: "POST",
      url: "/pilot/v1/device-pairings/approve",
      headers: asAdmin(),
      payload: { userCode: data(pairing).userCode },
    });
    const claimed = await app.inject({
      method: "GET",
      url: `/pilot/v1/device-pairings/${pairingId}`,
      headers: { "x-cocurrent-pairing-secret": data(pairing).pollSecret as string, host: HOST },
    });
    deviceCredential = data(claimed).deviceCredential as string;
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });

  test("a publication committed mid-read never yields a mixed revision and body", async () => {
    const marker = `interleaved-${tag}`;

    armRevisionRead();
    const reading = app.inject({
      method: "GET",
      url: "/pilot/v1/context/current",
      headers: asDevice(),
    });

    await reachedPromise;

    const published = await app.inject({
      method: "POST",
      url: `/pilot/v1/projects/${projectId}/notes`,
      headers: asAdmin(),
      payload: { title: marker, body: `body of ${marker}`, audience: { kind: "project" } },
    });
    expect(published.statusCode).toBe(201);
    const publishedRevision = data(published).contextRevision as number;

    release();
    const res = await reading;
    expect(res.statusCode).toBe(200);

    const bundle = data(res).bundle as {
      contextRevision: number;
      renderedContext: string;
      items: { title: string }[];
    };
    const receipt = data(res).receipt as { contextRevision: number; bundleHash: string };

    const carriesTheNote =
      bundle.renderedContext.includes(marker) || bundle.items.some((i) => i.title === marker);

    // Either answer is correct on its own; the pairing is what must hold.
    // Content from revision N+1 may never be labelled revision N.
    if (carriesTheNote) {
      expect(receipt.contextRevision).toBe(publishedRevision);
      expect(bundle.contextRevision).toBe(publishedRevision);
    } else {
      expect(receipt.contextRevision).toBe(publishedRevision - 1);
    }

    // The delivery provenance row must agree with the receipt it was written for.
    const delivery = await pool.query<{ context_revision: number }>(
      "SELECT context_revision FROM pilot_context_deliveries WHERE bundle_hash = $1",
      [receipt.bundleHash],
    );
    expect(delivery.rows[0]?.context_revision).toBe(receipt.contextRevision);
  });
});
