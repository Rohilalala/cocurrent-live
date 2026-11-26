/**
 * CR-07 / CC-007: the BUILT `doctor` reports installed files, hook discovery, hook activation and
 * session delivery as separate states, and never calls an install healthy from file presence.
 *
 * Retained evidence (docs/mcp-collaboration/STATE.md, "M8 A44 diagnosis"): Codex CLI 0.155.1,
 * started in a linked `git worktree add` worktree, reads project hooks from the MAIN worktree's
 * `.codex/hooks.json` and ignores the linked worktree's own; folder trust is not hook trust.
 *
 * Offline and fixture-owned: an unpaired temporary pilot home (so no server is contacted), a
 * temporary CODEX_HOME, local git repositories, and fake `codex`/`claude`/`docker` executables
 * first on PATH that only print a version (or fail). No native client runs here.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(HERE, "..", "dist", "pilot-cli.js");
const GIT_DIR = path.dirname(spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim());

let root = "";
let bin = "";
let codexHome = "";

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cc-007-doctor-")));
  bin = path.join(root, "bin");
  codexHome = path.join(root, "codex-home");
  fs.mkdirSync(bin);
  fs.mkdirSync(codexHome);
  // `docker info` fails fast: the docker row is not under test here.
  fake("docker", "", 1);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

/** A fake client executable that prints `text` for `--version` and exits `code`. */
function fake(name: string, text: string, code = 0): void {
  const file = path.join(bin, name);
  fs.writeFileSync(file, `#!/bin/sh\necho ${JSON.stringify(text)}\nexit ${String(code)}\n`);
  fs.chmodSync(file, 0o755);
}

const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
};

/** A standalone clone: its own repository with one commit. */
function standalone(name = "clone"): string {
  const dir = path.join(root, name);
  fs.mkdirSync(dir);
  git(dir, "init", "-q");
  git(dir, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "0");
  return dir;
}

/** A linked worktree of a standalone clone. Returns [main, linked]. */
function linked(): [string, string] {
  const main = standalone("main");
  const wt = path.join(root, "linked");
  git(main, "worktree", "add", "-q", "-b", "wt", wt);
  return [main, fs.realpathSync(wt)];
}

/**
 * Exactly what `install --client codex` writes, pointing at this build (the installer needs a
 * pairing). `hookArgs: ""` writes an install from before every Codex hook ended with `--client codex`.
 */
function installCodexFiles(workspace: string, hookArgs = " --client codex"): void {
  const runner = `${JSON.stringify(process.execPath)} ${JSON.stringify(CLI)}`;
  const hooks: Record<string, unknown> = {};
  for (const [event, sub, timeout] of [
    ["SessionStart", "session-start", 15],
    ["UserPromptSubmit", "user-prompt-submit", 20],
    ["PreToolUse", "pre-tool-use", 10],
  ] as const)
    hooks[event] = [
      { hooks: [{ type: "command", command: `${runner} hook ${sub}${hookArgs}`, timeout }] },
    ];
  fs.mkdirSync(path.join(workspace, ".codex"), { recursive: true });
  fs.writeFileSync(path.join(workspace, ".codex", "hooks.json"), JSON.stringify({ hooks }));
  fs.writeFileSync(
    path.join(workspace, ".codex", "config.toml"),
    [
      "[mcp_servers.cocurrent-pilot]",
      `command = ${JSON.stringify(process.execPath)}`,
      `args = [${JSON.stringify(path.join(path.dirname(CLI), "pilot-mcp-server.js"))}]`,
    ].join("\n"),
  );
}

function trust(workspace: string): void {
  fs.writeFileSync(
    path.join(codexHome, "config.toml"),
    `[projects.${JSON.stringify(workspace)}]\ntrust_level = "trusted"\n`,
  );
}

function doctor(workspace: string, client: "claude" | "codex") {
  const r = spawnSync(
    process.execPath,
    [CLI, "doctor", "--client", client, "--workspace", workspace],
    {
      cwd: workspace,
      encoding: "utf8",
      env: {
        PATH: `${bin}:${GIT_DIR}`,
        HOME: root,
        CODEX_HOME: codexHome,
        COCURRENT_PILOT_HOME: path.join(root, "pilot-home"),
      },
    },
  );
  return { code: r.status, stdout: r.stdout };
}

/** One row: `[HEALTH, detail + next step]`, the name matched whole. */
function row(name: string, stdout: string): [string, string] {
  const lines = stdout.split("\n");
  const at = lines.findIndex((l) => new RegExp(`^${name}\\s{3,}[A-Z]`).test(l));
  if (at === -1) return ["ABSENT", ""];
  const m = /^\S.*?\s{3,}([A-Z]+)\s+(.*)$/.exec(lines[at] as string);
  const next = lines[at + 1]?.includes("→") ? (lines[at + 1] as string) : "";
  return [m?.[1] ?? "", `${m?.[2] ?? ""} ${next}`];
}

