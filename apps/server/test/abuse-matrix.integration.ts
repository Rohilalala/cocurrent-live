import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { comparePaths, manifestHash } from "@cocurrent/contracts";
import { MAX_BLOB_BYTES, MAX_OVERLAY_BYTES } from "../src/collab/transport.js";
import { OPERATIONS_BODY_LIMIT } from "../src/collab/operations.js";
import { credentialDigest, hashPassword } from "../src/pilot/crypto.js";
import { registerPilot } from "../src/pilot/routes.js";
import { createPool } from "../src/pool.js";
import { companyFixture, type CompanyFixture } from "./support/company-fixture.js";
import {
  FIXTURE_JOIN_POLICY,
  fixtureRoom,
  intentFor,
  operation,
  seedM4,
  type Device,
  type M4Fixture,
} from "./support/m4-fixture.js";

/**
 * CC-024 run isolation and abuse matrix (R02 R06 R09 R17), server half, over the REAL routes and a
 * disposable PostgreSQL database. Every hostile row has a positive control beside it: a legitimate
 * input of the same shape that is admitted, so a refusal proves the detection fired rather than the
 * route being broken. Rows that document a gap left open on purpose are named "KNOWN GAP" and
 * assert today's behaviour, so repairing the gap turns them red and forces an update.
 *
 * Covered elsewhere, not repeated: .git/.env/dependency path exclusion (collab-transport review 32,
 * transport-exclusion.test.ts; credential locations in PR #13, CC-004); runner materialization of
 * symlinks, gitlinks, case/normalization aliasing and size limits (apps/runner/src/materialize-*);
 * container network, mounts, credentials, memory and deadline kill (PR #12, CC-006); static-file
 * containment (PR #12); the trusted-harness tampering rows (apps/runner/src/abuse-checks.docker.mjs);
 * request deadlines against the built entry point (abuse-deadline.e2e.ts, about 75 s).
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";
const EPOCH = "epoch.cc024";
const BASE = "c".repeat(40);
/** A synthetic credential: the p2 device's bearer secret, sent on every p2 request. */
const CANARY = `cc024canary${randomBytes(16).toString("hex")}`;
/** A synthetic password, typed wrongly and rightly at sign-in. */
const CANARY_PASSWORD = `cc024pw${randomBytes(16).toString("hex")}`;

const sha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");

interface Raw {
  status: number;
  text: string;
  json: Record<string, any>;
}

