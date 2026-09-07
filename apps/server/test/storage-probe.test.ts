import { describe, expect, it } from "vitest";
import { mkdtemp, mkdir, writeFile, readFile, readdir, chmod, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serviceReadiness, storageProbe, ServiceScheduler } from "../src/service.js";
import { EventEmitter } from "node:events";
import type { Pool } from "pg";
import type { ProjectOwnership } from "../src/ownership.js";

/**
 * REAL filesystem regressions for the storage probe.
 *
 * The probe previously named its file from `process.pid` alone. Two consequences,
 * both reproduced by the coordinator against a healthy directory:
 *
 *  - concurrent probes collided: 1 passed and 19 reported `not writable: EEXIST`
 *    about a directory that was perfectly writable;
 *  - `finally` unlinked that path even when `open(wx)` had FAILED, so a probe
 *    deleted a pre-existing file it had never created.
 *
 * These use a real temporary directory. No mocking: the defect was in what the
 * filesystem actually did.
 */

const scratch = async (): Promise<string> => await mkdtemp(join(tmpdir(), "cc-storage-probe-"));

const probeFiles = async (dir: string): Promise<string[]> =>
  (await readdir(dir)).filter((n) => n.startsWith(".cocurrent-write-probe-"));

const fakeOwnership = (): ProjectOwnership => ({
  projectId: "proj.x",
  events: new EventEmitter(),
  held: () => true,
  verify: async () => true,
  release: async () => undefined,
});

const okPool = {
  query: async () => ({ rows: [{ one: 1 }] }),
  connect: async () => ({
    query: async () => ({ rows: [] }),
    release: () => undefined,
  }),
} as unknown as Pool;

describe("storageProbe is safe under concurrency and owns only what it created", () => {
  it("lets twenty concurrent probes all succeed on one writable directory", async () => {
    const dir = await scratch();
    try {
      const results = await Promise.all(Array.from({ length: 20 }, () => storageProbe(dir)));
      expect(results.filter((r) => r.ok)).toHaveLength(20);
      expect([...new Set(results.map((r) => r.detail))]).toEqual([
        "present and writable (verified by write)",
      ]);
      // Every probe removed its own artifact.
      expect(await probeFiles(dir)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("never deletes a pre-existing file it did not create", async () => {
    const dir = await scratch();
    try {
      // Exactly the path the old implementation would have chosen.
      const collision = join(dir, `.cocurrent-write-probe-${String(process.pid)}`);
      await writeFile(collision, "PRE-EXISTING", { flag: "wx" });

      const result = await storageProbe(dir);

      expect(result.ok).toBe(true);
      // The file is untouched: same bytes, still there.
      expect(await readFile(collision, "utf8")).toBe("PRE-EXISTING");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reports a write failure honestly and leaves no artifact behind", async () => {
    const dir = await scratch();
    const readOnly = join(dir, "ro");
    await mkdir(readOnly);
    await chmod(readOnly, 0o500);
    try {
      const result = await storageProbe(readOnly);
      expect(result.ok).toBe(false);
      expect(result.detail).toContain("not writable");
      // A failed probe created nothing, so it removed nothing.
      await chmod(readOnly, 0o700);
      expect(await probeFiles(readOnly)).toEqual([]);
    } finally {
      await chmod(readOnly, 0o700).catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("distinguishes an absent directory from an unwritable one", async () => {
    const dir = await scratch();
    try {
      const result = await storageProbe(join(dir, "does-not-exist"));
      expect(result).toEqual({ ok: false, detail: "directory is absent" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("serves concurrent readiness requests without probes fighting each other", async () => {
    const dir = await scratch();
    const scheduler = new ServiceScheduler({
      runtime: {} as never,
      pool: okPool,
      projectId: "proj.x",
      ownership: fakeOwnership(),
    });
    try {
      const inputs = {
        pool: okPool,
        projectId: "proj.x",
        ownership: fakeOwnership(),
        scheduler,
        bindings: [{ sessionId: "s.a", taskId: "t.a" }],
        capabilities: { runDemoCandidate: true, startDemoCapture: true },
        requiredCapabilities: ["runDemoCandidate", "startDemoCapture"] as const,
        storageOk: () => storageProbe(dir),
        migrationsOk: async () => ({ ok: true, detail: "applied" }),
        bootstrapOk: { ok: true, detail: "approved" },
      };
      const readings = await Promise.all(
        Array.from({ length: 12 }, () => serviceReadiness({ ...inputs })),
      );
      expect(readings.every((r) => r.ready)).toBe(true);
      const storage = readings.map(
        (r) => r.checks.find((c) => c.name === "source_blob_storage")?.ok,
      );
      expect(storage.every((ok) => ok === true)).toBe(true);
      expect(await probeFiles(dir)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
