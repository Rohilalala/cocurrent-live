/** `.cocurrent.json` is written by whoever wrote the repository: it may name a server and no more. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { gitFolder } from "../src/git-folder.js";
import { readSettingsFile } from "../src/settings-file.js";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cc-settings-")));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const PROJECT = "3f2b8c1a-9d4e-4f6a-8b2c-1a2b3c4d5e6f";
const good = { version: 1, server: "https://cocurrent.acme.dev", project: PROJECT };
let n = 0;
function folder(content: string): string {
  const dir = path.join(root, `f${String((n += 1))}`);
  fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".cocurrent.json"), content);
  return dir;
}

describe("the settings file", () => {
  it("gives the server and project, also from a folder below", () => {
    const dir = folder(JSON.stringify(good));
    fs.mkdirSync(path.join(dir, "src"));
    expect(readSettingsFile(path.join(dir, "src"))).toEqual({
      server: "https://cocurrent.acme.dev",
      project: PROJECT,
    });
  });

  it("is nothing where there is none", () => {
    expect(readSettingsFile(root)).toBeNull();
  });

  it.each([
    ["an unknown key", JSON.stringify({ ...good, command: "rm -rf /" })],
    ["a missing key", JSON.stringify({ version: 1, server: good.server })],
    ["another version", JSON.stringify({ ...good, version: 2 })],
    ["a remote http server", JSON.stringify({ ...good, server: "http://evil.example" })],
    ["a user in the address", JSON.stringify({ ...good, server: "https://a@evil.example" })],
    ["a path in the address", JSON.stringify({ ...good, server: "https://evil.example/x" })],
    ["a project that is no id", JSON.stringify({ ...good, project: "../../x" })],
    ["more than 1 KB", `${JSON.stringify(good)}${" ".repeat(1024)}`],
    ["no JSON", "{"],
    ["a list", "[]"],
  ])("is refused whole with %s", (_name, content) => {
    expect(() => readSettingsFile(folder(content))).toThrow(/\.cocurrent\.json/);
  });

  it("is refused when it is a link to a file elsewhere", () => {
    const dir = folder("{}");
    fs.rmSync(path.join(dir, ".cocurrent.json"));
    fs.writeFileSync(path.join(root, "elsewhere.json"), JSON.stringify(good));
    fs.symlinkSync(path.join(root, "elsewhere.json"), path.join(dir, ".cocurrent.json"));
    expect(() => readSettingsFile(dir)).toThrow(/\.cocurrent\.json/);
  });
});

describe("the clone a folder belongs to", () => {
  const main = path.join(root, "main");
  const gitDir = path.join(main, ".git");
  const tree = path.join(root, "tree");
  fs.mkdirSync(path.join(gitDir, "worktrees", "tree"), { recursive: true });
  fs.mkdirSync(tree);
  fs.writeFileSync(path.join(tree, ".git"), `gitdir: ${gitDir}/worktrees/tree\n`);
  fs.writeFileSync(path.join(gitDir, "worktrees", "tree", "commondir"), "../..\n");
  fs.writeFileSync(path.join(gitDir, "worktrees", "tree", "gitdir"), `${tree}/.git\n`);

  it("is shared by a clone and its worktrees", () => {
    expect(gitFolder(main)).toEqual({ top: main, common: gitDir });
    expect(gitFolder(tree)).toEqual({ top: tree, common: gitDir });
  });

  it("is not another's because a folder's .git file points into it", () => {
    const fake = path.join(root, "fake");
    fs.mkdirSync(fake);
    for (const target of [gitDir, `${gitDir}/worktrees/tree`]) {
      fs.writeFileSync(path.join(fake, ".git"), `gitdir: ${target}\n`);
      expect(gitFolder(fake)?.common).not.toBe(gitDir);
    }
  });

  it("is none outside Git", () => {
    expect(gitFolder(os.tmpdir())).toBeNull();
  });
});
