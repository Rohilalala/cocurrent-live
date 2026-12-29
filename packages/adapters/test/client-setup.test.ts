/**
 * The user-level client settings are the person's own files: they are added to and never
 * rewritten, and `uninstall` gives them back.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(HERE, "..", "dist", "pilot-cli.js");
const TERMINAL = path.join(HERE, "support", "terminal.py");
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cc-setup-")));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

// Formatting no serializer would reproduce: tabs, a compact array, a unicode escape, no newline.
const SETTINGS =
  '{\n\t"model": "opus",\n\t"env": {"A":"\\u00e9"},\n\t"hooks": {\n\t\t"PreToolUse": [ {"matcher":"Bash","hooks":[{"type":"command","command":"mine"}]} ]\n\t}\n}';
const CLAUDE_JSON = '{"numStartups":3,"mcpServers":{"figma":{"command":"figma"}}}\n';
const CODEX_TOML = 'model = "x"   # mine\n\n[mcp_servers.figma]\ncommand = "figma"\n';
const FILES = {
  ".claude/settings.json": SETTINGS,
  ".claude.json": CLAUDE_JSON,
  ".codex/config.toml": CODEX_TOML,
};

let n = 0;
function person(files: Record<string, string> = FILES): string {
  const home = path.join(root, `p${String((n += 1))}`);
  fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
  fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(home, name), text);
  return home;
}
const read = (home: string, name: string): string | null => {
  const file = path.join(home, name);
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
};
const ALL = [...Object.keys(FILES), ".codex/hooks.json"];
const snapshot = (home: string) => Object.fromEntries(ALL.map((name) => [name, read(home, name)]));

function run(
  home: string,
  args: string[],
  answer?: string,
): Promise<{ code: number; text: string }> {
  const node = [process.execPath, CLI, ...args];
  const [command, ...argv] =
    answer === undefined ? node : ["python3", "-I", TERMINAL, answer, ...node];
  return new Promise((resolve, reject) => {
    const child = spawn(command as string, argv, {
      cwd: home,
      detached: true,
      env: { PATH: process.env.PATH, HOME: home },
    });
    let text = "";
    child.stdout.on("data", (c: Buffer) => (text += c.toString("utf8")));
    child.stderr.on("data", (c: Buffer) => (text += c.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? -1, text }));
    child.stdin.end();
  });
}

describe("setup", () => {
  it("writes nothing without a yes at a terminal", async () => {
    const home = person();
    const before = snapshot(home);
    expect((await run(home, ["setup"])).text).toMatch(/at a terminal/);
    await run(home, ["setup"], "n");
    expect(snapshot(home)).toEqual(before);
  });

  it("names every file before writing, and only adds to them", async () => {
    const home = person();
    const done = await run(home, ["setup"], "y");
    for (const name of ALL) expect(done.text).toContain(path.join(home, name));
    expect(done.text.indexOf("settings.json")).toBeLessThan(done.text.indexOf("[y/N]"));

    for (const [name, original] of Object.entries(FILES)) {
      const now = read(home, name) as string;
      // Every character that was there is still there, in order.
      let at = 0;
      for (const ch of original) {
        at = now.indexOf(ch, at) + 1;
        expect(at, `${name} lost or moved text`).toBeGreaterThan(0);
      }
    }
    const settings = JSON.parse(read(home, ".claude/settings.json") as string) as {
      hooks: Record<string, unknown[]>;
    };
    expect(Object.keys(settings.hooks).toSorted()).toEqual([
      "PreToolUse",
      "SessionEnd",
      "SessionStart",
      "UserPromptSubmit",
    ]);
    expect(settings.hooks.PreToolUse).toHaveLength(2);
    expect(
      JSON.parse(read(home, ".claude.json") as string).mcpServers["cocurrent-pilot"],
    ).toBeDefined();
    expect(read(home, ".codex/config.toml")).toContain("[mcp_servers.cocurrent-pilot]");
    expect(JSON.parse(read(home, ".codex/hooks.json") as string).hooks.SessionStart).toHaveLength(
      1,
    );

    const once = snapshot(home);
    expect((await run(home, ["setup"])).text).toMatch(/already/i);
    expect(snapshot(home)).toEqual(once);
  });

  it("uninstall puts everything back exactly", async () => {
    const home = person();
    const before = snapshot(home);
    await run(home, ["setup"], "y");
    await run(home, ["uninstall"]);
    expect(snapshot(home)).toEqual(before);
  });

  it("uninstall keeps what was changed since and takes out only its own entries", async () => {
    const home = person();
    await run(home, ["setup"], "y");
    for (const [name, key] of [
      [".claude/settings.json", "theme"],
      [".claude.json", "later"],
    ]) {
      const now = read(home, name as string) as string;
      fs.writeFileSync(
        path.join(home, name as string),
        now.replace("{", `{"${key as string}": 1,`),
      );
    }
    fs.appendFileSync(path.join(home, ".codex/config.toml"), "\n[later]\nx = 1\n");
    await run(home, ["uninstall"]);
    const settings = JSON.parse(read(home, ".claude/settings.json") as string);
    expect(settings.theme).toBe(1);
    expect(settings.hooks).toEqual(JSON.parse(SETTINGS).hooks);
    expect(JSON.parse(read(home, ".claude.json") as string)).toEqual({
      later: 1,
      ...JSON.parse(CLAUDE_JSON),
    });
    expect(read(home, ".codex/config.toml")).toBe(`${CODEX_TOML}\n[later]\nx = 1\n`);
  });

  it.each([
    [".claude/settings.json", "{ // a comment\n}"],
    [".claude.json", "{"],
    [".codex/config.toml", 'mcp_servers = { figma = { command = "f" } }\n'],
  ])("changes nothing at all when %s cannot be added to", async (name, text) => {
    const home = person({ ...FILES, [name]: text });
    const before = snapshot(home);
    const done = await run(home, ["setup"], "y");
    expect(done.code).not.toBe(0);
    expect(done.text).toContain(path.join(home, name));
    expect(snapshot(home)).toEqual(before);
  });

  it("writes through a link, leaving the link", async () => {
    const home = person();
    const real = path.join(home, "dotfiles.json");
    fs.renameSync(path.join(home, ".claude/settings.json"), real);
    fs.symlinkSync(real, path.join(home, ".claude/settings.json"));
    await run(home, ["setup"], "y");
    expect(fs.lstatSync(path.join(home, ".claude/settings.json")).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(real, "utf8")).toContain("session-start");
  });
});
