import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { analyzePair, loadLanguages, Workspace, type Overlay } from "../src/index.js";

const ROOT = join(import.meta.dirname, "fixtures/poly");
const base = (rel: string) => readFileSync(join(ROOT, rel), "utf8");
const ov = (session: string, files: Record<string, string | null>): Overlay => ({ session, snapshot: `${session}1`, files: new Map(Object.entries(files)) });
const run = (a: Overlay, b: Overlay) => analyzePair(new Workspace(ROOT), a, b).findings;
const kinds = (fs: ReturnType<typeof run>) => fs.map((f) => `${f.kind}:${f.effect.file}`);

beforeAll(async () => {
  await loadLanguages();
});

describe("languages beyond TypeScript (repository without any tsconfig)", () => {
  it("CE-VV-37: text conflicts in any text file", () => {
    const sub = (rel: string, from: string, to: string) => base(rel).replace(from, to);
    const r = run(
      ov("A", {
        "svc/tax.py": sub("svc/tax.py", "0.2", "0.3"),
        "pkg/users/users.go": sub("pkg/users/users.go", "User{ID: id}, nil", "User{ID: id, Email: \"a\"}, nil"),
        "config.yaml": sub("config.yaml", "retries: 3", "retries: 4"),
        "notes.md": sub("notes.md", "Friday", "Monday"),
      }),
      ov("B", {
        "svc/tax.py": sub("svc/tax.py", "0.2", "0.25"),
        "pkg/users/users.go": sub("pkg/users/users.go", "User{ID: id}, nil", "User{}, nil"),
        "config.yaml": sub("config.yaml", "retries: 3", "retries: 5"),
        "notes.md": sub("notes.md", "Friday", "Tuesday"),
      }),
    );
    expect(kinds(r).filter((k) => k.startsWith("text_conflict"))).toEqual([
      "text_conflict:config.yaml",
      "text_conflict:notes.md",
      "text_conflict:pkg/users/users.go",
      "text_conflict:svc/tax.py",
    ]);
  });

  it("CE-VV-38: Python — both sessions change one function on separate lines", () => {
    const src = base("svc/billing.py");
    const r = run(ov("A", { "svc/billing.py": src.replace("base = amount", "base = amount * 1") }), ov("B", { "svc/billing.py": src.replace("return base + extra", "return extra + base") }));
    expect(kinds(r)).toEqual(["same_symbol_edit:svc/billing.py"]);
    expect(r[0]!.cause.symbol).toBe("total");
  });

  it("comments and formatting are not a change", () => {
    const src = base("svc/billing.py");
    const r = run(ov("A", { "svc/billing.py": src.replace("base = amount", "base = amount  # gross") }), ov("B", { "svc/billing.py": src.replace("return base + extra", "return extra + base") }));
    expect(r).toEqual([]);
  });

  it("CE-VV-39: Go — a changed exported function the other session's new file calls", () => {
    const r = run(
      ov("A", { "pkg/users/users.go": base("pkg/users/users.go").replace("func Lookup(id string)", "func Lookup(id int)") }),
      ov("B", { "cmd/app/main.go": `package main\n\nimport "example.com/app/pkg/users"\n\nfunc main() {\n\tusers.Lookup("7")\n}\n` }),
    );
    expect(kinds(r)).toEqual(["api_break:cmd/app/main.go"]);
    expect(r[0]!.cause).toMatchObject({ session: "A", file: "pkg/users/users.go", symbol: "Lookup" });
    expect(r[0]!.cause.change).toContain("changed Lookup");
  });

  it("Go — a removed struct field changes the exported type; methods are qualified by receiver", () => {
    const r = run(
      ov("A", { "pkg/users/users.go": base("pkg/users/users.go").replace("\tEmail string\n", "").replace("Get(id string)", "Get(id int)") }),
      ov("B", { "cmd/app/main.go": `package main\n\nimport "example.com/app/pkg/users"\n\nfunc main() {\n\tvar s users.Store\n\tu := s.Get("1")\n\t_ = users.User{Email: u.Email}\n}\n` }),
    );
    expect(r.map((f) => f.cause.symbol).toSorted()).toEqual(["Store.Get", "User"]);
  });

  it("Python — a changed signature used through a relative import", () => {
    const r = run(
      ov("A", { "svc/tax.py": base("svc/tax.py").replace("def rate() -> float", "def rate(region: str) -> float") }),
      ov("B", { "svc/report.py": "from .tax import rate\n\n\ndef line() -> str:\n    return str(rate())\n" }),
    );
    expect(kinds(r)).toEqual(["api_break:svc/report.py"]);
    expect(r[0]!.cause.change).toBe("changed rate: def rate() -> float → def rate(region: str) -> float");
  });

  it("an unrelated Python change used nowhere else produces nothing", () => {
    const r = run(
      ov("A", { "svc/tax.py": base("svc/tax.py").replace("def rate() -> float", "def rate(region: str) -> float") }),
      ov("B", { "svc/other.py": "def hello() -> str:\n    return 'hi'\n" }),
    );
    expect(r).toEqual([]);
  });
});
