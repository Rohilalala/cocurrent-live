import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { analyzePairChecked, checkerAvailable, DiskViews, loadLanguages, Workspace, type Overlay } from "../src/index.js";

const ROOT = join(import.meta.dirname, "fixtures/poly");
const base = (rel: string) => readFileSync(join(ROOT, rel), "utf8");
const ov = (session: string, files: Record<string, string | null>): Overlay => ({ session, snapshot: `${session}1`, files: new Map(Object.entries(files)) });
const views: DiskViews[] = [];
const run = async (a: Overlay, b: Overlay) => {
  const v = new DiskViews(ROOT, mkdtempSync(join(tmpdir(), "ce-views-")));
  views.push(v);
  return (await analyzePairChecked(new Workspace(ROOT), v, a, b)).findings;
};
const l2 = (fs: Awaited<ReturnType<typeof run>>) => fs.filter((f) => f.layer === "L2");

beforeAll(async () => {
  await loadLanguages();
});
afterAll(() => {
  for (const v of views) v.dispose();
});

describe("Python combined errors (pyright)", () => {
  const REPORT = "from .tax import rate\n\n\ndef line() -> str:\n    return str(rate())\n";

  it("CE-VV-40: a function renamed in one session breaks the other session's new caller only when combined", async () => {
    const r = await run(ov("A", { "svc/tax.py": base("svc/tax.py").replace("def rate()", "def tax_rate()") }), ov("B", { "svc/report.py": REPORT }));
    const breaks = l2(r);
    expect(breaks.map((f) => [f.effect.session, f.effect.file, f.effect.line])).toEqual([["B", "svc/report.py", 1]]);
    expect(breaks[0]!.cause).toMatchObject({ session: "A", file: "svc/tax.py" });
    // A's own break of the untouched billing.py exists in A's view alone: not reported.
    expect(r.some((f) => f.effect.file === "svc/billing.py")).toBe(false);
  });

  it("a session's own type error is never reported as combined", async () => {
    const r = await run(
      ov("A", { "svc/tax.py": base("svc/tax.py").replace("return 0.2", "return 0.25") }),
      ov("B", { "svc/report.py": `${REPORT}\n\nbad: int = "x"\n` }),
    );
    expect(l2(r)).toEqual([]);
  });
});

describe.skipIf(!checkerAvailable("go"))("Go combined errors (go build; skipped when go is not installed)", () => {
  const MAIN = `package main\n\nimport "example.com/app/pkg/users"\n\nfunc main() {\n\tusers.Lookup("7")\n}\n`;

  it("CE-VV-41: a changed signature breaks the other session's caller only when combined", async () => {
    const r = await run(
      ov("A", { "pkg/users/users.go": base("pkg/users/users.go").replace("func Lookup(id string)", "func Lookup(id string, strict bool)") }),
      ov("B", { "cmd/app/main.go": MAIN }),
    );
    const breaks = l2(r);
    expect(breaks.map((f) => [f.effect.session, f.effect.file, f.effect.line])).toEqual([["B", "cmd/app/main.go", 6]]);
    expect(breaks[0]!.cause).toMatchObject({ session: "A", file: "pkg/users/users.go" });
  });

  it("CE-VV-41: a deleted package the other session imports", async () => {
    const r = await run(ov("A", { "pkg/users/users.go": null }), ov("B", { "cmd/app/main.go": MAIN }));
    expect(l2(r).map((f) => f.effect.file)).toEqual(["cmd/app/main.go"]);
  });

  it("A's own compile error in its package is not reported as combined", async () => {
    const r = await run(
      ov("A", { "pkg/users/users.go": base("pkg/users/users.go").replace("func Lookup(id string)", "func Lookup(id int)") }),
      ov("B", { "cmd/app/main.go": MAIN }),
    );
    expect(l2(r)).toEqual([]);
  });

  it("an unrelated Go change gives no combined error", async () => {
    const r = await run(
      ov("A", { "pkg/users/users.go": base("pkg/users/users.go").replace("return User{ID: id}, nil", "return User{ID: id, Email: \"x\"}, nil") }),
      ov("B", { "cmd/app/main.go": MAIN }),
    );
    expect(l2(r)).toEqual([]);
  });
});
