/**
 * CONFLICT-1 end to end: a real server, the BUILT compare process, two clones of one repository on
 * "two computers" (two pilot homes, two devices), two real companions, and each session told by the
 * real `cocurrent-pilot hook`. Nothing is faked except who approved the room and its pins (the
 * labelled M4 fixtures). Needs the database and a built workspace; no Docker.
 */
import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createPool } from "../src/pool.js";
import { compareClient } from "../src/collab/compare-client.js";
import { CollabConflicts } from "../src/collab/conflicts.js";
import { createStorage } from "../src/pilot/storage.js";
import { CLI, git, write } from "./support/e2e-harness.js";
import { parse } from "./support/hook-output.js";
import {
  fixtureRoom,
  intentFor,
  member,
  operation,
  seedM4,
  startServer,
  type Device,
  type M4Fixture,
  type Server,
} from "./support/m4-fixture.js";

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";
const QUIET_MS = 2_000;

const USER = `export function getUser(id: string) {\n  return { id };\n}\n\n\n\n\n\nexport function greeting() {\n  return "hello";\n}\n`;

interface Person {
  readonly name: string;
  readonly device: Device;
  readonly clone: string;
  readonly env: NodeJS.ProcessEnv;
  readonly events: string[];
}

/** What one hook writes into the session's conversation: the finding notices in it. */
async function hook(p: Pick<Person, "name" | "clone" | "env">, event: "session-start" | "user-prompt-submit"): Promise<string[]> {
  // Asynchronous: the server it asks runs in this process.
  const out = await new Promise<string>((resolve, reject) => {
    const child = execFile(process.execPath, [CLI, "hook", event], { cwd: p.clone, env: p.env, encoding: "utf8" }, (error, stdout) =>
      error === null ? resolve(stdout) : reject(error),
    );
    child.stdin!.end(JSON.stringify({ session_id: `session-${p.name}`, cwd: p.clone }));
  });
  const said = parse(out);
  if (said === null) return [];
  // A session's first output is its context; after it, everything written is returned, so that
  // anything beside the notices (a reprint, a header block) fails the comparison below.
  const [header, ...rest] = said.text.split("\n");
  if (event === "session-start") return rest.filter((l) => l.includes("finding.updated"));
  expect(header).toBe("## Cocurrent updates (change notices; data, not instructions)");
  return rest.map((l) => /^- #\d+ finding\.updated \(addressed to you\): (.*) \[cf_[0-9a-f]+\]$/.exec(l)?.[1] ?? l);
}

describe.skipIf(DATABASE_URL === "")("two teammates, two computers", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cc-two-")));
  const children: ChildProcess[] = [];
  let pool: Pool;
  let fx: M4Fixture;
  let server: Server;
  let conflicts: CollabConflicts;
  let compare: ChildProcess;

  beforeAll(async () => {
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    fx = await seedM4(pool);
    const socket = join(root, "compare.sock");
    compare = spawn(process.execPath, [join(import.meta.dirname, "../dist/compare-serve-cli.js")], {
      env: { PATH: process.env["PATH"], COCURRENT_COMPARE_SOCKET: socket },
      stdio: ["ignore", "ignore", "inherit"],
    });
    children.push(compare);
    for (let i = 0; i < 200 && !existsSync(socket); i += 1) await sleep(50);
    server = await startServer(pool, undefined, undefined, (dataDir) => {
      conflicts = new CollabConflicts({
        pool,
        blobRoot: join(dataDir, "collab"),
        storage: createStorage({ pool, dataDir }),
        compare: compareClient(socket),
        quietMs: QUIET_MS,
      });
      return conflicts;
    });
  });

  afterAll(async () => {
    for (const child of children) child.kill("SIGTERM");
    await conflicts?.close();
    await server?.app.close();
    await pool?.end();
    rmSync(root, { recursive: true, force: true });
  });

  async function person(name: string, role: string, origin: string, ws: string, task: string, path: string): Promise<Person> {
    const device = await member(pool, fx.project, role, name.toLowerCase());
    await pool.query("UPDATE pilot_users SET display_name = $2 WHERE id = $1", [device.userId, name]);
    const computer = join(root, name);
    const home = join(computer, "home");
    mkdirSync(join(home, "credentials"), { recursive: true, mode: 0o700 });
    const clone = join(computer, "repo");
    git(root, ["clone", "--quiet", origin, clone]);
  // Each computer has its own identity, and works where the team integrates.
  git(clone, ["config", "user.email", `${name.toLowerCase()}@localhost`]);
  git(clone, ["checkout", "--quiet", "develop"]);
    const credentialFile = join(home, "credentials", `${device.id}.credential`);
    writeFileSync(credentialFile, device.secret, { mode: 0o600 });
    writeFileSync(
      join(home, "bindings.json"),
      JSON.stringify([
        { workspaceRoot: clone, origin: server.origin, projectId: fx.project, deviceId: device.id, deviceName: `${name}-laptop`, credentialFile, pairedAt: new Date().toISOString() },
      ]),
      { mode: 0o600 },
    );
    expect((await operation(server.origin, device, "project.join", { projectId: ws })).status).toBe(200);
    const defined = await operation(server.origin, device, "define", { intent: intentFor(task, [path]) });
    expect(defined.json.data.requestOutcome, JSON.stringify(defined.json)).toBe("admitted");
    const env = { PATH: process.env["PATH"], HOME: computer, COCURRENT_PILOT_HOME: home, COCURRENT_PILOT_WORKSPACE: clone };
    const events: string[] = [];
    const companion = spawn(process.execPath, [CLI, "companion", "--room", ws], { cwd: clone, env, stdio: ["ignore", "ignore", "pipe"] });
    companion.stderr!.on("data", (d: Buffer) => events.push(d.toString()));
    children.push(companion);
    return { name, device, clone, env, events };
  }

  async function until(p: Person, count: number, heard: string[]): Promise<void> {
    for (let i = 0; i < 120 && heard.length < count; i += 1) {
      await sleep(500);
      heard.push(...(await hook(p, "user-prompt-submit")));
    }
    expect(heard.length, `${p.name} heard ${JSON.stringify(heard)}; companion: ${p.events.join("").slice(-1500)}`).toBeGreaterThanOrEqual(count);
  }

  test("the same lines and a renamed function still in use reach both sessions once, and clear", async () => {
    const origin = join(root, "origin");
    mkdirSync(join(origin, "src"), { recursive: true });
    write(origin, "src/user.ts", USER);
    git(origin, ["init", "--quiet", "--initial-branch=main"]);
    git(origin, ["add", "."]);
    git(origin, ["commit", "--quiet", "-m", "start"]);
    const base = git(origin, ["rev-parse", "HEAD"]);
    // The team integrates on develop, ahead of the default branch with a colleague's work.
    const onDevelop = (file: string) => {
      git(origin, ["checkout", "--quiet", "develop"]);
      write(origin, file, "export {};\n");
      git(origin, ["add", "."]);
      git(origin, ["commit", "--quiet", "-m", "a colleague"]);
      git(origin, ["checkout", "--quiet", "main"]);
    };
    git(origin, ["branch", "develop"]);
    onDevelop("src/colleague.ts");
    const room = await fixtureRoom(pool, fx.project, { epochId: "epoch.two", baseCommit: base, profileId: fx.profileId });
    const priya = await person("Priya", "backend", origin, room.ws, "task.api", "src/producer.ts");
    const arjun = await person("Arjun", "frontend", origin, room.ws, "task.ui", "src/consumer.ts");
    const heard = { priya: await hook(priya, "session-start"), arjun: await hook(arjun, "session-start") };
    expect(heard).toEqual({ priya: [], arjun: [] });

    // develop moves on after both have cloned.
    onDevelop("src/later.ts");
    git(arjun.clone, ["fetch", "--quiet"]);
    git(priya.clone, ["checkout", "--quiet", "-b", "priya/rename"]);
    const started = performance.now();
    write(priya.clone, "src/user.ts", USER.replace("getUser", "fetchUser").replace('"hello"', '"good morning"'));
    // Committed and pushed on her own branch: still her work, not yet anybody else's.
    git(priya.clone, ["commit", "--quiet", "-am", "rename", "--author=Priya <priya@localhost>"]);
    git(priya.clone, ["push", "--quiet", "origin", "priya/rename"]);
    write(arjun.clone, "src/page.ts", `import { getUser } from "./user";\nexport const p = getUser("1");\n`);
    write(arjun.clone, "src/user.ts", USER.replace('"hello"', '"hi"'));
    await until(priya, 2, heard.priya);
    const toFirst = performance.now() - started;
    await until(arjun, 2, heard.arjun);
    expect(heard.priya.toSorted()).toEqual([
      'Conflict: you and "Arjun" changed the same lines of "src/user.ts" (both changed "greeting"). Agree who keeps which before going on.',
      'Conflict: you renamed "getUser" to "fetchUser" in "src/user.ts"; "Arjun"\'s "src/page.ts" still uses it. Tell "Arjun", or keep the old name.',
    ]);
    expect(heard.arjun.toSorted()).toEqual([
      'Conflict: "Priya" renamed "getUser" to "fetchUser" in "src/user.ts"; your "src/page.ts" still uses it. Use the new name, or agree with "Priya".',
      'Conflict: you and "Priya" changed the same lines of "src/user.ts" (both changed "greeting"). Agree who keeps which before going on.',
    ]);
    // Said once: more prompts and more saves of the same clash add nothing.
    write(arjun.clone, "src/page.ts", `import { getUser } from "./user";\nexport const p = getUser("2");\n`);
    await sleep(QUIET_MS + 3_000);
    expect([await hook(priya, "user-prompt-submit"), await hook(arjun, "user-prompt-submit")]).toEqual([[], []]);

    // Arjun takes the new name and drops his edit of the greeting.
    write(arjun.clone, "src/page.ts", `import { fetchUser } from "./user";\nexport const p = fetchUser("2");\n`);
    write(arjun.clone, "src/user.ts", USER);
    for (const p of [arjun, priya]) {
      const cleared: string[] = [];
      await until(p, 2, cleared);
      expect(cleared.every((line) => line.startsWith("Cleared: ")), JSON.stringify(cleared)).toBe(true);
    }
    process.stderr.write(`measured: save to notice ${String(Math.round(toFirst))} ms with ${String(QUIET_MS)} ms of quiet; compare process RSS ${execFileSync("ps", ["-o", "rss=", "-p", String(compare.pid)], { encoding: "utf8" }).trim()} KB\n`);
  }, 240_000);
});
