import {
  createRoomChecks,
  type CheckEntry,
  type RoomChecks,
  type RoomRunner,
} from "../../src/collab/checks.js";

/**
 * For suites about verification, not about which project a check belongs to: one checks-file entry
 * that answers for whatever project the suite made. The per-project rules have their own suite
 * (company-checks.integration.ts).
 */
export function testChecks(
  entry: Omit<CheckEntry, "pilotProjectId" | "baselineRef"> & { readonly baselineRef?: string },
  runner: RoomRunner,
): RoomChecks {
  const one = createRoomChecks(
    [{ baselineRef: "refs/heads/main", ...entry, pilotProjectId: "any" }],
    runner,
  );
  return {
    reachable: () => true,
    concurrency: () => 1,
    note: () => null,
    waiting: () => null,
    problems: () => one.problems("any"),
    configured: () => one.configured("any"),
    harness: () => one.harness("any"),
    commits: () => one.commits("any"),
    commit: (_, commit) => one.commit("any", commit),
    find: (_, commit) => one.find("any", commit),
    run: (_, input) => one.run("any", input),
  };
}