describe.skipIf(DATABASE_URL === "")("CC-024 abuse matrix: companion transport", () => {
  let pool: Pool;
  let fx: M4Fixture;
  let app: FastifyInstance;
  let origin: string;
  let dataDir: string;
  let room: { id: string; ws: string };
  let bare: { id: string; ws: string };
  let p2: Device;
  const session: Record<string, string> = {};
  /** Every log line the server wrote and every response body it sent, for the canary sweep. */
  const logs: string[] = [];
  const responses: string[] = [];
  let sequence = 0;

  async function raw(
    method: string,
    path: string,
    opts: { who?: Device | null; body?: string | Buffer; type?: string; bearer?: string } = {},
  ): Promise<Raw> {
    // A browser mutation must name an allowed Origin; device requests ignore it.
    const headers: Record<string, string> = { origin: "http://127.0.0.1:1" };
    const bearer = opts.bearer ?? opts.who?.secret;
    if (bearer !== undefined) headers.authorization = `Bearer ${bearer}`;
    if (opts.body !== undefined) {
      headers["content-type"] =
        opts.type ?? (Buffer.isBuffer(opts.body) ? "application/octet-stream" : "application/json");
    }
    // A body over a route's limit goes through app.inject (the same Fastify pipeline, no socket):
    // over a socket the server answers 413 and closes while fetch is still writing, so the client
    // fails with EPIPE at random instead of reading the refusal.
    if (opts.body !== undefined && opts.body.length > OPERATIONS_BODY_LIMIT) {
      const res = await app.inject({
        method: method as "POST",
        url: `/pilot/v1${path}`,
        headers,
        payload: opts.body,
      });
      return parsed(res.statusCode, res.payload);
    }
    const res = await fetch(`${origin}/pilot/v1${path}`, {
      method,
      headers,
      ...(opts.body === undefined
        ? {}
        : { body: Buffer.isBuffer(opts.body) ? new Uint8Array(opts.body) : opts.body }),
    });
    return parsed(res.status, await res.text());
  }

  function parsed(status: number, text: string): Raw {
    responses.push(text);
    let json: Record<string, any> = {};
    try {
      json = JSON.parse(text) as Record<string, any>;
    } catch {
      // A non-JSON answer is asserted on by status.
    }
    return { status, text, json };
  }

  const put = (who: Device, bytes: Buffer, name = sha(bytes), ws = room.ws) =>
    raw("PUT", `/rooms/${ws}/blobs/${name}`, { who, body: bytes });
  const post = (who: Device, body: unknown, ws = room.ws) =>
    raw("POST", `/rooms/${ws}/snapshots`, {
      who,
      body: typeof body === "string" ? body : JSON.stringify(body),
    });

  /** A manifest signed with the shared hash but NOT canonicalized, so hostile paths survive. */
  function manifestOf(
    who: "p1" | "p2",
    files: { path: string; sha256?: string | null; size?: number; mode?: string; op?: string }[],
    sort = true,
  ): Record<string, unknown> {
    sequence += 1;
    const entries = files.map((f) => ({
      path: f.path,
      operation: f.op ?? "upsert",
      sha256: f.sha256 === undefined ? sha(LEGIT) : f.sha256,
      size: f.size ?? Buffer.byteLength(LEGIT),
      mode: f.mode ?? "100644",
    }));
    const m = {
      protocolVersion: "0.2.0",
      projectId: room.ws,
      sessionId: session[who],
      epochId: EPOCH,
      baseCommit: BASE,
      sequence,
      specRevision: 1,
      intentRevision: 1,
      files: sort ? entries.toSorted((a, b) => comparePaths(a.path, b.path)) : entries,
    };
    return { ...m, manifestHash: manifestHash(m as never) };
  }

  const LEGIT = "export const legit = 1;\n";
  const heartbeat = (projectId: string, sessionId: string | undefined) =>
    JSON.stringify({
      projectId,
      sessionId,
      epochId: EPOCH,
      specRevision: 1,
      intentRevision: 1,
      lastSnapshotSequence: 0,
    });
  const snapshotCount = async () =>
    Number(
      (await pool.query<{ n: string }>("SELECT count(*)::text AS n FROM session_snapshots")).rows[0]
        ?.n,
    );
  const storedPaths = async (hash: string) =>
    (
      await pool.query<{ manifest: { files: { path: string }[] } }>(
        "SELECT manifest FROM session_snapshots WHERE manifest_hash = $1",
        [hash],
      )
    ).rows[0]?.manifest.files.map((f) => f.path);

  beforeAll(async () => {
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    fx = await seedM4(pool);
    room = await fixtureRoom(pool, fx.project, {
      epochId: EPOCH,
      baseCommit: BASE,
      profileId: fx.profileId,
    });
    bare = await fixtureRoom(pool, fx.otherProject);
    // p2's companion credential is the canary: every p2 request below carries it.
    p2 = { id: randomUUID(), userId: fx.devices.p2.userId, secret: CANARY };
    await pool.query(
      `INSERT INTO pilot_devices (id, project_id, user_id, name, credential_sha256)
       VALUES ($1, $2, $3, 'p2-canary', $4)`,
      [p2.id, fx.project, p2.userId, credentialDigest(CANARY)],
    );

    // The pilot routes as registered in production, with request logging switched ON at the most
    // verbose level so the canary sweep sees everything Fastify would ever write.
    dataDir = realpathSync(mkdtempSync(join(tmpdir(), "cc024-data-")));
    app = Fastify({
      bodyLimit: 1_048_576,
      logger: { level: "trace", stream: { write: (line: string) => void logs.push(line) } },
    });
    registerPilot(app, {
      pool,
      config: {
        enabled: true,
        dataDir,
        webDir: null,
        secureCookies: false,
        allowedOrigins: ["http://127.0.0.1:1"],
        sessionTtlHours: 12,
      },
      collab: { joinPolicy: FIXTURE_JOIN_POLICY },
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    origin = `http://127.0.0.1:${String(address.port)}`;

    for (const [who, device, ws] of [
      ["p1", fx.devices.p1, room.ws],
      ["p2", p2, room.ws],
      ["outsider", fx.devices.outsider, bare.ws],
    ] as const) {
      const joined = await operation(origin, device, "project.join", { projectId: ws });
      expect(joined.status, JSON.stringify(joined.json)).toBe(200);
      session[who] = joined.json.data.binding.sessionId as string;
    }
    for (const [device, task, path] of [
      [fx.devices.p1, "task.api", "src/producer.ts"],
      [p2, "task.ui", "src/consumer.ts"],
    ] as const) {
      const defined = await operation(origin, device, "define", {
        intent: intentFor(task, [path]),
      });
      expect(defined.json.data.requestOutcome, JSON.stringify(defined.json)).toBe("admitted");
    }
    expect((await put(fx.devices.p1, Buffer.from(LEGIT))).status).toBe(200);
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
    if (dataDir !== undefined) rmSync(dataDir, { recursive: true, force: true });
  });

  test("traversal: parent, absolute, dot, NUL and Windows-separator paths are refused with nothing written; a legitimate path is admitted", async () => {
    const before = await snapshotCount();
    for (const path of [
      "../escape.ts",
      "src/../../escape.ts",
      "src/..",
      "./src/a.ts",
      "src/./a.ts",
      "/etc/passwd",
      "/",
      "a\\..\\..\\escape.ts",
      "..\\escape.ts",
      "C:\\Windows\\system32\\x",
      "src\\a.ts",
      "src/a\u0000.ts",
      "\u0000",
    ]) {
      const res = await post(fx.devices.p1, manifestOf("p1", [{ path }]));
      expect([path, res.status, res.json.error?.details?.[0]]).toEqual([
        path,
        400,
        "SNAPSHOT_NOT_CANONICAL",
      ]);
    }
    const empty = await post(fx.devices.p1, manifestOf("p1", [{ path: "" }]));
    expect([empty.status, empty.json.error?.details?.[0]]).toEqual([
      400,
      "SNAPSHOT_SCHEMA_INVALID",
    ]);
    expect(await snapshotCount()).toBe(before);

    // Positive control: the same manifest shape with an ordinary path is admitted.
    const good = manifestOf("p1", [{ path: "src/producer.ts" }]);
    const ok = await post(fx.devices.p1, good);
    expect(ok.status, ok.text).toBe(200);
    expect(await snapshotCount()).toBe(before + 1);
  });

  test("encoding and Unicode tricks are inert literals: stored byte-for-byte, never decoded or normalized into a traversal or control path", async () => {
    // Percent-encoding is not decoded, look-alike dots and slashes are not separators, and NFC/NFD
    // spellings stay two distinct names. On a file system that folds them (macOS) the runner's
    // final inventory check refuses the aliasing (apps/runner/src/materialize-boundaries).
    const literals = [
      "%2e%2e/escape.ts",
      "..%2fescape.ts",
      "src/%2e%2e%2f%2e%2e%2fescape.ts",
      "\uFF0E\uFF0E/escape.ts",
      "src\u2215..\u2215escape.ts",
      "src\u29F5..\u29F5escape.ts",
      ".g\u200Cit/config",
      "cafe\u0301.ts",
      "caf\u00E9.ts",
      "SRC/Producer.ts",
    ];
    const m = manifestOf(
      "p1",
      literals.map((path) => ({ path })),
    );
    const res = await post(fx.devices.p1, m);
    expect(res.status, res.text).toBe(200);
    expect(await storedPaths(m.manifestHash as string)).toEqual(literals.toSorted(comparePaths));
  });

  test("symlinks and other non-file modes in an overlay are refused by the schema; 100644 and 100755 are admitted", async () => {
    for (const mode of ["120000", "160000", "040000", "100664", "0100644"]) {
      const res = await post(fx.devices.p1, manifestOf("p1", [{ path: "src/link.ts", mode }]));
      expect([mode, res.status, res.json.error?.details?.[0]]).toEqual([
        mode,
        400,
        "SNAPSHOT_SCHEMA_INVALID",
      ]);
    }
    const ok = await post(
      fx.devices.p1,
      manifestOf("p1", [
        { path: "scripts/run.sh", mode: "100755" },
        { path: "src/producer.ts", mode: "100644" },
      ]),
    );
    expect(ok.status, ok.text).toBe(200);
  });

  test("sizes: a 1 MiB blob is stored and one byte more is refused; a 20 MiB overlay is admitted and one byte more is refused", async () => {
    const exact = randomBytes(MAX_BLOB_BYTES);
    const stored = await put(fx.devices.p1, exact);
    expect([stored.status, stored.json.data?.size]).toEqual([200, MAX_BLOB_BYTES]);
    const over = randomBytes(MAX_BLOB_BYTES + 1);
    const refused = await put(fx.devices.p1, over);
    expect([refused.status, refused.json.error?.code]).toEqual([413, "PAYLOAD_TOO_LARGE"]);
    const store = join(dataDir, "collab", room.ws, "blobs");
    expect(readdirSync(store)).not.toContain(sha(over));

    // A manifest cannot claim a larger file than the stored bytes.
    const lie = await post(
      fx.devices.p1,
      manifestOf("p1", [{ path: "src/big.ts", sha256: sha(exact), size: MAX_BLOB_BYTES + 1 }]),
    );
    expect([lie.status, lie.json.error?.details?.[0]]).toEqual([400, "BLOB_SIZE_MISMATCH"]);

    // Overlay cap: twenty 1 MiB upserts are exactly 20 MiB and admitted; the twenty-first is not.
    const files = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        path: `big/${String(i).padStart(2, "0")}.ts`,
        sha256: sha(exact),
        size: MAX_BLOB_BYTES,
      }));
    expect(20 * MAX_BLOB_BYTES).toBe(MAX_OVERLAY_BYTES);
    const atCap = await post(fx.devices.p1, manifestOf("p1", files(20)));
    expect(atCap.status, atCap.text).toBe(200);
    const overCap = await post(fx.devices.p1, manifestOf("p1", files(21)));
    expect([overCap.status, overCap.json.error?.details?.[0]]).toEqual([413, "OVERLAY_TOO_LARGE"]);

    // Request bodies: a manifest over 1 MiB and an operation over its 64 KiB limit are refused
    // before parsing; the same routes answer ordinary bodies above.
    const bigManifest = await post(fx.devices.p1, `{"pad":"${"x".repeat(1_048_577)}"}`);
    expect([bigManifest.status, bigManifest.json.error?.code]).toEqual([413, "PAYLOAD_TOO_LARGE"]);
    const bigOp = await raw("POST", "/operations/status", {
      who: fx.devices.p1,
      body: `{"pad":"${"x".repeat(OPERATIONS_BODY_LIMIT)}"}`,
    });
    expect(bigOp.status).toBe(413);
    // A blob must be raw bytes: the same upload as JSON is refused; as octet-stream it is stored.
    expect((await put(fx.devices.p1, Buffer.from(LEGIT))).status).toBe(200);
    const json = await raw("PUT", `/rooms/${room.ws}/blobs/${sha(LEGIT)}`, {
      who: fx.devices.p1,
      body: JSON.stringify({ bytes: LEGIT }),
    });
    expect(json.status).toBeGreaterThanOrEqual(400);
    expect(json.status).toBeLessThan(500);
  });

  test("parser abuse: deep, poisoned and malformed JSON is refused 4xx, never 500, and the server keeps serving", async () => {
    const deepArray = `${"[".repeat(100_000)}${"]".repeat(100_000)}`;
    const deepObject = `${'{"a":'.repeat(50_000)}1${"}".repeat(50_000)}`;
    const poisons = [
      '{"__proto__":{"polluted":true}}',
      '{"constructor":{"prototype":{"polluted":true}}}',
    ];
    const bodies = [deepArray, deepObject, ...poisons, '{"files":[', "\u0000", "1e999999"];
    const routes: [string, string][] = [
      ["POST", `/rooms/${room.ws}/snapshots`],
      ["POST", "/participants/heartbeat"],
      ["POST", `/rooms/${room.ws}/receipts`],
      ["POST", "/operations/define"],
      ["POST", "/auth/login"],
    ];
    for (const [method, path] of routes) {
      for (const body of bodies) {
        const res = await raw(method, path, { who: fx.devices.p1, body });
        expect([path, body.slice(0, 24), res.status >= 400 && res.status < 500]).toEqual([
          path,
          body.slice(0, 24),
          true,
        ]);
      }
    }
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    // Query-string numbers: negative, non-numeric, overflowing and fractional cursors are refused.
    for (const query of [
      "after=-1",
      "after=abc",
      "after=1e400",
      "after=9007199254740993",
      "limit=0",
      "limit=201",
      "limit=1.5",
      "limit=",
    ]) {
      const res = await raw("GET", `/rooms/${room.ws}/events?${query}`, { who: fx.devices.p1 });
      expect([query, res.status]).toEqual([query, 400]);
    }

    // Positive controls: the same routes still answer well-formed requests.
    const page = await raw("GET", `/rooms/${room.ws}/events?after=0&limit=1`, {
      who: fx.devices.p1,
    });
    expect(page.status, page.text).toBe(200);
    const beat = await raw("POST", "/participants/heartbeat", {
      who: fx.devices.p1,
      body: heartbeat(room.ws, session.p1),
    });
    expect(beat.status, beat.text).toBe(200);

    // A large but legitimate manifest (thousands of deletions, under the 1 MiB body cap) is
    // handled promptly rather than refused.
    const many = manifestOf(
      "p1",
      Array.from({ length: 6000 }, (_, i) => ({
        path: `gone/${String(i).padStart(5, "0")}.ts`,
        op: "delete",
        sha256: null,
        size: 0,
      })),
    );
    const started = Date.now();
    const accepted = await post(fx.devices.p1, many);
    expect(accepted.status, accepted.text.slice(0, 300)).toBe(200);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  test("cross-project selectors: another project's room id, spelling variants and envelope selectors answer NOT_FOUND; the caller's own room answers", async () => {
    const own = room.ws;
    const variants = [
      bare.ws,
      own.toUpperCase(),
      own.replace(/^ws\./, ""),
      `${own} `,
      `${own}%00`,
      `${own}%2F..%2F${bare.ws}`,
      `ws.${randomUUID()}`,
    ];
    const answers: [string, string, number][] = [];
    for (const ws of variants) {
      for (const [method, path, body] of [
        ["GET", `/rooms/${ws}/events`, undefined],
        ["GET", `/rooms/${ws}/snapshots/latest`, undefined],
        ["POST", `/rooms/${ws}/receipts`, JSON.stringify({ throughSeq: 0 })],
        ["PUT", `/rooms/${ws}/blobs/${sha(LEGIT)}`, Buffer.from(LEGIT)],
      ] as const) {
        const res = await raw(method, path, { who: fx.devices.p1, ...(body ? { body } : {}) });
        answers.push([ws, path.split("/")[3] ?? "", res.status]);
      }
    }
    expect(answers.filter(([, , status]) => status !== 404)).toEqual([]);
    // The other project's participant cannot read or write into this room either.
    for (const path of [`/rooms/${own}/events`, `/rooms/${own}/snapshots/latest`]) {
      expect((await raw("GET", path, { who: fx.devices.outsider })).status).toBe(404);
    }
    const foreignBeat = await raw("POST", "/participants/heartbeat", {
      who: fx.devices.p1,
      body: heartbeat(bare.ws, session.outsider),
    });
    expect(foreignBeat.status).toBe(404);
    const borrowedSession = await raw("POST", "/participants/heartbeat", {
      who: fx.devices.p1,
      body: heartbeat(own, session.p2),
    });
    expect(borrowedSession.status).toBe(404);
    // An operation envelope naming another project's room is not a way in.
    const status = await operation(origin, fx.devices.p1, "status", {}, { projectId: bare.ws });
    expect(status.json.ok, JSON.stringify(status.json)).toBe(false);
    expect(JSON.stringify(status.json)).not.toContain(session.outsider);

    // Positive controls.
    expect((await raw("GET", `/rooms/${own}/events`, { who: fx.devices.p1 })).status).toBe(200);
    expect(
      (await raw("GET", `/rooms/${bare.ws}/events`, { who: fx.devices.outsider })).status,
    ).toBe(200);
  });

  test("KNOWN GAP (CR-06, not repaired here): there is no aggregate blob budget; distinct uploads under the per-request cap are all stored, unreferenced", async () => {
    // Bounded on purpose: enough to show that nothing between the per-request cap and the disk
    // limits a participant. Repairing CR-06 (quota, reservation, orphan expiry) makes this fail.
    const store = join(dataDir, "collab", room.ws, "blobs");
    const before = readdirSync(store).filter((n) => !n.startsWith(".")).length;
    const uploads = 8;
    for (let i = 0; i < uploads; i += 1) {
      const res = await put(p2, randomBytes(MAX_BLOB_BYTES));
      expect([i, res.status, res.json.data?.stored]).toEqual([i, 200, "written"]);
    }
    const after = readdirSync(store).filter((n) => !n.startsWith("."));
    expect(after.length).toBe(before + uploads);
    const referenced = await pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM session_snapshots s, jsonb_array_elements(s.manifest->'files') f
        WHERE s.project_id = $1 AND f->>'sha256' = ANY($2::text[])`,
      [room.ws, after],
    );
    expect(Number(referenced.rows[0]?.n)).toBeGreaterThan(0); // the earlier admitted blobs
    const p2Rows = await pool.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM session_snapshots WHERE project_id = $1 AND session_id = $2",
      [room.ws, session.p2],
    );
    expect(p2Rows.rows[0]?.n).toBe("0"); // none of p2's eight MiB is referenced by anything
  });

  test("credential canaries: the bearer secret and passwords never reach a log line, a response body, a database row or the blob store", async () => {
    // Requests that carry the canaries: every p2 request in this file (its bearer), near-miss
    // bearers, a wrong password and a right one. Logging is on at trace level throughout.
    const username = (
      await pool.query<{ username: string }>("SELECT username FROM pilot_users WHERE id = $1", [
        p2.userId,
      ])
    ).rows[0]?.username as string;
    await pool.query("UPDATE pilot_users SET password_hash = $2 WHERE id = $1", [
      p2.userId,
      await hashPassword(CANARY_PASSWORD),
    ]);
    const wrong = await raw("POST", "/auth/login", {
      body: JSON.stringify({ username, password: `${CANARY_PASSWORD}x` }),
    });
    expect(wrong.status, wrong.text).toBe(401);
    const right = await raw("POST", "/auth/login", {
      body: JSON.stringify({ username, password: CANARY_PASSWORD }),
    });
    expect(right.status, right.text).toBe(200);
    for (const bearer of [`${CANARY}0`, CANARY.toUpperCase(), `${CANARY} ${CANARY}`]) {
      const res = await raw("GET", `/rooms/${room.ws}/events`, { bearer });
      expect(res.status).toBe(401);
    }
    const marker = `cc024plantedmarker${randomBytes(8).toString("hex")}`;
    expect((await put(p2, Buffer.from(marker))).status).toBe(200);
    expect((await raw("GET", `/rooms/${room.ws}/events`, { who: p2 })).status).toBe(200);
    expect((await operation(origin, p2, "status", {}, { projectId: room.ws })).status).toBeLessThan(
      500,
    );

    const secrets = [CANARY, CANARY_PASSWORD];
    const leaks = (text: string) => secrets.filter((s) => text.includes(s));

    // Logs and responses.
    expect(logs.length).toBeGreaterThan(20);
    expect(logs.some((l) => l.includes(`/rooms/${room.ws}/events`))).toBe(true); // capture works
    expect(leaks(logs.join("\n"))).toEqual([]);
    expect(leaks(responses.join("\n"))).toEqual([]);

    // Every row of every table, as text. The scan is proven by finding the stored digest.
    const tables = await pool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`,
    );
    const rowsContaining = async (needle: string) => {
      let hits = 0;
      for (const { table_name } of tables.rows) {
        const res = await pool.query<{ n: string }>(
          `SELECT count(*)::text AS n FROM "${table_name}" t WHERE strpos(t::text, $1) > 0`,
          [needle],
        );
        hits += Number(res.rows[0]?.n);
      }
      return hits;
    };
    expect(await rowsContaining(credentialDigest(CANARY))).toBe(1);
    for (const secret of secrets) expect(await rowsContaining(secret)).toBe(0);

    // The blob store holds uploaded source, never credentials. Proven by finding the marker.
    const store = join(dataDir, "collab", room.ws, "blobs");
    const blobs = readdirSync(store).map((n) => readFileSync(join(store, n)).toString("latin1"));
    expect(blobs.some((b) => b.includes(marker))).toBe(true);
    expect(blobs.filter((b) => leaks(b).length > 0)).toEqual([]);
  });
});

