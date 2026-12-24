import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Pool } from "pg";
import { describe, expect, it } from "vitest";
import { withRoomLock } from "../src/collab/rooms.js";

/**
 * CC-016: a pool session whose transaction did not end cleanly must never reach the next
 * borrower. Every transaction helper passes its ROLLBACK's failure to `release()`, which makes
 * pg-pool discard the session. Offline: a stand-in client.
 */

const SRC = join(import.meta.dirname, "../src");

describe("a transaction whose ROLLBACK failed", () => {
  it("releases its session with that error, so the pool discards it", async () => {
    const failed = new Error("ROLLBACK failed");
    const released: unknown[] = [];
    const client = {
      query: async (text: string) => {
        if (text === "ROLLBACK") throw failed;
        return { rowCount: 1, rows: [] };
      },
      release: (err?: unknown) => void released.push(err),
    };
    const pool = { connect: async () => client } as unknown as Pool;
    await expect(
      withRoomLock(pool, "room", null, async () => {
        throw new Error("the work failed");
      }),
    ).rejects.toThrow("the work failed");
    expect(released).toEqual([failed]);
  });

  it("is handled the same way by every helper that rolls back", () => {
    const files = readdirSync(SRC, { recursive: true, encoding: "utf8" }).filter((f) =>
      f.endsWith(".ts"),
    );
    let helpers = 0;
    for (const file of files) {
      const text = readFileSync(join(SRC, file), "utf8");
      if (!/rollback\(client\)|"ROLLBACK"/.test(text) || file === "pool.ts") continue;
      const count = (needle: string) => text.split(needle).length - 1;
      const rolled = count("broken = await rollback(client);");
      helpers += rolled;
      expect(
        [count("let broken: Error | undefined;"), count("client.release(broken);")],
        file,
      ).toEqual([rolled, rolled]);
      expect(text, file).not.toMatch(/client\.release\(\);/);
      expect(text, file).not.toMatch(/query\("ROLLBACK"\)\.catch/);
    }
    expect(helpers).toBeGreaterThanOrEqual(20);
  });
});
