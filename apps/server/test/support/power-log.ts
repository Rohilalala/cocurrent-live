import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";

/**
 * Whether the host stayed awake through a measurement (review 26).
 *
 * `565e64d`'s capacity attempt ran into clamshell and maintenance sleep, which pauses every
 * clock-driven part of a workload. An idle-sleep inhibitor is no proof against that; the power log
 * is. Only transitions are kept: the timestamp, the kind and the log's own reason text.
 */

/**
 * `pmset -g log` writes the event as a column padded with spaces and ended by a TAB. Review 27: the
 * WHOLE column has to be one of the three transitions — a prefix test also took `Wake Requests`,
 * which only schedules a wake (beside `WakeDetails`, `WakeTime`, `SleepAborted` and the rest).
 */
const TRANSITION =
  /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) ([+-]\d{2})(\d{2}) (?:Sleep|DarkWake|Wake) *\t/;

/** The sleep and wake lines of a `pmset -g log` text between two instants, a second either side. */
export function transitionsIn(log: string, fromMs: number, toMs: number): string[] {
  return log
    .split("\n")
    .filter((line) => {
      const at = TRANSITION.exec(line);
      if (at === null) return false;
      const ms = Date.parse(`${at[1]}T${at[2]}${at[3]}:${at[4]}`);
      return ms >= fromMs - 1_000 && ms <= toMs + 1_000;
    })
    .map((line) => line.replace(/\s+/g, " ").trim());
}

/**
 * This host's power transitions between two instants, read once with a bound. Where there is no
 * power log, or it cannot be read, the result says so instead of claiming an awake host.
 */
export function powerTransitions(fromMs: number, toMs: number) {
  const window = { from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString() };
  if (process.platform !== "darwin" || !existsSync("/usr/bin/pmset")) {
    return { supported: false as const, ...window, reason: `no power log on ${process.platform}` };
  }
  try {
    const log = execFileSync("/usr/bin/pmset", ["-g", "log"], {
      encoding: "utf8",
      // The log only grows: 84 MB on the CC-023 host (2026-11-26) overflowed a 64 MiB buffer.
      maxBuffer: 512 * 1024 * 1024,
      timeout: 20_000,
    });
    return { supported: true as const, ...window, transitions: transitionsIn(log, fromMs, toMs) };
  } catch (cause) {
    return {
      supported: false as const,
      ...window,
      reason: `pmset -g log could not be read: ${String(cause).slice(0, 200)}`,
    };
  }
}
