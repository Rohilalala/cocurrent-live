import type { FastifyRequest } from "fastify";
import type { Pool, QueryResult } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { requireDevice, type Db } from "../src/pilot/auth.js";
import { credentialDigest } from "../src/pilot/crypto.js";
import { createPool } from "../src/pool.js";
import { companyFixture, type CompanyFixture } from "./support/company-fixture.js";

/**
 * CC-035: authenticating a device writes its `last_seen_at` at most once a minute, so a read
 * commits nothing (docs/CAPACITY.md: the per-request write forced a WAL flush on every read).
 * The authenticating read says whether the value is stale; the UPDATE repeats that condition, so
 * concurrent requests that all read a stale value still write once.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(DATABASE_URL === "")(
  "a device's last_seen_at is written at most once a minute",
  () => {
    let pool: Pool;
    let fx: CompanyFixture;
    let req: FastifyRequest;
    let deviceId = "";

    const seenAt = async () =>
      (
        await pool.query<{ at: Date | null }>(
          "SELECT last_seen_at AS at FROM pilot_devices WHERE id = $1",
          [deviceId],
        )
      ).rows[0]?.at ?? null;
    /** LABELLED: the stored value, `seconds` ago (null: never used). */
    const seenAgo = (seconds: number | null) =>
      pool.query(
        `UPDATE pilot_devices SET last_seen_at = CASE WHEN $2::int IS NULL THEN NULL
                                ELSE now() - make_interval(secs => $2::int) END
        WHERE id = $1`,
        [deviceId, seconds],
      );
    /**
     * A Db over the pool that records each last_seen_at UPDATE's row count and holds every UPDATE
     * until `gate` settles, counting the authenticating reads that have answered.
     */
    const recording = (gate: Promise<void> = Promise.resolve()) => {
      const writes: number[] = [];
      const reads = { answered: 0 };
      const db = {
        query: async (text: string, values: unknown[]): Promise<QueryResult> => {
          if (text.trimStart().startsWith("UPDATE pilot_devices")) {
            await gate;
            const res = await pool.query(text, values);
            writes.push(res.rowCount ?? 0);
            return res;
          }
          const res = await pool.query(text, values);
          reads.answered += 1;
          return res;
        },
      } as unknown as Db;
      return { db, writes, reads };
    };

    beforeAll(async () => {
      const created = createPool(DATABASE_URL);
      if (created === null) throw new Error("no database");
      pool = created;
      fx = await companyFixture(pool);
      const secret = await fx.device("engineer", fx.billing);
      req = { headers: { authorization: `Bearer ${secret}` } } as FastifyRequest;
      deviceId =
        (
          await pool.query<{ id: string }>(
            "SELECT id FROM pilot_devices WHERE credential_sha256 = $1",
            [credentialDigest(secret)],
          )
        ).rows[0]?.id ?? "";
      expect(deviceId).not.toBe("");
    }, 60_000);

    afterAll(async () => {
      await fx?.close();
      await pool?.end();
    });

    test("a never-used device's first request writes it at once", async () => {
      await seenAgo(null);
      const r = recording();
      await requireDevice(r.db, req);
      expect(r.writes).toEqual([1]);
      const now = (await pool.query<{ now: Date }>("SELECT now() AS now")).rows[0]?.now as Date;
      expect(now.getTime() - ((await seenAt())?.getTime() ?? 0)).toBeLessThan(5_000);
    });

    test("a burst writes once, even when every request read the stale value", async () => {
      await seenAgo(3_600);
      const { promise: gate, resolve: open } = Promise.withResolvers<void>();
      const r = recording(gate);
      const burst = Promise.all(Array.from({ length: 12 }, () => requireDevice(r.db, req)));
      // Every authenticating read answers (all saw a stale value) before any UPDATE runs.
      while (r.reads.answered < 12) await sleep(5);
      open();
      await burst;
      expect(r.writes).toHaveLength(12);
      expect(r.writes.reduce((a, b) => a + b, 0)).toBe(1);
      const written = await seenAt();

      // Fresh now: further requests send no UPDATE at all and change nothing.
      const later = recording();
      for (let i = 0; i < 10; i += 1) await requireDevice(later.db, req);
      expect(later.writes).toEqual([]);
      expect(later.reads.answered).toBe(10);
      expect(await seenAt()).toEqual(written);
    });

    test("it is written again once the stored value is older than 60 s, and not before", async () => {
      await seenAgo(59);
      const before = await seenAt();
      const young = recording();
      await requireDevice(young.db, req);
      expect(young.writes).toEqual([]);
      expect(await seenAt()).toEqual(before);

      await seenAgo(61);
      const old = (await seenAt())?.getTime() ?? 0;
      const stale = recording();
      await requireDevice(stale.db, req);
      expect(stale.writes).toEqual([1]);
      expect(((await seenAt())?.getTime() ?? 0) - old).toBeGreaterThan(60_000);
    });

    test("a device revoked while its request is in flight is not stamped after the revocation", async () => {
      await seenAgo(3_600);
      const before = await seenAt();
      const { promise: gate, resolve: open } = Promise.withResolvers<void>();
      const r = recording(gate);
      const pending = requireDevice(r.db, req);
      while (r.reads.answered < 1) await sleep(5);
      await pool.query("UPDATE pilot_devices SET revoked_at = now() WHERE id = $1", [deviceId]);
      try {
        open();
        await pending;
        expect(r.writes).toEqual([0]);
        expect(await seenAt()).toEqual(before);
      } finally {
        await pool.query("UPDATE pilot_devices SET revoked_at = NULL WHERE id = $1", [deviceId]);
      }
    });
  },
);
