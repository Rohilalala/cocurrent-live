import { mkdirSync, mkdtempSync, realpathSync, statSync, writeFileSync } from "node:fs";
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
  CONTENTION_FLOOR_MS,
  holdLease,
  isProvenContention,
  leaseHeld,
} from "./support/hook-output.js";
import { member, seedM4, startServer, type Device, type M4Fixture } from "./support/m4-fixture.js";

/**
 * A46 (review 23): what may be counted as a CONTENDED output lease.
 *
 * The capacity harness used to count a sample when 400 ms had passed and the delivery child had not
 * reached `lease-acquired`. That is equally true of a child which never attempted the lock: the
 * reviewer paused a real delivery child at `prefetched` — the checkpoint immediately before
 * `acquireLease` — released that gate only after the holder let go, and still collected two
 * "contended" samples of 5 ms and 11 ms.
 *
 * These two controls drive the REAL delivery child through the same predicate the capacity run
 * uses (`isProvenContention`): one genuine contention, and the reviewer's own schedule, which must
 * never count. They live in their own file with their own fixture so that neither they nor the
 * accepted M5-M7 delivery regressions can disturb each other's room.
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

/** The status a delivery child reported for itself, from its own last stderr line. */
const outcomeOf = (stderr: string) => /"status":\s*"([a-z-]+)"/.exec(stderr)?.[1] ?? "none";

/** How long that child's OWN `acquireLease` call blocked, as it reported it. */
const waitedOf = (stderr: string) => Number(/"leaseWaitMs":\s*(\d+)/.exec(stderr)?.[1] ?? "-1");

describe.skipIf(DATABASE_URL === "")("A46 review 23: proven lease contention", () => {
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
    writeFileSync(join(home, "bindings.json"), JSON.stringify([binding], null, 2), { mode: 0o600 });
  }, 120_000);

  afterAll(async () => {
    await server?.app.close();
    await pool?.end();
  });

  /** One REAL delivery child for `session`, optionally paused at the named checkpoints. */
  const child = (session: string, event: string, pause: string[] = []): GatedChild =>
    startGatedChild(CHILD, [], {
      gateTimeoutMs: 60_000,
      env: {
        COCURRENT_DELIVERY_CHILD: JSON.stringify({
          home,
          binding,
          credential: device.secret,
          sessionId: session,
          event,
          pause,
        }),
      },
    });

  /** This session's own state directory, created the way `acquireLease` itself creates it. */
  const dirOf = (session: string) => {
    const dir = sessionStateDir(home, binding as never, sessionKeyFor(session)) as string;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  };

  test("contention is proven by the measuring child's own wait", async () => {
    const session = `lease-pos-${String(Date.now())}`;
    const dir = dirOf(session);
    const release = holdLease(dir);

    // Recorded context, not the proof: a short-bound delivery reports `busy` against this lease.
    const probe = child(session, "PreToolUse");
    const probeExit = await probe.exit();
    const busyOutcome = outcomeOf(probe.stderr());

    // The measurement child. What counts is ITS OWN time inside acquireLease.
    const waiter = child(session, "UserPromptSubmit");
    await waiter.reached("prefetched", 30_000);
    const attemptAt = markerAt(waiter.dir, "prefetched.reached");
    await new Promise((resolve) => setTimeout(resolve, 250));
    const releasedAt = Date.now();
    release();
    await waiter.reached("lease-acquired", 30_000);
    const acquiredAt = markerAt(waiter.dir, "lease-acquired.reached");
    const exit = await waiter.exit();
    const facts = {
      childWaitedMs: waitedOf(waiter.stderr()),
      holdMs: releasedAt - attemptAt,
      releasedAt,
      acquiredAt,
      busyOutcome,
    };

    expect(busyOutcome, probe.stderr().slice(-200)).toBe("busy");
    expect(probeExit.code).toBe(0);
    expect(exit.code).toBe(0);
    expect(["written", "nothing-new"]).toContain(outcomeOf(waiter.stderr()));
    // The child served the wait itself: at least the floor, and at least half the imposed hold.
    expect(facts.childWaitedMs, waiter.stderr().slice(-200)).toBeGreaterThanOrEqual(
      CONTENTION_FLOOR_MS,
    );
    expect(facts.childWaitedMs).toBeGreaterThanOrEqual(facts.holdMs / 2);
    expect(isProvenContention(facts), JSON.stringify(facts)).toBe(true);
    // Three boundaries, kept apart. Release → acquisition is scheduler latency, not the wait.
    expect(acquiredAt - releasedAt).toBeLessThan(facts.childWaitedMs);
  }, 90_000);

  test("a child that never met the held lease counts zero, whatever gate it paused at", async () => {
    const session = `lease-neg2-${String(Date.now())}`;
    const dir = dirOf(session);
    // The review-24 schedule: a separate short-bound child meets the held lease and reports `busy`,
    // but the measurement child only attempts AFTER the release — exactly what a pause anywhere
    // before `BEGIN IMMEDIATE` produces. Gate names never enter the predicate now, so the
    // reproduction does not depend on which gate the reviewer chose.
    const release = holdLease(dir);
    const probe = child(session, "PreToolUse");
    await probe.exit();
    const busyOutcome = outcomeOf(probe.stderr());
    const releasedAt = Date.now();
    release();

    const waiter = child(session, "UserPromptSubmit");
    await waiter.reached("prefetched", 30_000);
    const attemptAt = markerAt(waiter.dir, "prefetched.reached");
    await waiter.reached("lease-acquired", 30_000);
    const acquiredAt = markerAt(waiter.dir, "lease-acquired.reached");
    const exit = await waiter.exit();
    const facts = {
      childWaitedMs: waitedOf(waiter.stderr()),
      holdMs: Math.max(0, releasedAt - attemptAt),
      releasedAt,
      acquiredAt,
      busyOutcome,
    };

    expect(busyOutcome, "the separate child really did meet a held lease").toBe("busy");
    expect(exit.code).toBe(0);
    expect(outcomeOf(waiter.stderr()), "and the measurement child still completed").toBe("written");
    expect(facts.childWaitedMs, "but IT waited for nothing").toBeLessThan(CONTENTION_FLOOR_MS);
    expect(isProvenContention(facts), JSON.stringify(facts)).toBe(false);
  }, 90_000);

  test("a child paused before its lock attempt is never counted as contention", async () => {
    const session = `lease-neg-${String(Date.now())}`;
    const dir = dirOf(session);
    // Review 23's schedule, kept: pause at `prefetched`, release the lease, then resume.
    const release = holdLease(dir);
    const waiter = child(session, "UserPromptSubmit", ["prefetched"]);
    await waiter.reached("prefetched", 30_000);
    await waiter.settle(400);
    const attemptAt = markerAt(waiter.dir, "prefetched.reached");
    expect(leaseHeld(dir)).toBe(true);
    const releasedAt = Date.now();
    release();
    waiter.release("prefetched");
    await waiter.reached("lease-acquired", 30_000);
    const acquiredAt = markerAt(waiter.dir, "lease-acquired.reached");
    const exit = await waiter.exit();
    const facts = {
      childWaitedMs: waitedOf(waiter.stderr()),
      holdMs: releasedAt - attemptAt,
      // Granting the strongest context this schedule could ever be handed.
      busyOutcome: "busy",
      releasedAt,
      acquiredAt,
    };

    expect(exit.code).toBe(0);
    expect(facts.childWaitedMs, "the paused child met no held lease").toBeLessThan(
      CONTENTION_FLOOR_MS,
    );
    expect(isProvenContention(facts), JSON.stringify(facts)).toBe(false);
  }, 90_000);
});