describe.skipIf(DATABASE_URL === "")("CC-024 abuse matrix: company and project selectors", () => {
  let pool: Pool;
  let fx: CompanyFixture;

  beforeAll(async () => {
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    fx = await companyFixture(pool);
  });

  afterAll(async () => {
    await fx?.close();
    await pool?.end();
  });

  const memberOf = async (project: string, user: string) =>
    (
      await pool.query<{ id: string }>(
        "SELECT id FROM pilot_memberships WHERE project_id = $1 AND user_id = $2",
        [project, user],
      )
    ).rows[0]?.id as string;

  test("a member id from another company in a query parameter is NOT_FOUND; the project's own member is answered", async () => {
    const foreign = await memberOf(fx.payroll, fx.ids.outsider);
    const own = await memberOf(fx.billing, fx.ids.engineer);
    const refused = await fx.get(
      "pm",
      `/projects/${fx.billing}/context-preview?memberId=${foreign}`,
    );
    expect(refused.status).toBe(404);
    expect(JSON.stringify(refused.json)).not.toContain(fx.ids.outsider);
    // The same id under its own project, asked by someone outside it, is NOT_FOUND too.
    const outside = await fx.get(
      "pm",
      `/projects/${fx.payroll}/context-preview?memberId=${foreign}`,
    );
    expect(outside.status).toBe(404);
    for (const bad of [
      "",
      "not-a-uuid",
      `${own}' OR '1'='1`,
      own.toUpperCase().replace(/-/g, ""),
    ]) {
      const res = await fx.get(
        "pm",
        `/projects/${fx.billing}/context-preview?memberId=${encodeURIComponent(bad)}`,
      );
      expect([bad, res.status]).toEqual([bad, 400]);
    }
    const ok = await fx.get("pm", `/projects/${fx.billing}/context-preview?memberId=${own}`);
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
  });

  test("project selectors in the path: another company's project, case and encoding variants are NOT_FOUND or INVALID_INPUT, never content", async () => {
    for (const project of [
      fx.payroll,
      fx.payroll.toUpperCase(),
      `${fx.billing}%2F..%2F${fx.payroll}`,
      `${fx.billing}%00`,
      `../projects/${fx.payroll}`,
    ]) {
      const res = await fx.get("pm", `/projects/${project}/overview`);
      expect([project, [400, 404].includes(res.status)]).toEqual([project, true]);
      expect(JSON.stringify(res.json)).not.toContain("Payroll");
    }
    // A device paired to Payroll names Billing in the path: NOT_FOUND, not Billing's content.
    const device = await fx.device("twoCo", fx.payroll);
    const crossed = await fx.getAsDevice(device, `/projects/${fx.billing}/overview`);
    expect([400, 401, 403, 404]).toContain(crossed.status);
    expect(JSON.stringify(crossed.json)).not.toContain("Billing");
    // Positive controls: the PM's own project, and an uppercase spelling of it.
    expect((await fx.get("pm", `/projects/${fx.billing}/overview`)).status).toBe(200);
  });

  test("every parameterized pilot route refuses a NUL or traversal selector without a server error, for a browser session and a device", async () => {
    // The route table comes from the real registration, so a new route is swept automatically.
    const routes: { method: string; url: string }[] = [];
    const probe = Fastify({ logger: false });
    probe.addHook("onRoute", (r) => {
      for (const method of [r.method].flat()) {
        if (r.url.includes(":") && method !== "HEAD") routes.push({ method, url: r.url });
      }
    });
    registerPilot(probe, {
      pool,
      config: {
        enabled: true,
        dataDir: tmpdir(),
        webDir: null,
        secureCookies: false,
        allowedOrigins: [],
        sessionTtlHours: 12,
      },
    });
    await probe.ready();
    await probe.close();
    expect(routes.length).toBeGreaterThan(40);

    const device = await fx.device("pm", fx.billing);
    const failures: string[] = [];
    for (const selector of ["x%00y", `${fx.billing}%00`, "..%2F..%2Fetc%2Fpasswd"]) {
      for (const { method, url } of routes) {
        // Keep the project the PM's own where the route has one, so each param is reached.
        const path = url
          .replace(/^\/pilot\/v1/, "")
          .replace(":projectId", selector === "x%00y" ? fx.billing : selector)
          .replace(/:[a-zA-Z]+/g, selector);
        for (const [who, res] of [
          [
            "browser",
            method === "GET"
              ? await fx.get("pm", path)
              : await fx.send("pm", method as "POST", path, {}),
          ],
          [
            "device",
            method === "GET"
              ? await fx.getAsDevice(device, path)
              : await fx.sendAsDevice(device, method as "POST", path, {}),
          ],
        ] as const) {
          if (res.status >= 500) failures.push(`${who} ${method} ${path} -> ${String(res.status)}`);
        }
      }
    }
    expect(failures).toEqual([]);
    // Positive control: the same sweep reaches real handlers (the PM's own overview answers).
    expect((await fx.get("pm", `/projects/${fx.billing}/overview`)).status).toBe(200);
  });

  test("activity paging parameters: malformed values are refused, never a server error; well-formed ones page", async () => {
    for (const query of ["before=not-a-date", "limit=abc", "before=2026-13-45T99:99:99Z"]) {
      const res = await fx.get("pm", `/projects/${fx.billing}/activity?${query}`);
      expect([query, res.status]).toEqual([query, 400]);
    }
    const ok = await fx.get(
      "pm",
      `/projects/${fx.billing}/activity?limit=5&before=${encodeURIComponent(new Date().toISOString())}`,
    );
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
  });
});
