import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createPool } from "../src/pool.js";
import { registerPilot } from "../src/pilot/routes.js";
import { BRIDGE, CLI } from "./support/e2e-harness.js";
import {
  FIXTURE_JOIN_POLICY,
  member,
  seedM4,
  type Device,
  type M4Fixture,
} from "./support/m4-fixture.js";

/**
 * ACCEPTANCE A47 (doctor half), review 22 finding 1: `doctor` must be READ-ONLY.
 *
 * At `bff40d4` doctor asked `GET /pilot/v1/context/current` for its server check. That route is a
 * delivery: it inserts `pilot_context_deliveries` and records `context.delivered` activity. Two
 * doctor runs manufactured one delivery row and two activity rows.
 *
 * This regression drives the BUILT CLI against a real fixture server and a disposable database and
 * compares, around every invocation, a digest of EVERY table in the schema plus a content-and-mode
 * inventory of the workspace and the private pilot home. One difference is expected and asserted
 * explicitly rather than ignored: `pilot_devices.last_seen_at`, which the device authenticator
 * writes for an authenticated request on any route, at most once a minute (CC-035). Nothing else
 * may move.
 *
 * The fixture server runs in this process; the CLI is spawned ASYNCHRONOUSLY, so the event loop is
 * free to answer it (a `spawnSync` here would deadlock and the CLI would report the server as
 * unreachable — the very false green this review round found in A48).
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";

interface DbState {
  /** `<table> → "<rows> rows <digest>"`, over every base table in the schema. */
  readonly tables: Record<string, string>;
  /** Every device row with the authenticator's own `last_seen_at` removed. */
  readonly devicesExceptLastSeen: string;
}

