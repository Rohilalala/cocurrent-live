import { existsSync, mkdirSync, mkdtempSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createPool } from "../src/pool.js";
import { sessionKeyFor } from "../../../packages/adapters/dist/pilot-client.js";
import { sessionStateDir } from "../../../packages/adapters/dist/session-store.js";
import {
  startGatedChild,
  type GatedChild,
} from "../../../packages/adapters/test/support/process-gates.js";
import {
  holdLease,
  isProvenContention,
  leaseHeld,
  leaseObservationOf,
} from "./support/hook-output.js";
import { member, seedM4, startServer, type Device, type M4Fixture } from "./support/m4-fixture.js";

/**
 * A46 (reviews 23-25): what may be counted as a CONTENDED output lease.
 *
 * Every earlier predicate borrowed or inferred its evidence: elapsed time with no attempt (23), a
 * separate child's `busy` (24), and the measured child's own acquisition-call time, which also spans
 * setup (25). A child paused before its lock attempt, or delayed inside setup, and resumed after the
 * release met a FREE lock each time, and each time it was counted.
 *
 * The measured child now reports what its own first `BEGIN IMMEDIATE` found (`observeLease`), and
 * only that decides. These controls drive the REAL delivery child through the same predicate the
 * capacity run uses. They own their room, in their own file, apart from the shared-state suites.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";
const CHILD = new URL(
  "../../../packages/adapters/test/support/delivery-child.mjs",
  import.meta.url,
);

/** When a gate marker was written, as the child itself recorded it. */
const markerAt = (dir: string, file: string) => {
  try {
    return statSync(join(dir, file)).mtimeMs;
  } catch {
    return 0;
  }
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(DATABASE_URL === "")(
  "A46: contention proven by the measured actor's own lock",
  () => {
    let pool: Pool;
    let fx: M4Fixture;
    let server: Awaited<ReturnType<typeof startServer>>;
    let device: Device;
    let home = "";
    let binding: Record<string, unknown> = {};

    beforeAll(async () => {
      const created = createPool(DATABASE_URL);
      if (created === null) throw new Error("no database");
      pool = created;
      fx = await seedM4(pool);
      server = await startServer(pool);
      home = realpathSync(mkdtempSync(join(tmpdir(), "cc-lease-home-")));
      mkdirSync(join(home, "credentials"), { recursive: true, mode: 0o700 });
      device = await member(pool, fx.project, "backend", "lease-device");
      const credentialFile = join(home, "credentials", `${device.id}.credential`);
      writeFileSync(credentialFile, device.secret, { mode: 0o600 });
      binding = {
        workspaceRoot: realpathSync(mkdtempSync(join(tmpdir(), "cc-lease-ws-"))),
        origin: server.origin,
        projectId: fx.project,
        deviceId: device.id,
        deviceName: "lease-device",
        credentialFile,
        pairedAt: new Date().toISOString(),
      };
      writeFileSync(join(home, "bindings.json"), JSON.stringify([binding], null, 2), {
        mode: 0o600,
      });
    }, 120_000);

    afterAll(async () => {
      await server?.app.close();
      await pool?.end();
    });

    /** One REAL delivery child for `session`, observing its own lease acquisition. */
    const child = (
      session: string,
      event: string,
      extra: { pause?: string[]; pauseSetup?: boolean } = {},
    ): GatedChild =>
      startGatedChild(CHILD, [], {
        gateTimeoutMs: 60_000,
        env: {
          COCURRENT_DELIVERY_CHILD: JSON.stringify({
            home,
            binding,
            credential: device.secret,
            sessionId: session,
            event,
            pause: extra.pause ?? [],
            pauseSetup: extra.pauseSetup === true,
            observeLease: true,
          }),
        },
      });

    /** This session's own state directory, created the way `acquireLease` itself creates it. */
    const dirOf = (session: string) => {
      const dir = sessionStateDir(home, binding as never, sessionKeyFor(session)) as string;
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      return dir;
    };

    /** The facts one measurement window observed, from the measured child's own outcome. */
    const factsOf = (waiter: GatedChild, releasedAt: number, busyOutcome: string) => {
      const seen = leaseObservationOf(waiter.stderr());
      return {
        firstAttemptBusy: seen.firstAttemptBusy === true,
        lockWaitMs: seen.lockWaitMs,
        acquireElapsedMs: seen.acquireElapsedMs,
        releasedAt,
        acquiredAt: markerAt(waiter.dir, "lease-acquired.reached"),
        busyOutcome,
        status: seen.status,
      };
    };

    test("genuine contention: the measured child's own first attempt is refused, then it waits", async () => {
      const session = `lease-pos-${String(Date.now())}`;
      const dir = dirOf(session);
      const release = holdLease(dir);
      const waiter = child(session, "UserPromptSubmit");
      await waiter.reached("prefetched", 30_000);
      await sleep(250);
      const releasedAt = Date.now();
      release();
      await waiter.reached("lease-acquired", 30_000);
      const exit = await waiter.exit();
      const facts = factsOf(waiter, releasedAt, "not asked");

      expect(exit.code).toBe(0);
      expect(facts.status).toBe("written");
      expect(facts.firstAttemptBusy, waiter.stderr().slice(-300)).toBe(true);
      expect(facts.lockWaitMs, "it then served a real wait for the same lock").toBeGreaterThan(100);
      expect(isProvenContention(facts), JSON.stringify(facts)).toBe(true);
    }, 90_000);

    test("the documented busy fallback: a short-bound actor is refused and says so itself", async () => {
      const session = `lease-busy-${String(Date.now())}`;
      const dir = dirOf(session);
      const release = holdLease(dir);
      const probe = child(session, "PreToolUse");
      const exit = await probe.exit();
      release();
      const seen = leaseObservationOf(probe.stderr());

      expect(exit.code).toBe(0);
      expect(seen.status).toBe("busy");
      expect(seen.firstAttemptBusy).toBe(true);
      // The bound is kept: PreToolUse waits about two seconds in total, first attempt included.
      expect(seen.lockWaitMs).toBeGreaterThanOrEqual(1_500);
      expect(seen.lockWaitMs).toBeLessThan(4_000);
    }, 90_000);

    test("paused at prefetch, before its attempt, and resumed after the release: not contention", async () => {
      const session = `lease-prefetch-${String(Date.now())}`;
      const dir = dirOf(session);
      const release = holdLease(dir);
      const waiter = child(session, "UserPromptSubmit", { pause: ["prefetched"] });
      await waiter.reached("prefetched", 30_000);
      await waiter.settle(400);
      expect(leaseHeld(dir)).toBe(true);
      const releasedAt = Date.now();
      release();
      waiter.release("prefetched");
      await waiter.reached("lease-acquired", 30_000);
      const exit = await waiter.exit();
      const facts = factsOf(waiter, releasedAt, "busy");

      expect(exit.code).toBe(0);
      expect(facts.firstAttemptBusy, "its first attempt met a free lock").toBe(false);
      expect(isProvenContention(facts), JSON.stringify(facts)).toBe(false);
    }, 90_000);

    test("a separate child meets the held lease, the measured one starts after: not contention", async () => {
      const session = `lease-late-${String(Date.now())}`;
      const dir = dirOf(session);
      const release = holdLease(dir);
      const probe = child(session, "PreToolUse");
      await probe.exit();
      const busyOutcome = leaseObservationOf(probe.stderr()).status;
      const releasedAt = Date.now();
      release();
      const waiter = child(session, "UserPromptSubmit");
      await waiter.reached("lease-acquired", 30_000);
      const exit = await waiter.exit();
      const facts = factsOf(waiter, releasedAt, busyOutcome);

      expect(busyOutcome, "the OTHER child really met a held lease").toBe("busy");
      expect(exit.code).toBe(0);
      expect(facts.firstAttemptBusy, "the measured child did not").toBe(false);
      expect(isProvenContention(facts), JSON.stringify(facts)).toBe(false);
    }, 90_000);

    test("delayed inside setup, before its first lock attempt, resumed after the release: not contention", async () => {
      // Review 25's schedule: the measured child stops inside acquireLease, at its chmod of
      // lease.sqlite — after the acquisition timer starts and before any BEGIN IMMEDIATE — while the
      // lease is held; the parent waits 250 ms, releases the lease, then resumes it.
      const session = `lease-setup-${String(Date.now())}`;
      const dir = dirOf(session);
      const release = holdLease(dir);
      const waiter = child(session, "UserPromptSubmit", { pauseSetup: true });
      await waiter.reached("lease-setup", 30_000);
      await sleep(250);
      const releasedAt = Date.now();
      release();
      waiter.release("lease-setup");
      await waiter.reached("lease-acquired", 30_000);
      const exit = await waiter.exit();
      const facts = factsOf(waiter, releasedAt, "busy");

      expect(exit.code).toBe(0);
      expect(facts.status).toBe("written");
      // The acquisition CALL took as long as the imposed delay — the number review 25 was fooled by…
      expect(
        facts.acquireElapsedMs,
        "the call's elapsed time includes the delayed setup",
      ).toBeGreaterThan(200);
      // …but the lock itself was free when this actor first asked for it.
      expect(facts.firstAttemptBusy, "its first real attempt met a free lock").toBe(false);
      expect(isProvenContention(facts), JSON.stringify(facts)).toBe(false);
      expect(existsSync(join(waiter.dir, "lease-setup.release"))).toBe(true);
    }, 90_000);
  },
);