describe("CR-07: doctor separates installed, discovered, active and delivered", () => {
  it("standalone clone, trusted, qualified Codex: files and discovery OK, activation unverified, delivery not proven", () => {
    fake("codex", "codex-cli 0.155.1");
    const ws = standalone();
    installCodexFiles(ws);
    trust(ws);
    const { stdout } = doctor(ws, "codex");
    expect(row("codex install", stdout)[0], stdout).toBe("OK");
    expect(row("codex client", stdout)[0], stdout).toBe("OK");
    expect(row("codex hooks discovery", stdout)[0], stdout).toBe("OK");
    expect(row("codex trust", stdout)[0], stdout).toBe("OK");
    const [active, activeDetail] = row("codex hooks active", stdout);
    expect(active, stdout).toBe("UNKNOWN");
    expect(activeDetail).toContain("unverified");
    expect(activeDetail).toContain("/hooks");
    const [delivery, deliveryDetail] = row("session delivery", stdout);
    expect(delivery, stdout).toBe("UNKNOWN");
    expect(deliveryDetail).toContain("not proven");
  });

  it("linked worktree: files present but NOT discoverable by Codex 0.155.1, with standalone-clone guidance", () => {
    fake("codex", "codex-cli 0.155.1");
    const [main, ws] = linked();
    installCodexFiles(ws);
    trust(ws);
    const { code, stdout } = doctor(ws, "codex");
    expect(row("codex install", stdout)[0], stdout).toBe("OK");
    const [discovery, detail] = row("codex hooks discovery", stdout);
    expect(discovery, stdout).toBe("MISSING");
    expect(detail).toContain("linked worktree");
    expect(detail).toContain(fs.realpathSync(main));
    expect(detail).toContain("standalone clone");
    expect(row("codex hooks active", stdout)[0], stdout).toBe("MISSING");
    expect(code).not.toBe(0);
  });

  it("a Codex install from before --client codex reads as outdated, never OK", () => {
    fake("codex", "codex-cli 0.155.1");
    const ws = standalone();
    installCodexFiles(ws, "");
    trust(ws);
    const { stdout } = doctor(ws, "codex");
    const [install, detail] = row("codex install", stdout);
    expect(install, stdout).toBe("MISSING");
    expect(detail).toContain("hooks outdated (rerun install --client codex)");
  });

  it("untrusted folder: trust MISSING and the hooks cannot be active", () => {
    fake("codex", "codex-cli 0.155.1");
    const ws = standalone();
    installCodexFiles(ws);
    const { stdout } = doctor(ws, "codex");
    expect(row("codex trust", stdout)[0], stdout).toBe("MISSING");
    expect(row("codex hooks active", stdout)[0], stdout).toBe("MISSING");
    expect(row("session delivery", stdout)[0], stdout).toBe("UNKNOWN");
  });

  it("an unqualified Codex version is reported as unqualified, never as discoverable", () => {
    fake("codex", "codex-cli 0.999.0");
    const ws = standalone();
    installCodexFiles(ws);
    trust(ws);
    const { stdout } = doctor(ws, "codex");
    const [client, detail] = row("codex client", stdout);
    expect(client, stdout).toBe("UNKNOWN");
    expect(detail).toContain("unqualified");
    expect(row("codex hooks discovery", stdout)[0], stdout).toBe("UNKNOWN");
  });

  it("no Codex on PATH: version unknown, discovery unknown", () => {
    const ws = standalone();
    installCodexFiles(ws);
    trust(ws);
    const { stdout } = doctor(ws, "codex");
    const [client, detail] = row("codex client", stdout);
    expect(client, stdout).toBe("UNKNOWN");
    expect(detail).toContain("unqualified");
    expect(row("codex hooks discovery", stdout)[0], stdout).toBe("UNKNOWN");
  });

  it("Claude Code: version qualification and activation reported honestly, delivery not proven", () => {
    fake("claude", "2.1.280 (Claude Code)");
    const ws = standalone();
    let { stdout } = doctor(ws, "claude");
    expect(row("claude client", stdout)[0], stdout).toBe("OK");
    expect(row("claude hooks active", stdout)[0], stdout).toBe("MISSING"); // nothing installed
    expect(row("session delivery", stdout)[0], stdout).toBe("UNKNOWN");
    fake("claude", "9.9.9 (Claude Code)");
    ({ stdout } = doctor(ws, "claude"));
    const [client, detail] = row("claude client", stdout);
    expect(client, stdout).toBe("UNKNOWN");
    expect(detail).toContain("unqualified");
  });

  it("install into a linked worktree warns that Codex will not run its hooks, and never promises delivery", () => {
    const [main, ws] = linked();
    const home = path.join(root, "pilot-home");
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(
      path.join(home, "bindings.json"),
      JSON.stringify([
        {
          workspaceRoot: ws,
          origin: "http://127.0.0.1:1",
          projectId: "p",
          credentialFile: path.join(home, "none"),
        },
      ]),
    );
    trust(ws);
    const r = spawnSync(
      process.execPath,
      [CLI, "install", "--client", "codex", "--workspace", ws],
      {
        encoding: "utf8",
        env: {
          PATH: `${bin}:${GIT_DIR}`,
          HOME: root,
          CODEX_HOME: codexHome,
          COCURRENT_PILOT_HOME: home,
        },
      },
    );
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("records this project as trusted");
    expect(r.stdout).toContain(`linked worktree of ${fs.realpathSync(main)}`);
    expect(r.stdout).toContain("standalone clone");
    expect(r.stdout).not.toMatch(/is delivered|session delivery, per native session/);
  });

  it("never claims delivery from files: no output line says delivery is proven or happening", () => {
    fake("codex", "codex-cli 0.155.1");
    const ws = standalone();
    installCodexFiles(ws);
    trust(ws);
    const { stdout } = doctor(ws, "codex");
    expect(stdout).not.toMatch(/delivery (is )?(proven|ok)|is delivered|delivering/i);
    expect(stdout).not.toMatch(/^session delivery\s+OK/m);
  });
});