/** Every base table's row count and a digest of its rows: an insert, delete or update all show. */
async function databaseState(pool: Pool): Promise<DbState> {
  const names = await pool.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
      ORDER BY table_name`,
  );
  const tables: Record<string, string> = {};
  for (const { table_name: name } of names.rows) {
    const digest = await pool.query<{ n: string; digest: string }>(
      `SELECT count(*)::text AS n,
              coalesce(md5(string_agg(row_text, '|' ORDER BY row_text)), '-') AS digest
         FROM (SELECT to_jsonb(t)::text AS row_text FROM "${name}" t) s`,
    );
    const row = digest.rows[0];
    tables[name] = `${row?.n ?? "?"} rows ${row?.digest ?? "?"}`;
  }
  const devices = await pool.query<{ digest: string }>(
    `SELECT coalesce(md5(string_agg(row_text, '|' ORDER BY row_text)), '-') AS digest
       FROM (SELECT ((to_jsonb(t) - 'last_seen_at')::text) AS row_text FROM pilot_devices t) s`,
  );
  return { tables, devicesExceptLastSeen: devices.rows[0]?.digest ?? "?" };
}

/** The tables whose rows differ between two states. */
const movedTables = (before: DbState, after: DbState): string[] =>
  Object.keys(after.tables)
    .filter((name) => before.tables[name] !== after.tables[name])
    .toSorted();

/** Row counts only, so an insert or delete is named even where a digest would also move. */
const countsOf = (state: DbState): Record<string, string> =>
  Object.fromEntries(Object.entries(state.tables).map(([k, v]) => [k, v.split(" ")[0] ?? "?"]));

/** Every file under `dir` as `mode:sha256`, so a rewrite with the same length still shows. */
function inventory(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const full = join(entry.parentPath, entry.name);
    const stat = statSync(full);
    const sha = createHash("sha256").update(readFileSync(full)).digest("hex");
    out[relative(dir, full)] = `${(stat.mode & 0o777).toString(8)}:${sha}`;
  }
  return out;
}

/** The BUILT CLI, spawned asynchronously so the in-process server can answer it. */
function runCli(cwd: string, args: readonly string[], env: NodeJS.ProcessEnv) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const proc = spawn(process.execPath, [CLI, ...args], { cwd, env, stdio: "pipe" });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    proc.stdout.on("data", (c: Buffer) => out.push(c));
    proc.stderr.on("data", (c: Buffer) => err.push(c));
    proc.on("close", (code) =>
      resolve({
        code,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      }),
    );
    proc.stdin.end("");
  });
}

/**
 * One doctor line's health, e.g. `health("server", stdout) === "OK"`. The name is matched whole,
 * so `room` never reads `room setup`'s line.
 */
/** A hook command that names this build's real CLI but runs it with an unusable interpreter. */
const hookCommand = (sub: string) => `"/usr/bin/false" ${JSON.stringify(CLI)} hook ${sub}`;

/** Every expected hook event, with a command built from `command(sub)`. */
const hooksOf = (command: (sub: string) => string) => ({
  hooks: Object.fromEntries(
    [
      ["SessionStart", "session-start"],
      ["UserPromptSubmit", "user-prompt-submit"],
      ["PreToolUse", "pre-tool-use"],
      ["SessionEnd", "session-end"],
    ].map(([event, sub]) => [
      event,
      [{ hooks: [{ type: "command", command: command(sub as string), timeout: 20 }] }],
    ]),
  ),
});

/** `hooks` as a Codex install writes them: every command ends with `--client codex`. */
const codexHooksJson = (hooks: unknown) =>
  `${JSON.stringify(hooks).replaceAll(/( hook [a-z-]+)"/g, '$1 --client codex"')}\n`;

/** Rewrite every registered hook command in both clients' hook files with `edit`. */
function editHookCommands(dir: string, edit: (command: string) => string): string[] {
  const edited: string[] = [];
  for (const file of [
    join(dir, ".claude", "settings.local.json"),
    join(dir, ".codex", "hooks.json"),
  ]) {
    const config = JSON.parse(readFileSync(file, "utf8")) as {
      hooks: Record<string, { hooks: { command: string }[] }[]>;
    };
    for (const entries of Object.values(config.hooks))
      for (const entry of entries)
        for (const hook of entry.hooks) {
          hook.command = edit(hook.command);
          edited.push(hook.command);
        }
    writeFileSync(file, `${JSON.stringify(config)}\n`);
  }
  return edited;
}

function health(name: string, stdout: string): string {
  const row = new RegExp(`^${name}\\s+(OK|MISSING|UNKNOWN)\\b`, "m").exec(stdout);
  return row?.[1] ?? "ABSENT";
}

/** What one named row says after its health word, so a reason is read from that row only. */
function detail(name: string, stdout: string): string {
  const row = new RegExp(`^${name}\\s+(?:OK|MISSING|UNKNOWN)\\s+(.*)$`, "m").exec(stdout);
  return row?.[1] ?? "ABSENT";
}

describe.skipIf(DATABASE_URL === "")("M8 (review 22, finding 1): doctor is read-only", () => {
  let pool: Pool;
  let app: FastifyInstance;
  let fx: M4Fixture;
  let device: Device;
  let origin = "";
  let home = "";
  let workspace = "";
  let credentialFile = "";

  const env = (): NodeJS.ProcessEnv => ({
    PATH: process.env["PATH"],
    HOME: process.env["HOME"],
    COCURRENT_PILOT_HOME: home,
  });

  /** Doctor, with the database and both directories inventoried around it. */
  async function doctorWith(args: readonly string[] = []) {
    const before = await databaseState(pool);
    const beforeWorkspace = inventory(workspace);
    const beforeHome = inventory(home);
    const result = await runCli(workspace, ["doctor", "--workspace", workspace, ...args], env());
    const after = await databaseState(pool);
    return {
      ...result,
      moved: movedTables(before, after),
      counts: { before: countsOf(before), after: countsOf(after) },
      devicesExceptLastSeen: {
        before: before.devicesExceptLastSeen,
        after: after.devicesExceptLastSeen,
      },
      workspace: { before: beforeWorkspace, after: inventory(workspace) },
      pilotHome: { before: beforeHome, after: inventory(home) },
    };
  }

  beforeAll(async () => {
    if (!existsSync(CLI)) throw new Error(`build the workspace first: ${CLI} is missing`);
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    fx = await seedM4(pool);
    app = Fastify({ bodyLimit: 1_048_576 });
    registerPilot(app, {
      pool,
      config: {
        enabled: true,
        dataDir: mkdtempSync(join(tmpdir(), "cc-m8-doctor-data-")),
        webDir: null,
        secureCookies: false,
        allowedOrigins: ["http://127.0.0.1:1"],
        sessionTtlHours: 12,
      },
      collab: { joinPolicy: FIXTURE_JOIN_POLICY },
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    origin = `http://127.0.0.1:${String(address.port)}`;

    home = realpathSync(mkdtempSync(join(tmpdir(), "cc-m8-doctor-home-")));
    mkdirSync(join(home, "credentials"), { recursive: true, mode: 0o700 });
    workspace = realpathSync(mkdtempSync(join(tmpdir(), "cc-m8-doctor-ws-")));
    device = await member(pool, fx.project, "implementer", "m8-doctor-device");
    credentialFile = join(home, "credentials", `${device.id}.credential`);
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });

  test("review 23: doctor states the one thing it does change", async () => {
    const run = await doctorWith();
    // The old line said "It changes nothing", which the assertions below prove is false: an
    // authenticated request stamps this device's own last-seen time.
    expect(run.stdout).not.toContain("It changes nothing");
    expect(run.stdout).toContain("last-seen");
    expect(run.stdout).toContain("HD-E");
  });

  test("an unpaired workspace is diagnosed without touching the database or any file", async () => {
    const run = await doctorWith();
    expect(run.code).not.toBe(0);
    expect(health("pairing", run.stdout)).toBe("MISSING");
    expect(health("credential", run.stdout)).toBe("UNKNOWN");
    expect(health("server", run.stdout)).toBe("UNKNOWN");
    // Nothing was contacted, so not even the authenticator's own timestamp may move.
    expect(run.moved).toEqual([]);
    expect(run.workspace.after).toEqual(run.workspace.before);
    expect(run.pilotHome.after).toEqual(run.pilotHome.before);
  });

  test("a paired doctor writes no application state, twice over", async () => {
    writeFileSync(credentialFile, device.secret, { mode: 0o600 });
    writeFileSync(
      join(home, "bindings.json"),
      JSON.stringify(
        [
          {
            workspaceRoot: workspace,
            origin,
            projectId: fx.project,
            deviceId: device.id,
            deviceName: "m8-doctor-device",
            credentialFile,
            pairedAt: new Date().toISOString(),
          },
        ],
        null,
        2,
      ),
      { mode: 0o600 },
    );

    for (const attempt of ["first", "second", "third"]) {
      const run = await doctorWith();
      expect(health("pairing", run.stdout), attempt).toBe("OK");
      expect(health("credential", run.stdout), attempt).toBe("OK");
      expect(health("server", run.stdout), attempt).toBe("OK");
      // The device is in no room; that is a diagnosis, never a repair.
      expect(health("room", run.stdout), attempt).toBe("MISSING");

      // THE FINDING: an authenticated read may update the authenticator's own last_seen_at and
      // nothing else. No delivery row, no activity row, no session, no cursor, no ledger entry.
      // (Within a minute of the last write it updates nothing at all.)
      expect(
        run.moved.filter((t) => t !== "pilot_device_records"),
        `${attempt}: tables that moved`,
      ).toEqual([]);
      expect(run.devicesExceptLastSeen.after, attempt).toBe(run.devicesExceptLastSeen.before);
      expect(run.counts.after, `${attempt}: row counts`).toEqual(run.counts.before);
      expect(run.workspace.after, attempt).toEqual(run.workspace.before);
      expect(run.pilotHome.after, attempt).toEqual(run.pilotHome.before);
    }

    // Named explicitly, because these are the rows the reviewer watched grow 0 → 1 → 2.
    const deliveries = await pool.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM pilot_context_deliveries WHERE device_id = $1",
      [device.id],
    );
    const activity = await pool.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM pilot_activity WHERE action = 'context.delivered' AND actor_id = $1",
      [device.id],
    );
    expect(deliveries.rows[0]?.n).toBe("0");
    expect(activity.rows[0]?.n).toBe("0");
  });

  test("an unusable credential is diagnosed and still writes nothing", async () => {
    writeFileSync(credentialFile, "not-a-credential", { mode: 0o600 });
    const run = await doctorWith();
    expect(run.code).not.toBe(0);
    expect(health("server", run.stdout)).toBe("MISSING");
    expect(health("room", run.stdout)).toBe("UNKNOWN");
    expect(health("companion", run.stdout)).toBe("UNKNOWN");
    // The credential never authenticated, so nothing at all may move.
    expect(run.moved).toEqual([]);
    expect(run.workspace.after).toEqual(run.workspace.before);
    expect(run.pilotHome.after).toEqual(run.pilotHome.before);
    expect(run.stdout).not.toContain(device.secret);
    expect(run.stderr).not.toContain(device.secret);
    writeFileSync(credentialFile, device.secret, { mode: 0o600 });
  });

  test("a malformed installation is not reported as installed", async () => {
    // Everything here is a decoy: an unrelated hook whose command merely CONTAINS the words this
    // connector's own command ends with, an `cocurrent-pilot` MCP key holding nothing usable, and
    // a skill file. A substring or key-presence check accepts all three.
    mkdirSync(join(workspace, ".claude", "skills", "co-current"), { recursive: true });
    writeFileSync(
      join(workspace, ".claude", "settings.local.json"),
      `${JSON.stringify(
        {
          hooks: {
            Notification: [
              { hooks: [{ type: "command", command: "echo hook session-start", timeout: 5 }] },
            ],
          },
        },
        null,
        2,
      )}\n`,
    );
    writeFileSync(
      join(workspace, ".mcp.json"),
      `${JSON.stringify({ mcpServers: { "cocurrent-pilot": "not an entry" } }, null, 2)}\n`,
    );
    writeFileSync(join(workspace, ".claude", "skills", "co-current", "SKILL.md"), "# decoy\n");
    mkdirSync(join(workspace, ".codex"), { recursive: true });
    writeFileSync(
      join(workspace, ".codex", "hooks.json"),
      `${JSON.stringify(
        {
          hooks: {
            SessionStart: [{ hooks: [{ type: "command", command: "true # hook session-start" }] }],
          },
        },
        null,
        2,
      )}\n`,
    );
    writeFileSync(
      join(workspace, ".codex", "config.toml"),
      '# a comment mentioning [mcp_servers.cocurrent-pilot]\n[mcp_servers.other]\ncommand = "true"\n',
    );

    const run = await doctorWith();
    expect(health("claude install", run.stdout)).toBe("MISSING");
    expect(health("codex install", run.stdout)).toBe("MISSING");
    // Only this device's own last_seen_at may move (at most once a minute, CC-035).
    expect(run.moved.filter((t) => t !== "pilot_device_records")).toEqual([]);
    expect(run.devicesExceptLastSeen.after).toBe(run.devicesExceptLastSeen.before);
  });

  test("review 23: a decoy that is shaped like an installation but cannot work is not OK", async () => {
    // The reviewer's exact reproduction. Every hook sits under the right event and its command ends
    // with this connector's subcommand, but it only `echo`es; the Claude MCP entry runs
    // /usr/bin/false and names a bridge that does not exist; the Codex table has an empty command
    // and mentions the bridge only in a COMMENT. A substring and suffix checker calls all of it OK.
    const hooks = {
      hooks: Object.fromEntries(
        [
          ["SessionStart", "session-start"],
          ["UserPromptSubmit", "user-prompt-submit"],
          ["PreToolUse", "pre-tool-use"],
          ["SessionEnd", "session-end"],
        ].map(([event, sub]) => [
          event,
          [{ hooks: [{ type: "command", command: `echo pilot-cli.js hook ${sub}`, timeout: 20 }] }],
        ]),
      ),
    };
    mkdirSync(join(workspace, ".claude", "skills", "co-current"), { recursive: true });
    writeFileSync(join(workspace, ".claude", "settings.local.json"), `${JSON.stringify(hooks)}\n`);
    writeFileSync(join(workspace, ".claude", "skills", "co-current", "SKILL.md"), "# decoy\n");
    writeFileSync(
      join(workspace, ".mcp.json"),
      `${JSON.stringify({
        mcpServers: {
          "cocurrent-pilot": {
            command: "/usr/bin/false",
            args: ["/does-not-exist/pilot-mcp-server.js"],
          },
        },
      })}\n`,
    );
    mkdirSync(join(workspace, ".codex"), { recursive: true });
    writeFileSync(join(workspace, ".codex", "hooks.json"), codexHooksJson(hooks));
    writeFileSync(
      join(workspace, ".codex", "config.toml"),
      '[mcp_servers.cocurrent-pilot]\ncommand = ""\n# pilot-mcp-server.js\n',
    );

    const run = await doctorWith();
    expect(health("claude install", run.stdout), run.stdout).toBe("MISSING");
    expect(health("codex install", run.stdout), run.stdout).toBe("MISSING");
    // Named rows, not the overall exit: the decoy's exit was already 1 for the missing pairing.
    for (const row of ["claude install", "codex install"]) {
      expect(detail(row, run.stdout), run.stdout).toMatch(/^hooks missing,/);
    }
    // Only this device's own last_seen_at may move (at most once a minute, CC-035).
    expect(run.moved.filter((t) => t !== "pilot_device_records")).toEqual([]);
  });

  /**
   * A fresh workspace, paired, with a REAL installation of both clients by this build. `restore`
   * puts the bindings file back.
   */
  async function installedWorkspace(): Promise<{ dir: string; restore: () => void }> {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "cc-m8-doctor-real-")));
    const entry = [
      {
        workspaceRoot: dir,
        origin,
        projectId: fx.project,
        deviceId: device.id,
        deviceName: "m8-doctor-device",
        credentialFile,
        pairedAt: new Date().toISOString(),
      },
    ];
    const bindingsFile = join(home, "bindings.json");
    const saved = readFileSync(bindingsFile, "utf8");
    writeFileSync(bindingsFile, JSON.stringify([...JSON.parse(saved), ...entry], null, 2), {
      mode: 0o600,
    });
    for (const client of ["claude", "codex"]) {
      const installed = await runCli(
        dir,
        ["install", "--client", client, "--workspace", dir],
        env(),
      );
      expect(installed.code, installed.stderr).toBe(0);
    }
    return { dir, restore: () => writeFileSync(bindingsFile, saved, { mode: 0o600 }) };
  }

  test("review 23: a real installation from this build stays OK for both clients", async () => {
    // The installer quotes both paths; this checkout's own path contains a space.
    const fresh = await installedWorkspace();
    const run = await runCli(fresh.dir, ["doctor", "--workspace", fresh.dir], env());
    expect(health("claude install", run.stdout), run.stdout).toBe("OK");
    expect(health("codex install", run.stdout), run.stdout).toBe("OK");
    fresh.restore();
  });

  test("review 24: an unsupported interpreter is not an installation", async () => {
    // The reviewer's schedule A: every hook and both MCP entries name THIS build's real CLI and
    // real bridge — but run them with /usr/bin/false, which exists, is executable, and will never
    // start a connector. An "is it a file?" check accepts all of it.
    const hooks = {
      hooks: Object.fromEntries(
        [
          ["SessionStart", "session-start"],
          ["UserPromptSubmit", "user-prompt-submit"],
          ["PreToolUse", "pre-tool-use"],
          ["SessionEnd", "session-end"],
        ].map(([event, sub]) => [
          event,
          [{ hooks: [{ type: "command", command: hookCommand(sub as string), timeout: 20 }] }],
        ]),
      ),
    };
    mkdirSync(join(workspace, ".claude", "skills", "co-current"), { recursive: true });
    writeFileSync(join(workspace, ".claude", "settings.local.json"), `${JSON.stringify(hooks)}\n`);
    writeFileSync(join(workspace, ".claude", "skills", "co-current", "SKILL.md"), "# decoy\n");
    writeFileSync(
      join(workspace, ".mcp.json"),
      `${JSON.stringify({
        mcpServers: { "cocurrent-pilot": { command: "/usr/bin/false", args: [BRIDGE] } },
      })}\n`,
    );
    mkdirSync(join(workspace, ".codex"), { recursive: true });
    writeFileSync(join(workspace, ".codex", "hooks.json"), codexHooksJson(hooks));
    writeFileSync(
      join(workspace, ".codex", "config.toml"),
      `[mcp_servers.cocurrent-pilot]\ncommand = "/usr/bin/false"\nargs = [${JSON.stringify(BRIDGE)}]\n`,
    );

    const run = await doctorWith();
    expect(health("claude install", run.stdout), run.stdout).toBe("MISSING");
    expect(health("codex install", run.stdout), run.stdout).toBe("MISSING");
  });

  test("review 24: a bridge path in an unrelated field is not an argument", async () => {
    // The reviewer's schedule B: genuine Node, correctly shaped hooks, and a Codex table with NO
    // `args` at all — the real bridge path appears only in an unrelated `review_debug` string.
    const runner = `${JSON.stringify(process.execPath)} ${JSON.stringify(CLI)}`;
    const hooks = {
      hooks: Object.fromEntries(
        [
          ["SessionStart", "session-start"],
          ["UserPromptSubmit", "user-prompt-submit"],
          ["PreToolUse", "pre-tool-use"],
          ["SessionEnd", "session-end"],
        ].map(([event, sub]) => [
          event,
          [{ hooks: [{ type: "command", command: `${runner} hook ${sub}`, timeout: 20 }] }],
        ]),
      ),
    };
    mkdirSync(join(workspace, ".codex"), { recursive: true });
    writeFileSync(join(workspace, ".codex", "hooks.json"), codexHooksJson(hooks));
    writeFileSync(
      join(workspace, ".codex", "config.toml"),
      `[mcp_servers.cocurrent-pilot]\ncommand = ${JSON.stringify(process.execPath)}\nreview_debug = ${JSON.stringify(BRIDGE)}\n`,
    );

    const run = await doctorWith(["--client", "codex"]);
    expect(health("codex install", run.stdout), run.stdout).toBe("MISSING");
    // The hooks themselves are genuine here, so the row must not fail for the wrong reason.
    expect(run.stdout).toContain("hooks ok");
  });

  test("review 25: an argument before the bridge is a different invocation", async () => {
    // Schedule A: genuine Node, this build's real bridge — but `args = ["--version", <bridge>]`,
    // which prints the Node version and exits without starting a bridge. A check that looks for
    // the bridge ANYWHERE in the arguments accepts it.
    const runner = `${JSON.stringify(process.execPath)} ${JSON.stringify(CLI)}`;
    const hooks = hooksOf((sub) => `${runner} hook ${sub}`);
    mkdirSync(join(workspace, ".claude", "skills", "co-current"), { recursive: true });
    writeFileSync(join(workspace, ".claude", "settings.local.json"), `${JSON.stringify(hooks)}\n`);
    writeFileSync(join(workspace, ".claude", "skills", "co-current", "SKILL.md"), "# decoy\n");
    writeFileSync(
      join(workspace, ".mcp.json"),
      `${JSON.stringify({
        mcpServers: {
          "cocurrent-pilot": { command: process.execPath, args: ["--version", BRIDGE] },
        },
      })}\n`,
    );
    mkdirSync(join(workspace, ".codex"), { recursive: true });
    writeFileSync(join(workspace, ".codex", "hooks.json"), codexHooksJson(hooks));
    writeFileSync(
      join(workspace, ".codex", "config.toml"),
      `[mcp_servers.cocurrent-pilot]\ncommand = ${JSON.stringify(process.execPath)}\nargs = ["--version", ${JSON.stringify(BRIDGE)}]\n`,
    );

    const run = await doctorWith();
    expect(health("claude install", run.stdout), run.stdout).toBe("MISSING");
    expect(health("codex install", run.stdout), run.stdout).toBe("MISSING");
    // The hooks are genuine: each row fails on its MCP entry, not for the wrong reason.
    for (const row of ["claude install", "codex install"]) {
      expect(detail(row, run.stdout), run.stdout).toMatch(/^hooks ok,/);
    }
  });

  test("review 25: an extra argument before `hook <sub>` is a different invocation", async () => {
    // Schedule B: genuine Node and CLI, but `bogus` sits before `hook <sub>`; running it exits 1
    // with usage. A check of argv[1] and the last two arguments accepts it.
    const runner = `${JSON.stringify(process.execPath)} ${JSON.stringify(CLI)}`;
    const hooks = hooksOf((sub) => `${runner} bogus hook ${sub}`);
    mkdirSync(join(workspace, ".claude", "skills", "co-current"), { recursive: true });
    writeFileSync(join(workspace, ".claude", "settings.local.json"), `${JSON.stringify(hooks)}\n`);
    writeFileSync(join(workspace, ".claude", "skills", "co-current", "SKILL.md"), "# decoy\n");
    writeFileSync(
      join(workspace, ".mcp.json"),
      `${JSON.stringify({
        mcpServers: { "cocurrent-pilot": { command: process.execPath, args: [BRIDGE] } },
      })}\n`,
    );
    mkdirSync(join(workspace, ".codex"), { recursive: true });
    writeFileSync(join(workspace, ".codex", "hooks.json"), codexHooksJson(hooks));
    writeFileSync(
      join(workspace, ".codex", "config.toml"),
      `[mcp_servers.cocurrent-pilot]\ncommand = ${JSON.stringify(process.execPath)}\nargs = [${JSON.stringify(BRIDGE)}]\n`,
    );

    const run = await doctorWith();
    expect(health("claude install", run.stdout), run.stdout).toBe("MISSING");
    expect(health("codex install", run.stdout), run.stdout).toBe("MISSING");
    // The MCP entries are genuine here: each row fails on its hooks.
    for (const row of ["claude install", "codex install"]) {
      expect(detail(row, run.stdout), run.stdout).toMatch(/^hooks missing,/);
    }
  });

  test("review 26: an unterminated quote in a hook command is not an installation", async () => {
    // The reviewer's schedule: a REAL installation by this build, MCP entries untouched, and ONE
    // unmatched double quote appended to every hook command. A shell refuses each one; a tokenizer
    // that returns what it had collected at end of input reads the four genuine arguments.
    const fresh = await installedWorkspace();
    const edited = editHookCommands(fresh.dir, (command) => `${command}"`);
    expect(edited.length, "Claude's four hooks and Codex's three").toBe(7);
    for (const command of edited) {
      // Syntax check only (`-n`): nothing configured is executed.
      const syntax = spawnSync("/bin/sh", ["-n", "-c", command], { encoding: "utf8" });
      expect(syntax.status, `${command}: ${syntax.stderr}`).toBe(2);
    }

    const run = await runCli(fresh.dir, ["doctor", "--workspace", fresh.dir], env());
    expect(health("claude install", run.stdout), run.stdout).toBe("MISSING");
    expect(health("codex install", run.stdout), run.stdout).toBe("MISSING");
    // The MCP entries are genuine: each row fails on its hooks.
    for (const row of ["claude install", "codex install"]) {
      expect(detail(row, run.stdout), run.stdout).toMatch(/^hooks missing,/);
    }
    fresh.restore();
  });

  test("review 26: an escape the shell keeps is not normalized away", async () => {
    // Found beside the unterminated quote: inside double quotes POSIX honours a backslash only
    // before `"`, `\\`, `$` or a backquote. `".../dist/\\pilot-cli.js"` therefore names a file that
    // does not exist, while a tokenizer that drops every backslash reads this build's own CLI.
    const fresh = await installedWorkspace();
    const script = `/${basename(CLI)}"`;
    const edited = editHookCommands(fresh.dir, (command) =>
      command.replace(script, `/\\${basename(CLI)}"`),
    );
    expect(edited.every((command) => command.includes(`/\\${basename(CLI)}`))).toBe(true);

    const run = await runCli(fresh.dir, ["doctor", "--workspace", fresh.dir], env());
    expect(health("claude install", run.stdout), run.stdout).toBe("MISSING");
    expect(health("codex install", run.stdout), run.stdout).toBe("MISSING");
    for (const row of ["claude install", "codex install"]) {
      expect(detail(row, run.stdout), run.stdout).toMatch(/^hooks missing,/);
    }
    fresh.restore();
  });

  test("review 23: malformed and null entries are diagnosed, not thrown", async () => {
    writeFileSync(join(workspace, ".claude", "settings.local.json"), "{ not json at all\n");
    writeFileSync(
      join(workspace, ".mcp.json"),
      `${JSON.stringify({ mcpServers: { "cocurrent-pilot": null } })}\n`,
    );
    writeFileSync(join(workspace, ".codex", "hooks.json"), `${JSON.stringify({ hooks: null })}\n`);
    writeFileSync(join(workspace, ".codex", "config.toml"), "[mcp_servers.cocurrent-pilot]\n");
    const run = await doctorWith();
    expect(run.stdout, run.stderr).toContain("claude install");
    expect(["MISSING", "UNKNOWN"]).toContain(health("claude install", run.stdout));
    expect(["MISSING", "UNKNOWN"]).toContain(health("codex install", run.stdout));
    expect(run.stderr).not.toMatch(/SyntaxError|TypeError|at Object\./);
  });
});
