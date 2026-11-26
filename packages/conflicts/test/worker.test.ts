import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { AnalysisWorker, analyzePair, Workspace, type Overlay } from "../src/index.js";

// Runs the built worker entry: `pnpm build` first.
const ROOT = join(import.meta.dirname, "fixtures/app");
const users = readFileSync(join(ROOT, "src/users.ts"), "utf8");
const o = (session: string, snapshot: string, files: Record<string, string | null>): Overlay => ({ session, snapshot, files: new Map(Object.entries(files)) });
const A = o("A", "a1", { "src/users.ts": users.replace("getUser", "fetchUser") });
const B = (n: number) => o("B", `b${n}`, { "src/card.ts": `import { getUser } from "./users.js";\n// ${n}\nexport const c = getUser("1");\n` });

const workers: AnalysisWorker[] = [];
const make = (opts?: { timeoutMs?: number }) => {
  const w = new AnalysisWorker(ROOT, opts);
  workers.push(w);
  return w;
};
afterAll(async () => {
  await Promise.all(workers.map((w) => w.close()));
});

describe("AnalysisWorker", () => {
  it("returns the same findings as a direct analysis", async () => {
    const out = await make().analyze("A|B", A, B(1));
    expect(out.status).toBe("done");
    if (out.status !== "done") return;
    expect(out.result.findings).toEqual(analyzePair(new Workspace(ROOT), A, B(1)).findings);
  });

  it("a run over the time limit is reported as timed_out and never hangs the caller", async () => {
    const w = make({ timeoutMs: 1 });
    expect(await w.analyze("A|B", A, B(1))).toEqual({ status: "timed_out", afterMs: 1 });
    // The terminated worker is replaced on the next job.
    expect(await w.analyze("A|B", A, B(2))).toEqual({ status: "timed_out", afterMs: 1 });
  });

  it("a newer save replaces a queued older one for the same pair", async () => {
    const w = make();
    const first = w.analyze("A|B", A, B(1));
    const second = w.analyze("A|B", A, B(2));
    const third = w.analyze("A|B", A, B(3));
    expect((await first).status).toBe("done");
    expect(await second).toEqual({ status: "superseded" });
    const last = await third;
    expect(last.status).toBe("done");
    if (last.status === "done") expect(last.result.findings[0]!.sessions[1]).toEqual({ session: "B", snapshot: "b3" });
  });
});
