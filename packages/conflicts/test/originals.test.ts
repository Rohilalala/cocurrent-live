// The comparison the server runs: only the originals of changed files on disk, no repository.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sameDeclaration } from "../src/analyze.js";
import { analyzePair, loadLanguages, Workspace } from "../src/index.js";

const made: string[] = [];
const overlay = (session: string, files: Record<string, string | null>) => ({ session, snapshot: `${session}1`, files: new Map(Object.entries(files)) });
beforeAll(async () => {
  await loadLanguages();
});
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

function run(originals: Record<string, string>, a: Record<string, string | null>, b: Record<string, string | null>) {
  const dir = mkdtempSync(join(tmpdir(), "cc-orig-"));
  made.push(dir);
  const tsconfig = JSON.stringify({
    compilerOptions: { target: "es2022", module: "nodenext", moduleResolution: "nodenext", allowJs: true, jsx: "preserve", noEmit: true },
    include: ["**/*.ts", "**/*.tsx", "**/*.js", "**/*.jsx", "**/*.mjs", "**/*.cjs"],
  });
  for (const [rel, text] of Object.entries({ ...originals, "tsconfig.json": tsconfig })) {
    mkdirSync(join(dir, dirname(rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  return analyzePair(new Workspace(dir), overlay("a", a), overlay("b", b), { types: false });
}
const broken = (r: ReturnType<typeof run>) => r.findings.filter((f) => f.kind === "api_break").map((f) => `${f.cause.symbol}@${f.effect.file}`);

const USER = `export function getUser(id: string) {\n  return { id };\n}\n\nexport function other() {\n  return 1;\n}\n`;
const RENAMED = USER.replace("getUser", "fetchUser");
const O = { "src/user.ts": USER };
const page = (body: string) => ({ "src/page.ts": body });

describe("a renamed or removed name is reported only where it is imported", () => {
  it("named import: renamed, with the new name", () => {
    const r = run(O, { "src/user.ts": RENAMED }, page(`import { getUser } from "./user.js";\nexport const p = getUser("1");\n`));
    expect(broken(r)).toEqual(["getUser@src/page.ts"]);
    expect(r.findings[0]!.cause).toMatchObject({ gone: true, renamedTo: "fetchUser" });
  });

  it("namespace import and an alias", () => {
    expect(broken(run(O, { "src/user.ts": RENAMED }, page(`import * as u from "./user";\nexport const p = u.getUser("1");\n`)))).toHaveLength(1);
    expect(broken(run(O, { "src/user.ts": RENAMED }, page(`import { getUser as g } from "./user";\nexport const p = g("1");\n`)))).toHaveLength(1);
  });

  it("only a comment, or an unrelated property of the same name: nothing", () => {
    const comment = `import { other } from "./user.js";\n// getUser is gone\nexport const p = other();\n`;
    const property = `import { other } from "./user.js";\nconst api = { getUser: 1 };\nexport const p = other() + api.getUser;\n`;
    expect(broken(run(O, { "src/user.ts": RENAMED }, page(comment)))).toEqual([]);
    expect(broken(run(O, { "src/user.ts": RENAMED }, page(property)))).toEqual([]);
  });

  it("the same name imported from somewhere else: nothing", () => {
    const two = `import { other } from "./user";\nimport { getUser } from "./mine";\nexport const p = getUser() + other();\n`;
    expect(broken(run({ ...O, "src/mine.ts": "export const getUser = () => 1;\n" }, { "src/user.ts": RENAMED }, page(two)))).toEqual([]);
  });

  it("a changed signature is not a gone name", () => {
    const r = run(O, { "src/user.ts": USER.replace("(id: string)", "(id: string, x?: boolean)") }, page(`import { getUser } from "./user";\ngetUser("1");\n`));
    expect(r.findings.filter((f) => f.cause.gone)).toEqual([]);
  });
});

describe("plain JavaScript", () => {
  const js = `export function getUser(id) {\n  return { id };\n}\n`;
  for (const ext of ["js", "jsx", "mjs"]) {
    it(`.${ext}: renamed, still imported`, () => {
      const r = run({ [`src/u.${ext}`]: js }, { [`src/u.${ext}`]: js.replace("getUser", "fetchUser") }, { [`src/p.${ext}`]: `import { getUser } from "./u.${ext}";\ngetUser(1);\n` });
      expect(broken(r)).toEqual([`getUser@src/p.${ext}`]);
    });
  }
  const cjs = `function getUser(id) {\n  return { id };\n}\nfunction other() {}\nmodule.exports = { getUser, other };\n`;
  const renamed = cjs.replaceAll("getUser", "fetchUser");
  for (const [label, caller] of [
    ["destructured require", `const { getUser } = require("./u");\ngetUser(1);\n`],
    ["module require", `const u = require("./u");\nu.getUser(1);\n`],
  ] as const) {
    it(`require: ${label}`, () => {
      expect(broken(run({ "src/u.cjs": cjs.replace("./u", "./u.cjs"), }, { "src/u.cjs": renamed }, { "src/p.cjs": caller.replace('"./u"', '"./u.cjs"') }))).toEqual(["getUser@src/p.cjs"]);
    });
    it(`require in .js: ${label}`, () => {
      expect(broken(run({ "src/u.js": cjs }, { "src/u.js": renamed }, { "src/p.js": caller }))).toEqual(["getUser@src/p.js"]);
    });
  }
});

describe("a file caught mid-save says nothing about its names", () => {
  const caller = page(`import { getUser } from "./user";\ngetUser("1");\n`);
  for (const [label, text] of [["unclosed brace", "export function getUser(id: string) {\n  return { id,\n"], ["truncated", "export function getUser(id: string"]] as const) {
    it(label, () => {
      const r = run(O, { "src/user.ts": text }, caller);
      expect(broken(r)).toEqual([]);
      expect(r.unparsed).toEqual([{ session: "a", file: "src/user.ts" }]);
    });
  }
  it("Python", () => {
    const py = "def get_user(id):\n    return id\n";
    const r = run({ "app/u.py": py }, { "app/u.py": "def get_user(id:\n" }, { "app/p.py": "from app.u import get_user\nget_user(1)\n" });
    expect(broken(r)).toEqual([]);
    expect(r.unparsed).toEqual([{ session: "a", file: "app/u.py" }]);
  });
});

describe("Python and Go", () => {
  const py = "def get_user(id):\n    return id\n";
  const gone = { "app/u.py": py.replace("get_user", "fetch_user") };
  it("Python: imported name, or through the module", () => {
    expect(broken(run({ "app/u.py": py }, gone, { "app/p.py": "from app.u import get_user\nget_user(1)\n" }))).toHaveLength(1);
    expect(broken(run({ "app/u.py": py }, gone, { "app/p.py": "from app import u\nu.get_user(1)\n" }))).toHaveLength(1);
  });
  it("Python: a comment or another object's method: nothing", () => {
    expect(broken(run({ "app/u.py": py }, gone, { "app/p.py": "from app import u\n# get_user went away\nx = db.get_user(1)\n" }))).toEqual([]);
  });
  const go = "package u\n\nfunc GetUser(id string) string {\n\treturn id\n}\n";
  const originals = { "go.mod": "module ex\n", "u/u.go": go };
  const goGone = { "u/u.go": go.replace("GetUser", "FetchUser") };
  it("Go: called through the package", () => {
    expect(broken(run(originals, goGone, { "p/p.go": 'package p\n\nimport "ex/u"\n\nvar X = u.GetUser("1")\n' }))).toHaveLength(1);
  });
  it("Go: a comment or another value's method: nothing", () => {
    expect(broken(run(originals, goGone, { "p/p.go": 'package p\n\nimport "ex/u"\n\n// GetUser is gone\nvar X = db.GetUser(u.Other)\n' }))).toEqual([]);
  });
});

describe("names that are not really gone", () => {
  const caller = page(`import { getUser } from "./user";\ngetUser("1");\n`);

  it("moved behind an `export *` that cannot be followed: no removal is concluded", () => {
    expect(broken(run(O, { "src/user.ts": `export * from "./user-impl";\n` }, caller))).toEqual([]);
    expect(broken(run(O, { "src/user.ts": `export * from "some-package";\n` }, caller))).toEqual([]);
  });

  it("moved behind an `export *` that can be followed and lacks it: still removed", () => {
    expect(broken(run(O, { "src/user.ts": `export * from "./impl";\n`, "src/impl.ts": "export const x = 1;\n" }, caller))).toEqual(["getUser@src/page.ts"]);
  });

  it("the other side removed it from their own copy too: not a clash between them", () => {
    const both = USER.replace("getUser", "loadUser");
    expect(broken(run(O, { "src/user.ts": RENAMED }, { "src/user.ts": both, ...caller }))).toEqual([]);
    expect(broken(run(O, { "src/user.ts": RENAMED }, { "src/user.ts": null, ...caller }))).toEqual([]);
  });

  const renamedTo = (after: string) => run(O, { "src/user.ts": after }, caller).findings.find((f) => f.cause.gone)?.cause.renamedTo;
  it("is called renamed only when exactly one new name has the same body", () => {
    expect(renamedTo(RENAMED)).toBe("fetchUser");
    expect(renamedTo(USER.replace("function getUser(id: string) {\n  return { id };", "function fetchUser(id: string) {\n  return { id: id.trim() };"))).toBeUndefined();
    expect(renamedTo(`${RENAMED}\nexport function loadUser(id: string) {\n  return { id };\n}\n`)).toBeUndefined();
  });

  it("a name that is not a plain identifier is never a rename, and nothing throws", () => {
    const before = 'export class C {\n  "(((" () {}\n}\n';
    expect(sameDeclaration("u.ts", before, before.replace("(((", ")))"))("C.(((", "C.)))")).toBe(false);
  });

  it("a recursive function keeps its new name", () => {
    const fact = "export function fact(n: number): number {\n  return n ? n * fact(n - 1) : 1;\n}\n";
    const r = run({ "src/user.ts": fact }, { "src/user.ts": fact.replaceAll("fact", "factorial") }, page(`import { fact } from "./user";\nfact(1);\n`));
    expect(r.findings.find((f) => f.cause.gone)?.cause.renamedTo).toBe("factorial");
  });
});
