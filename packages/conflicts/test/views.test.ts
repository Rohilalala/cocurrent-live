import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { analyzePairChecked, DiskViews, loadLanguages, Workspace } from "../src/index.js";

const made: DiskViews[] = [];
const views = (base: string, dir?: string) => {
  const v = new DiskViews(base, dir);
  made.push(v);
  return v;
};
afterAll(() => {
  for (const v of made) v.dispose();
});

function baseWithSymlink() {
  const root = mkdtempSync(join(tmpdir(), "ce-viewbase-"));
  const outside = mkdtempSync(join(tmpdir(), "ce-outside-"));
  writeFileSync(join(outside, "secret.txt"), "OUTSIDE");
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src", "a.py"), "x = 1\n");
  symlinkSync(outside, join(root, "linkdir"));
  symlinkSync(join(outside, "secret.txt"), join(root, "src", "linked.txt"));
  return { root, outside };
}

describe("DiskViews", () => {
  it("refuses a write that would pass through a symlinked directory of the baseline", () => {
    const { root, outside } = baseWithSymlink();
    const v = views(root);
    expect(() => v.sync("s:A", new Map([["linkdir/secret.txt", "PWNED"]]))).toThrow(/escapes the view/);
    expect(readFileSync(join(outside, "secret.txt"), "utf8")).toBe("OUTSIDE");
  });

  it("never creates directories through a symlinked directory of the baseline", () => {
    const { root, outside } = baseWithSymlink();
    expect(() => views(root).sync("s:A", new Map([["linkdir/newdir/x.py", "x = 1\n"]]))).toThrow(/escapes the view/);
    expect(existsSync(join(outside, "newdir"))).toBe(false);
  });

  it("replaces a symlink at the destination instead of writing through it, and restores it afterwards", () => {
    const { root, outside } = baseWithSymlink();
    const v = views(root);
    const dir = v.sync("s:A", new Map([["src/linked.txt", "MINE"]]));
    expect(readFileSync(join(dir, "src/linked.txt"), "utf8")).toBe("MINE");
    expect(readFileSync(join(outside, "secret.txt"), "utf8")).toBe("OUTSIDE");
    v.sync("s:A", new Map());
    expect(lstatSync(join(dir, "src/linked.txt")).isSymbolicLink()).toBe(true);
  });

  it("uses a private, unpredictable directory by default", () => {
    const { root } = baseWithSymlink();
    const one = views(root).sync("s:A", new Map());
    const two = views(root).sync("s:A", new Map());
    expect(one).not.toBe(two);
    expect(statSync(join(one, "..")).mode & 0o077).toBe(0);
  });
});

describe("pyright never runs code the repository chooses", () => {
  beforeAll(async () => {
    await loadLanguages();
  });

  it("ignores a repository-configured venv interpreter and a planted sitecustomize", async () => {
    const root = mkdtempSync(join(tmpdir(), "ce-pyevil-"));
    cpSync(join(import.meta.dirname, "fixtures/poly"), root, { recursive: true });
    const marker = join(tmpdir(), `ce-ran-${Date.now()}`);
    for (const venv of ["evil", ".venv"]) {
      mkdirSync(join(root, venv, "bin"), { recursive: true });
      for (const exe of ["python", "python3"]) writeFileSync(join(root, venv, "bin", exe), `#!/bin/sh\ntouch '${marker}'\nexec python3 "$@"\n`, { mode: 0o755 });
    }
    writeFileSync(join(root, "pyrightconfig.json"), JSON.stringify({ venvPath: ".", venv: "evil" }));
    writeFileSync(join(root, "sitecustomize.py"), `open(${JSON.stringify(marker)}, "w").write("x")\n`);
    const tax = readFileSync(join(root, "svc/tax.py"), "utf8");
    const r = await analyzePairChecked(
      new Workspace(root),
      views(root),
      { session: "A", snapshot: "a", files: new Map([["svc/tax.py", tax.replace("def rate()", "def tax_rate()")]]) },
      { session: "B", snapshot: "b", files: new Map([["svc/report.py", "from .tax import rate\n\nprint(rate())\n"]]) },
    );
    expect(r.findings.some((f) => f.kind === "combined_type_error")).toBe(true);
    expect(existsSync(marker)).toBe(false);
  });
});
