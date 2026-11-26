import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { describe, expect, test } from "vitest";
// @ts-expect-error -- plain ESM harness helper without declarations.
import { allocateRunDir, runArtifacts } from "../../../scripts/m8/run-dir.mjs";

/**
 * A47 (review 23): a rerun must never destroy the evidence of an earlier one.
 *
 * `a47-clean-clone.mjs` used to remove `<out>/home`, `<out>/workspace` and `<out>/server-data`
 * before it decided whether to reuse the clone, so pointing a second run at an output directory
 * that already held a run's artifacts deleted them. These are offline: no database, no container.
 */
const out = () => mkdtempSync(join(tmpdir(), "a47-rundir-"));

describe("the A47 run directory", () => {
  test("a fresh output directory gets run-1, and it starts empty", () => {
    const root = out();
    const dir = allocateRunDir(root) as string;
    expect(basename(dir)).toBe("run-1");
    expect(existsSync(dir)).toBe(true);
    expect(readdirSync(dir)).toEqual([]);
  });

  test("a second run takes its own directory and leaves the first one's evidence alone", () => {
    const root = out();
    const first = allocateRunDir(root) as string;
    mkdirSync(join(first, "home"), { recursive: true });
    writeFileSync(join(first, "home", "sentinel.json"), '{"evidence":"run 1"}\n');
    writeFileSync(join(first, "a47-evidence.json"), '{"checks":72}\n');

    const second = allocateRunDir(root) as string;
    expect(basename(second)).toBe("run-2");
    expect(readFileSync(join(first, "home", "sentinel.json"), "utf8")).toContain("run 1");
    expect(readFileSync(join(first, "a47-evidence.json"), "utf8")).toContain("72");
    expect(readdirSync(second)).toEqual([]);
  });

  test("every writable artefact a run produces sits inside that run's own directory", () => {
    const root = out();
    const first = runArtifacts(allocateRunDir(root) as string) as Record<string, string>;
    const second = runArtifacts(allocateRunDir(root) as string) as Record<string, string>;
    // These are the paths the harness itself uses; review 24 found the report and the generated
    // server script still under the shared output root, so a second run replaced the first report.
    for (const key of ["home", "workspace", "dataDir", "report", "serverScript"]) {
      expect(first[key], key).toContain("run-1");
      expect(second[key], key).toContain("run-2");
      expect(first[key]).not.toBe(second[key]);
    }
    expect(basename(first["report"] as string)).toBe("a47-evidence.json");
    expect(basename(first["serverScript"] as string)).toBe("fixture-server.mjs");
  });

  test("an occupied --run-dir is refused before anything is written", () => {
    const root = out();
    const occupied = join(root, "given");
    mkdirSync(occupied, { recursive: true });
    writeFileSync(join(occupied, "sentinel.txt"), "prior evidence\n");

    expect(() => allocateRunDir(root, occupied)).toThrow(/not empty/);
    expect(readFileSync(join(occupied, "sentinel.txt"), "utf8")).toBe("prior evidence\n");
    expect(readdirSync(occupied)).toEqual(["sentinel.txt"]);
  });

  test("an empty or absent --run-dir is accepted and created", () => {
    const root = out();
    const given = join(root, "elsewhere", "run-a");
    const dir = allocateRunDir(root, given) as string;
    expect(dir).toContain("run-a");
    expect(readdirSync(dir)).toEqual([]);
    // Naming it again, still empty, is fine: nothing was written and nothing is deleted.
    expect(() => allocateRunDir(root, given)).not.toThrow();
  });
});
