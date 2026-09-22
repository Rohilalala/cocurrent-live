import { describe, expect, test } from "vitest";
import { transitionsIn } from "./support/power-log.js";

/**
 * Review 26: the capacity run's awake-host check. The lines are the power log the reviewer
 * retained for the `565e64d` attempt (`power-timeline.json`), with neighbours that must not count.
 */
const LOG = [
  "2026-09-22 15:10:02 +0530 Assertions          \tPID 123(node) Created PreventUserIdleSystemSleep",
  "2026-09-22 15:11:58 +0530 Wake                \tWake from Normal Sleep [CDNVA] : due to UserActivity",
  "2026-09-22 15:15:27 +0530 Sleep               \tEntering Sleep state due to 'Clamshell Sleep':TCPKeepAlive=active Using Batt (Charge:63%) 5 secs    ",
  "2026-09-22 15:15:32 +0530 DarkWake            \tDarkWake from Deep Idle [CDNP] : due to smc.sysState.Wake(0x70070000) wifibt SMC.OutboxNotEmpty centauri-beta/ Using BATT (Charge:63%) 11 secs   ",
  "2026-09-22 15:15:43 +0530 Sleep               \tEntering Sleep state due to 'Maintenance Sleep':TCPKeepAlive=active Using Batt (Charge:63%) 579 secs  ",
  "2026-09-22 15:20:00 +0530 Assertions          \tPID 123(node) Released PreventUserIdleSystemSleep",
  "2026-09-22 15:25:22 +0530 DarkWake            \tDarkWake from Deep Idle [CDNP] : due to NUB.SPMI0Sw3IRQ nub-spmi0.0x02 rtc/Maintenance Using BATT (Charge:63%) 10 secs   ",
  "2026-09-22 15:25:32 +0530 Sleep               \tEntering Sleep state due to 'Maintenance Sleep':TCPKeepAlive=active Using Batt (Charge:63%) 1077 secs ",
  "2026-09-22 15:43:29 +0530 DarkWake            \tDarkWake from Deep Idle [CDNP] : due to NUB.SPMI0Sw3IRQ nub-spmi0.0x02 rtc/SleepService Using BATT (Charge:63%) 2 secs    ",
  "2026-09-22 15:43:31 +0530 Sleep               \tEntering Sleep state due to 'Sleep Service Back to Sleep':TCPKeepAlive=active Using Batt (Charge:63%) 1077 secs ",
  "2026-09-22 16:20:00 +0530 Sleep               \tEntering Sleep state due to 'Idle Sleep' Using AC 30 secs",
].join("\n");

const at = (local: string) => Date.parse(`2026-09-22T${local}+05:30`);

describe("the awake-host check reads the power log's transitions", () => {
  test("the stalled attempt's window holds the reviewer's seven transitions, and only those", () => {
    const found = transitionsIn(LOG, at("15:12:00"), at("15:44:00"));
    expect(found).toHaveLength(7);
    expect(found[0]).toMatch(/^2026-09-22 15:15:27 \+0530 Sleep .*Clamshell Sleep/);
    expect(found.filter((line) => / DarkWake /.test(line))).toHaveLength(3);
    expect(found.some((line) => line.includes("Assertions"))).toBe(false);
  });

  test("an awake window finds nothing", () => {
    expect(transitionsIn(LOG, at("16:15:00"), at("16:19:00"))).toEqual([]);
  });

  test("each line's own offset is applied, whatever this machine's zone", () => {
    // One instant, 09:45:27 UTC, written in two offsets: ignoring either offset loses a line.
    const log = [
      "2026-09-22 15:15:27 +0530 Sleep               \tEntering Sleep state due to 'Clamshell Sleep'",
      "2026-09-22 02:45:27 -0700 Wake                \tWake from Normal Sleep",
    ].join("\n");
    const utc = Date.parse("2026-09-22T09:45:27Z");
    expect(transitionsIn(log, utc - 2_000, utc + 2_000)).toHaveLength(2);
  });
});
