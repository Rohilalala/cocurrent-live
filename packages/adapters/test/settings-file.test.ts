/** `.cocurrent.json` is written by whoever wrote the repository: it may name a server and no more. */
import { execFileSync } from "node:child_process";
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
  fs.mkdirSync(dir);
  execFileSync("git", ["init", "-q"], { cwd: dir });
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
  const git = (cwd: string, ...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "protocol.file.allow=always", ...args],
      { cwd, stdio: "ignore" },
    );
  const at = (name: string) => path.join(root, "clones", name);
  const main = at("main");
  const tree = at("tree");
  const submodule = path.join(main, "sub");
  const gitDir = path.join(main, ".git");
  for (const name of ["main", "library"]) {
    fs.mkdirSync(at(name), { recursive: true });
    git(at(name), "init", "-q");
    git(at(name), "commit", "-qm", "one", "--allow-empty");
  }
  git(main, "submodule", "add", "-q", at("library"), "sub");
  git(main, "commit", "-qm", "two");
  git(main, "worktree", "add", "-q", tree);

  /** A folder inside the clone, or (`outside`) beside it, with whatever `.git` it is given. */
  let count = 0;
  const planted = (make: (dot: string) => void, outside = false): string => {
    const dir = path.join(outside ? at("") : main, `planted${String((count += 1))}`);
    fs.mkdirSync(dir, { recursive: true });
    make(path.join(dir, ".git"));
    return dir;
  };

  it("is shared by a clone, its folders and its linked worktrees", () => {
    fs.mkdirSync(path.join(main, "src"));
    expect(gitFolder(main)).toEqual({ top: main, common: gitDir });
    expect(gitFolder(path.join(main, "src"))).toEqual({ top: main, common: gitDir });
    expect(gitFolder(tree)).toEqual({ top: tree, common: gitDir });
  });

  it("is its own for a repository or submodule inside", () => {
    const nested = planted(() => undefined);
    git(nested, "init", "-q");
    expect(gitFolder(nested)).toEqual({ top: nested, common: path.join(nested, ".git") });
    expect(gitFolder(submodule)).toEqual({
      top: submodule,
      common: path.join(gitDir, "modules", "sub"),
    });
  });

  const file = (target: string) => (dot: string) => fs.writeFileSync(dot, `gitdir: ${target}\n`);
  it.each([
    ["a link to the clone's .git", (dot: string) => fs.symlinkSync(gitDir, dot)],
    ["an empty file", (dot: string) => fs.writeFileSync(dot, "")],
    ["an empty folder", (dot: string) => fs.mkdirSync(dot)],
    ["a file naming the clone's .git", file(gitDir)],
    ["a file naming a worktree's", file(path.join(gitDir, "worktrees", "tree"))],
    ["a file naming a submodule's", file(path.join(gitDir, "modules", "sub"))],
  ])("is none when .git is %s, inside the clone or beside it", (_name, make) => {
    expect(gitFolder(planted(make))).toBeNull();
    expect(gitFolder(planted(make, true))).toBeNull();
  });

  it("is none for a bare repository folder inside the clone", () => {
    const bare = path.join(main, "bare.git");
    git(main, "init", "-q", "--bare", bare);
    expect(gitFolder(bare)).toBeNull();
  });

  it("is none outside Git", () => {
    expect(gitFolder(os.tmpdir())).toBeNull();
  });
});
