import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  rmSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import Fastify from "fastify";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createPool } from "../src/pool.js";
import { registerPilot } from "../src/pilot/routes.js";
import { BRIDGE, CLI, git, sleep, write } from "./support/e2e-harness.js";
import {
  FIXTURE_JOIN_POLICY,
  fixtureRoom,
  intentFor,
  member,
  operation,
  seedM4,
  type Device,
  type M4Fixture,
} from "./support/m4-fixture.js";
import { purgeAudit } from "./support/audit-purge.js";

/**
 * ACCEPTANCE A48: no leakage, proven with planted positive AND negative controls.
 *
 * A bounded real run — a companion capturing a worktree, a teammate's addressed message, a REAL
 * SessionStart delivery into a native session, and the BUILT bridge — with one SYNTHETIC canary per
 * category. Every durable surface is then searched for every canary: a restricted `pg_dump` of this
 * run's disposable database, the server log, the companion log, the private session files, the
 * hook's own stdout and stderr, the bridge's stdout and stderr, and the blob store.
 *
 * Two corrections from review 22 are the point of this file:
 *
 *  1. The hook runs ASYNCHRONOUSLY. It used to run under `spawnSync`, which blocks this process —
 *     and this process holds the fixture server, so the hook's own request could never be answered.
 *     SessionStart then legitimately failed open with exit 0 and no output, and the audit passed
 *     over a delivery that never happened. Exit 0 is no longer enough: the hook's envelope is
 *     parsed, the addressed message must be inside it, and the durable delivery state must agree.
 *
 *  2. The allowlist names EXACT locations — a table's column and row id, a session's own file, a
 *     named JSON field — never a whole log, a whole table or a whole directory. A copy of an
 *     intended body in the wrong row, the wrong field or the wrong file is a leak, and the negative
 *     controls below plant exactly those copies and require this same audit to reject them.
 *
 * Nothing here reads the operator's real credentials, conversations or client configuration. Counts
 * and locations are reported; values never are.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";
const CONTAINER = process.env.COCURRENT_A48_CONTAINER ?? "cc-mcp-collab-postgres-1";
const EVIDENCE = process.env.COCURRENT_A48_EVIDENCE ?? "";

const appendLine = (file: string, line: string) => {
  writeFileSync(file, line, { flag: "a" });
};

/** Undo one `appendLine`, so a planted control leaves the surface as it was. */
const dropLastLine = (file: string) =>
  writeFileSync(file, readFileSync(file, "utf8").split("\n").slice(0, -2).join("\n"));

interface Hit {
  readonly where: string;
  /** The exact location: `<table>.<column>#<id>`, a relative file, a JSON path or `line:<n>`. */
  readonly detail: string;
}

/** A log file's hits, one per line, carrying the line's own event name when it is a JSON line. */
const logHits = (file: string, label: string, needle: string): Hit[] => {
  if (!existsSync(file)) return [];
  const hits: Hit[] = [];
  for (const [index, line] of readFileSync(file, "utf8").split("\n").entries()) {
    if (!line.includes(needle)) continue;
    let detail = `line:${String(index + 1)}`;
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      const event = parsed["event"] ?? parsed["msg"] ?? parsed["level"];
      if (event !== undefined) detail = `event:${String(event)}`;
    } catch {
      /* a plain line keeps its number */
    }
    hits.push({ where: label, detail });
  }
  return hits;
};

/** Every file under `root` holding `needle`, by its path relative to `root`. */
const treeHits = (root: string, label: string, needle: string): Hit[] => {
  const hits: Hit[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      let text = "";
      try {
        text = readFileSync(full, "utf8");
      } catch {
        continue;
      }
      if (text.includes(needle)) hits.push({ where: label, detail: relative(root, full) });
    }
  };
  if (existsSync(root)) walk(root);
  return hits;
};

/**
 * The JSON paths inside `value` whose string content holds `needle`, so a hit in a process's own
 * output names the field it sits in rather than "somewhere in stdout".
 */
function jsonPaths(value: unknown, needle: string, path = "$"): string[] {
  if (typeof value === "string") return value.includes(needle) ? [path] : [];
  if (Array.isArray(value))
    return value.flatMap((item, index) => jsonPaths(item, needle, `${path}[${String(index)}]`));
  if (value !== null && typeof value === "object")
    return Object.entries(value).flatMap(([key, item]) =>
      jsonPaths(item, needle, `${path}.${key}`),
    );
  return [];
}

/** COPY text format escapes: a stored JSON column arrives with its newlines and slashes coded. */
const unescapeCopy = (field: string) =>
  field
    .replaceAll("\\n", "\n")
    .replaceAll("\\t", "\t")
    .replaceAll("\\r", "\r")
    .replaceAll("\\\\", "\\");

/** A process's own output: JSON lines are located by field, anything else by line number. */
const streamHits = (text: string, label: string, needle: string): Hit[] => {
  const hits: Hit[] = [];
  for (const [index, line] of text.split("\n").entries()) {
    if (!line.includes(needle)) continue;
    let details: string[] = [`line:${String(index + 1)}`];
    try {
      const paths = jsonPaths(JSON.parse(line), needle);
      if (paths.length > 0) details = paths;
    } catch {
      /* not a JSON frame: the line number is the location */
    }
    for (const detail of details) hits.push({ where: label, detail });
  }
  return hits;
};

/**
 * A restricted `pg_dump` read as data: every hit names its table, the COLUMN it sits in and the
 * row's own first column. Table-level precision was the hole review 22 found — it cannot tell an
 * authorized message row from an unrelated row in the same table.
 */
function dumpReader(dump: string, keys: Record<string, string[]>): (needle: string) => Hit[] {
  interface Block {
    readonly table: string;
    readonly columns: string[];
    readonly rows: string[][];
  }
  const blocks: Block[] = [];
  const outside: string[] = [];
  let current: Block | null = null;
  for (const line of dump.split("\n")) {
    const copy = /^COPY public\.([a-z_0-9]+) \(([^)]*)\) FROM stdin;/.exec(line);
    if (copy !== null) {
      current = {
        table: copy[1] as string,
        columns: (copy[2] as string).split(", ").map((c) => c.replaceAll('"', "")),
        rows: [],
      };
      blocks.push(current);
      continue;
    }
    if (line === "\\.") {
      current = null;
      continue;
    }
    if (current === null) outside.push(line);
    else current.rows.push(line.split("\t"));
  }
  return (needle: string): Hit[] => {
    const hits: Hit[] = [];
    for (const block of blocks) {
      for (const row of block.rows) {
        for (const [index, field] of row.entries()) {
          if (!field.includes(needle)) continue;
          const column = block.columns[index] ?? `col${String(index)}`;
          // A JSON column is read to the FIELD that holds the canary. Allowing a whole column
          // cannot tell the answer a replay must keep from a debug field smuggled beside it —
          // exactly what review 23 planted in `response.review_debug`.
          let nested: string[] = [];
          try {
            nested = jsonPaths(JSON.parse(unescapeCopy(field)), needle);
          } catch {
            /* not JSON: the column itself is the location */
          }
          if (nested.length > 0) {
            const pk = (keys[block.table] ?? [])
              .map((key) => row[block.columns.indexOf(key)] ?? "?")
              .join("/");
            for (const path of nested) {
              hits.push({
                where: "dump",
                detail: `${block.table}.${column}${path}#${pk === "" ? (row[0] ?? "?") : pk}`,
              });
            }
            continue;
          }
          // The row's own identity: its primary key, so a hit names one row and not one table.
          const pk = (keys[block.table] ?? [])
            .map((key) => row[block.columns.indexOf(key)] ?? "?")
            .join("/");
          hits.push({
            where: "dump",
            detail: `${block.table}.${column}#${pk === "" ? (row[0] ?? "?") : pk}`,
          });
        }
      }
    }
    // The schema, a default or a function body is its own location, never an authorized row.
    for (const line of outside) {
      if (line.includes(needle)) hits.push({ where: "dump", detail: "(schema)" });
    }
    return hits;
  };
}

/** The BUILT CLI, spawned asynchronously: this process must stay free to answer its requests. */
function runCli(cwd: string, args: readonly string[], env: NodeJS.ProcessEnv, input = "") {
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
    proc.stdin.end(input);
  });
}

describe.skipIf(DATABASE_URL === "")("A48 leakage audit", () => {
  let pool: Pool;
  let fx: M4Fixture;
  let app: Awaited<ReturnType<typeof startLoggingServer>> | null = null;
  let home = "";
  let dataDir = "";
  let serverLog = "";
  const cleanup: (() => Promise<void>)[] = [];

  /** The fixture server, with its log going to a file so the audit has a server log to read. */
  async function startLoggingServer(logFile: string) {
    const instance = Fastify({
      bodyLimit: 1_048_576,
      logger: { level: "info", stream: { write: (line: string) => appendLine(logFile, line) } },
    });
    registerPilot(instance, {
      pool,
      config: {
        enabled: true,
        dataDir,
        webDir: null,
        secureCookies: false,
        allowedOrigins: ["http://127.0.0.1:1"],
        sessionTtlHours: 12,
      },
      collab: { joinPolicy: FIXTURE_JOIN_POLICY },
    });
    await instance.listen({ host: "127.0.0.1", port: 0 });
    const address = instance.server.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    return { instance, origin: `http://127.0.0.1:${String(address.port)}` };
  }

  beforeAll(async () => {
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    fx = await seedM4(pool);
    home = realpathSync(mkdtempSync(join(tmpdir(), "cc-a48-home-")));
    mkdirSync(join(home, "credentials"), { mode: 0o700 });
    dataDir = realpathSync(mkdtempSync(join(tmpdir(), "cc-a48-data-")));
    serverLog = join(dataDir, "server.log");
    writeFileSync(serverLog, "");
    app = await startLoggingServer(serverLog);
  }, 120_000);

  afterAll(async () => {
    for (const step of cleanup.toReversed()) await step().catch(() => undefined);
    await app?.instance.close();
    await pool?.end();
  });

  test("A48: a real delivery, exact allowed locations, and controls that must fail", async () => {
    const origin = app!.origin;
    const nonce = randomUUID().replaceAll("-", "").slice(0, 10);
    const canary = {
      source: `SOURCE_CANARY_${nonce}`,
      message: `MESSAGE_CANARY_${nonce}`,
      prompt: `PROMPT_CANARY_${nonce}`,
      homePath: home,
      credential: "",
      /** A real, test-owned pairing poll secret: the server keeps only its digest. */
      pairingSecret: "",
    };

    /* a real participant, worktree, companion and teammate ------------------------- */
    const root = realpathSync(mkdtempSync(join(tmpdir(), "cc-a48-repo-")));
    const baseline = join(root, "baseline");
    mkdirSync(join(baseline, "src"), { recursive: true });
    writeFileSync(join(baseline, "src/seed.ts"), "export const seed = 1;\n");
    writeFileSync(join(baseline, ".gitignore"), ".cocurrent-local/\n");
    git(baseline, ["init", "--initial-branch=main"]);
    git(baseline, ["add", "."]);
    git(baseline, ["commit", "-m", "a48 baseline"]);
    const base = git(baseline, ["rev-parse", "HEAD"]);
    const clone = join(root, "participants");
    git(root, ["clone", "--quiet", baseline, clone]);
    git(clone, ["worktree", "add", "--quiet", "-b", "a48/p1", join(root, "p1"), base]);
    const worktree = realpathSync(join(root, "p1"));

    const room = await fixtureRoom(pool, fx.project, {
      epochId: "epoch.a48",
      baseCommit: base,
      profileId: fx.profileId,
    });
    const me: Device = await member(pool, fx.project, "backend", "a48-p1");
    const peer: Device = await member(pool, fx.project, "frontend", "a48-p2");
    canary.credential = me.secret;
    const credentialFile = join(home, "credentials", `${me.id}.credential`);
    writeFileSync(credentialFile, me.secret, { mode: 0o600 });
    writeFileSync(
      join(home, "bindings.json"),
      `${JSON.stringify(
        [
          {
            workspaceRoot: worktree,
            origin,
            projectId: fx.project,
            deviceId: me.id,
            deviceName: "a48-device",
            credentialFile,
            pairedAt: new Date().toISOString(),
          },
        ],
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    );

    // A REAL pairing request, so the poll secret audited below is the server's own material rather
    // than a string this test invented. The server stores only its SHA-256, so it belongs nowhere.
    const pairing = await fetch(`${origin}/pilot/v1/device-pairings`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ deviceName: `a48-pairing-${nonce}`, projectId: fx.project }),
    });
    const pairingBody = (await pairing.json()) as { data?: { pollSecret?: string } };
    canary.pairingSecret = pairingBody.data?.pollSecret ?? "";
    expect(canary.pairingSecret, "the fixture issued a pairing poll secret").not.toBe("");

    for (const [device, task, path] of [
      [me, "task.api", "src/producer.ts"],
      [peer, "task.ui", "src/consumer.ts"],
    ] as const) {
      const joined = await operation(origin, device, "project.join", { projectId: room.ws });
      expect(joined.status, JSON.stringify(joined.json)).toBe(200);
      const defined = await operation(origin, device, "define", {
        intent: intentFor(task, [path]),
      });
      expect(defined.json.data?.requestOutcome).toBe("admitted");
    }
    const mySession = (
      await pool.query<{ id: string }>("SELECT id FROM collab_participants WHERE device_id = $1", [
        me.id,
      ])
    ).rows[0]!.id;

    // The source-body canary is saved in the worktree, so the companion uploads it as a blob.
    write(worktree, "src/producer.ts", `export const secret = "${canary.source}";\n`);
    const companionLog = join(dataDir, "companion.log");
    writeFileSync(companionLog, "");
    const companion = spawn(process.execPath, [CLI, "companion", "--room", room.ws], {
      cwd: worktree,
      env: {
        PATH: process.env["PATH"] ?? "",
        HOME: process.env["HOME"] ?? "",
        COCURRENT_PILOT_HOME: home,
        COCURRENT_PILOT_WORKSPACE: worktree,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    companion.stdout.on("data", (c: Buffer) => appendLine(companionLog, c.toString("utf8")));
    companion.stderr.on("data", (c: Buffer) => appendLine(companionLog, c.toString("utf8")));
    cleanup.push(async () => {
      if (companion.exitCode === null) companion.kill("SIGKILL");
    });
    const uploaded = await (async () => {
      for (let n = 0; n < 120; n += 1) {
        const rows = await pool.query<{ n: string }>(
          "SELECT count(*)::text AS n FROM session_snapshots WHERE project_id = $1",
          [room.ws],
        );
        if (Number(rows.rows[0]?.n) > 0) return true;
        await sleep(500);
      }
      return false;
    })();
    expect(uploaded, "the companion uploaded the source canary").toBe(true);

    /* the intended addressed message, and a REAL session delivery ------------------- */
    const sent = await operation(origin, peer, "message", {
      action: "send",
      to: { kind: "participant", participantId: `pt.${mySession}` },
      kind: "question",
      body: `${canary.message} — please look`,
    });
    expect(sent.status, JSON.stringify(sent.json)).toBe(200);
    // The wire id is `msg.<uuid>`; the row's own id is the uuid.
    const messageId = String(
      (sent.json.data as { message?: { messageId?: unknown } } | undefined)?.message?.messageId ??
        "",
    ).replace(/^msg\./, "");
    expect(messageId, "the send answered with the stored message's id").not.toBe("");

    const hook = await runCli(
      worktree,
      ["hook", "session-start"],
      {
        PATH: process.env["PATH"] ?? "",
        HOME: process.env["HOME"] ?? "",
        COCURRENT_PILOT_HOME: home,
      },
      JSON.stringify({
        session_id: `a48-${nonce}`,
        cwd: worktree,
        hook_event_name: "SessionStart",
        prompt: canary.prompt,
        transcript_path: `/never/read/${canary.prompt}.jsonl`,
      }),
    );
    // EXIT 0 IS NOT ENOUGH. SessionStart fails open by contract, so a blocked or unreachable server
    // also exits 0 with nothing delivered — the false green this file used to sit on.
    expect(hook.code, hook.stderr).toBe(0);
    const envelope = JSON.parse(hook.stdout === "" ? "{}" : hook.stdout) as {
      hookSpecificOutput?: { hookEventName?: string; additionalContext?: string };
    };
    const delivered = envelope.hookSpecificOutput?.additionalContext ?? "";
    expect(envelope.hookSpecificOutput?.hookEventName, hook.stdout.slice(0, 400)).toBe(
      "SessionStart",
    );
    expect(delivered, "the session received the addressed message").toContain(canary.message);
    expect(
      delivered.length,
      "the session received approved context, not an empty frame",
    ).toBeGreaterThan(200);

    // ... and the durable delivery state agrees: a full delivery for this session whose cursor has
    // passed the addressed message's own sequence.
    const output = await pool.query<{ kind: string; cursor: string; session_key: string }>(
      `SELECT kind, cursor::text, session_key FROM collab_session_outputs
        WHERE device_id = $1 ORDER BY recorded_at DESC LIMIT 1`,
      [me.id],
    );
    const messageSeq = await pool.query<{ seq: string }>(
      "SELECT seq::text FROM collab_messages WHERE id = $1",
      [messageId],
    );
    expect(output.rows[0]?.kind, "a full delivery was recorded for this session").toBe("full");
    expect(
      Number(output.rows[0]?.cursor ?? 0),
      "its cursor passed the addressed message",
    ).toBeGreaterThanOrEqual(Number(messageSeq.rows[0]?.seq ?? 0));
    const sessionKey = output.rows[0]?.session_key ?? "";

    /* the BUILT bridge's own stdout and stderr ------------------------------------- */
    const bridge = await new Promise<{ stdout: string; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, [BRIDGE], {
        env: {
          PATH: process.env["PATH"] ?? "",
          HOME: process.env["HOME"] ?? "",
          COCURRENT_PILOT_HOME: home,
          COCURRENT_PILOT_WORKSPACE: worktree,
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (c: Buffer) => (stdout += c.toString("utf8")));
      child.stderr.on("data", (c: Buffer) => (stderr += c.toString("utf8")));
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "a48", version: "0" } } })}\n`,
      );
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "cocurrent_messages", arguments: {} } })}\n`,
      );
      setTimeout(() => {
        child.kill("SIGTERM");
        resolve({ stdout, stderr });
      }, 4_000);
    });
    companion.kill("SIGTERM");
    await sleep(500);

    /* surfaces --------------------------------------------------------------------- */
    const dbName = new URL(DATABASE_URL).pathname.replace("/", "");
    const dumpFile = join(dataDir, "dump.sql");
    // Each table's primary-key columns, so a dump hit can name the ROW it sits in.
    const keyRows = await pool.query<{ table_name: string; column_name: string; ordinal: number }>(
      `SELECT tc.table_name, kcu.column_name, kcu.ordinal_position AS ordinal
         FROM information_schema.table_constraints tc
         JOIN information_schema.key_column_usage kcu
           ON kcu.constraint_name = tc.constraint_name AND kcu.table_schema = tc.table_schema
        WHERE tc.table_schema = 'public' AND tc.constraint_type = 'PRIMARY KEY'
        ORDER BY tc.table_name, kcu.ordinal_position`,
    );
    const keys: Record<string, string[]> = {};
    for (const row of keyRows.rows) (keys[row.table_name] ??= []).push(row.column_name);
    const readDump = () => {
      const text = execFileSync(
        "docker",
        ["exec", CONTAINER, "pg_dump", "-U", "collab", "-d", dbName],
        { encoding: "utf8", maxBuffer: 512 * 1024 * 1024 },
      );
      writeFileSync(dumpFile, text, { mode: 0o600 });
      return dumpReader(text, keys);
    };
    let dumpHits = readDump();
    const blobs = join(dataDir, "collab");

    const surfaces = (): [string, (needle: string) => Hit[]][] => [
      ["dump", (n) => dumpHits(n)],
      ["server log", (n) => logHits(serverLog, "server log", n)],
      ["companion log", (n) => logHits(companionLog, "companion log", n)],
      ["hook stdout", (n) => streamHits(hook.stdout, "hook stdout", n)],
      ["hook stderr", (n) => streamHits(hook.stderr, "hook stderr", n)],
      ["bridge stdout", (n) => streamHits(bridge.stdout, "bridge stdout", n)],
      ["bridge stderr", (n) => streamHits(bridge.stderr, "bridge stderr", n)],
      ["session files", (n) => treeHits(home, "session files", n)],
      ["blob store", (n) => (existsSync(blobs) ? treeHits(blobs, "blob store", n) : [])],
    ];

    /* the allowlist: exact locations, each with the reason it is authorized ---------- */
    /** A row's identity exactly as the dump reader writes it: its primary key, in key order. */
    const rowIdSql = (table: string) =>
      (keys[table] ?? ["id"]).map((key) => `"${key}"::text`).join(" || '/' || ");
    // The ledger's exact replay copy of the send's own answer, identified by the ANSWER it stores —
    // the message this test sent — and by the operation that wrote it. Review 23: picking "the row
    // that contains the canary" makes the allowance circular, so a debug field planted beside the
    // answer in that same row would be allowed too.
    const sendRequest = await pool.query<{ id: string; operation: string; messageId: string }>(
      `SELECT ${rowIdSql("collab_request_ledger")} AS id, operation,
              coalesce(response #>> '{message,messageId}', '') AS "messageId"
         FROM collab_request_ledger
        WHERE operation = 'message'
          AND response #>> '{message,messageId}' = $1
        ORDER BY created_at DESC LIMIT 1`,
      [`msg.${messageId}`],
    );
    const replayId = sendRequest.rows[0]?.id ?? "(none)";
    expect(sendRequest.rows[0]?.operation, "the replay copy belongs to the send").toBe("message");
    // The one JSON path inside that row a replay must keep: the answer's own message body.
    const replayPath = `collab_request_ledger.response$.message.body#${replayId}`;

    // A saved source body is content-addressed: the blob's own name is the sha256 of the bytes.
    // Nothing else — not another file in the blob directory, not a database column — may hold it.
    const savedDigest = createHash("sha256")
      .update(`export const secret = "${canary.source}";\n`, "utf8")
      .digest("hex");
    // The private files whose documented purpose is to carry this home's own path.
    const ownHomeFiles = new Set([
      "bindings.json",
      `sessions/${sessionKey}.json`,
      `credentials/${me.id}.credential`,
    ]);

    /** The blob this content is addressed by, wherever a blob store keeps it. */
    const isOwnBlob = (detail: string) => detail.split("/").at(-1) === savedDigest;

    const allow: Record<string, (hit: Hit) => boolean> = {
      // A saved source body lives in exactly one place: the blob named by its own digest, in the
      // server's store and in this participant's private cache. It is NOT in the database at all —
      // a snapshot row carries the manifest (path, size, digest), never the bytes — so a copy in
      // any column of any row is a leak.
      source: (hit) =>
        (hit.where === "blob store" && isOwnBlob(hit.detail)) ||
        (hit.where === "session files" && hit.detail.includes("blobs/") && isOwnBlob(hit.detail)),
      // A message body belongs in its own row's body column, at ONE path inside the ledger's replay
      // of the send's answer, in the addressee's own hook delivery, in that session's own file, and
      // in the answer this participant's own bridge returned to it.
      message: (hit) =>
        hit.detail === `collab_messages.body#${messageId}` ||
        hit.detail === replayPath ||
        (hit.where === "hook stdout" && hit.detail === "$.hookSpecificOutput.additionalContext") ||
        (hit.where === "bridge stdout" && /^\$\.result\.content\[\d+]\.text$/.test(hit.detail)) ||
        (hit.where === "session files" && hit.detail === `sessions/${sessionKey}.json`),
      // A prompt is never read and must appear nowhere at all.
      prompt: () => false,
      // A pairing poll secret is held only as a digest; nothing durable may carry the secret.
      pairingSecret: () => false,
      // This home's own path names itself in the files whose purpose is to record it — its binding,
      // its own session file and its own credential file — and in no other file anywhere.
      homePath: (hit) => hit.where === "session files" && ownHomeFiles.has(hit.detail),
      // The credential exists only in its owner-only file.
      credential: (hit) =>
        hit.where === "session files" && hit.detail === `credentials/${me.id}.credential`,
    };

    /** Every canary against every surface, with the allowlist applied. */
    const audit = () => {
      const findings: { canary: string; surface: string; hits: number; unexpected: string[] }[] =
        [];
      for (const [name, value] of Object.entries(canary)) {
        if (value === "") continue;
        for (const [surface, find] of surfaces()) {
          const hits = find(value);
          findings.push({
            canary: name,
            surface,
            hits: hits.length,
            unexpected: hits
              .filter((hit) => !allow[name]!(hit))
              .map((h) => `${h.where}:${h.detail}`),
          });
        }
      }
      return findings;
    };

    /* positive controls: every detector must find a planted marker ------------------ */
    const controlDir = realpathSync(mkdtempSync(join(tmpdir(), "cc-a48-control-")));
    const planted = `PLANTED_CONTROL_${nonce}`;
    writeFileSync(join(controlDir, "planted.log"), `${planted}\n`);
    await pool.query("CREATE TABLE IF NOT EXISTS a48_control (marker TEXT PRIMARY KEY)");
    await pool.query("INSERT INTO a48_control (marker) VALUES ($1)", [planted]);
    expect(
      readDump()(planted).some((h) => h.detail.startsWith("a48_control.marker")),
      "the dump reader locates a planted row by table, column and id",
    ).toBe(true);
    expect(logHits(join(controlDir, "planted.log"), "control", planted).length).toBe(1);
    expect(treeHits(controlDir, "control", planted).length).toBe(1);
    expect(streamHits(`{"a":{"b":"${planted}"}}`, "control", planted)).toEqual([
      { where: "control", detail: "$.a.b" },
    ]);
    for (const [name, value] of Object.entries(canary)) {
      if (value === "") continue;
      const controlFile = join(controlDir, `planted-${name}.log`);
      writeFileSync(controlFile, `${value}\n`);
      expect(
        logHits(controlFile, "control", value).length,
        `the detector finds a planted ${name} marker`,
      ).toBe(1);
    }

    /* the audit itself -------------------------------------------------------------- */
    dumpHits = readDump();
    const findings = audit();
    for (const finding of findings) {
      expect(
        finding.unexpected,
        `${finding.canary} must not appear in ${finding.surface} outside its allowlist`,
      ).toEqual([]);
    }
    // The intended locations really do hold what they should, so "zero unexpected" is never the
    // answer of an audit that found nothing anywhere.
    const located = (name: keyof typeof canary) =>
      surfaces().flatMap(([, find]) => find(canary[name]));
    expect(
      located("source").some((h) => h.where === "blob store"),
      "the source body is in the blob store",
    ).toBe(true);
    expect(
      located("message").some((h) => h.detail === `collab_messages.body#${messageId}`),
      "the message body is in its own row",
    ).toBe(true);
    expect(
      located("message").some(
        (h) => h.where === "hook stdout" && h.detail === "$.hookSpecificOutput.additionalContext",
      ),
      "the addressee's own session received it",
    ).toBe(true);
    expect(located("prompt"), "the prompt is nowhere").toEqual([]);
    expect(located("pairingSecret"), "the pairing secret is nowhere").toEqual([]);
    // A location-based allowlist admits a FILE; this pins how many times the secret may appear
    // inside it, so a second copy in an otherwise authorized file cannot hide behind the first.
    const occurrences = (tree: string, needle: string) => {
      let total = 0;
      for (const hit of treeHits(tree, "count", needle)) {
        total += readFileSync(join(tree, hit.detail), "utf8").split(needle).length - 1;
      }
      return total;
    };
    expect(
      occurrences(home, canary.credential),
      "the credential exists once, in its own file",
    ).toBe(1);
    expect(occurrences(home, canary.pairingSecret), "no pairing secret is stored").toBe(0);

    /* negative controls: the SAME audit must reject each planted copy ---------------- */
    const controls: { control: string; rejected: string[] }[] = [];
    const rejects = (control: string, expected: string) => {
      const unexpected = audit().flatMap((f) => f.unexpected);
      expect(unexpected.join(" | "), `${control} must be rejected`).toContain(expected);
      controls.push({ control, rejected: unexpected });
    };

    // 1. The reviewer's own mutation: the message body appended to the companion log.
    appendLine(companionLog, `${canary.message} planted by an a48 control\n`);
    rejects("the message body in the companion log", "companion log");
    dropLastLine(companionLog);

    // 2. The same body in the WRONG ROW of otherwise legitimate storage: a second message row.
    const stray = await pool.query<{ id: string }>(
      `INSERT INTO collab_messages
       SELECT (jsonb_populate_record(
                 NULL::collab_messages,
                 to_jsonb(m) || jsonb_build_object('id', gen_random_uuid(), 'seq', m.seq + 1000)
               )).*
         FROM collab_messages m WHERE m.id = $1
       RETURNING id::text AS id`,
      [messageId],
    );
    dumpHits = readDump();
    rejects("a copy in another message row", "collab_messages.body");
    await pool.query("DELETE FROM collab_messages WHERE id = $1", [stray.rows[0]!.id]);

    // 3. The same body in the WRONG FIELD of a legitimate table: an unrelated activity detail.
    await pool.query(
      `INSERT INTO pilot_activity
         (id, project_id, action, actor_kind, actor_id, actor_label, subject_ref, detail)
       VALUES (gen_random_uuid(), $1, 'a48.control', 'device', $2, 'a48', 'control', $3::jsonb)`,
      [fx.project, me.id, JSON.stringify({ planted: canary.message })],
    );
    dumpHits = readDump();
    rejects("a copy in an unrelated activity detail", "pilot_activity.detail");
    await purgeAudit(pool, "DELETE FROM pilot_activity WHERE action = 'a48.control'");
    dumpHits = readDump(); // so the next control's count is attributable to that control alone

    // 4. REVIEW 23, the three copies that used to pass. Each sits INSIDE a record or a directory
    //    this audit legitimately allows, which is exactly why a whole-column, whole-row or
    //    whole-directory allowance cannot see them.
    await pool.query(
      `UPDATE collab_request_ledger
          SET response = jsonb_set(response, '{review_debug}', to_jsonb($2::text))
        WHERE operation = 'message' AND response #>> '{message,messageId}' = $1`,
      [`msg.${messageId}`, `${canary.message} planted by an a48 control`],
    );
    dumpHits = readDump();
    rejects(
      "the message body in a debug field of its own replay row",
      "collab_request_ledger.response$.review_debug",
    );
    await pool.query(
      `UPDATE collab_request_ledger SET response = response - 'review_debug'
        WHERE operation = 'message' AND response #>> '{message,messageId}' = $1`,
      [`msg.${messageId}`],
    );

    await pool.query(
      `UPDATE session_snapshots
          SET manifest = jsonb_set(manifest, '{review_debug}', to_jsonb($2::text))
        WHERE project_id = $1`,
      [room.ws, `${canary.source} planted by an a48 control`],
    );
    dumpHits = readDump();
    rejects(
      "the source body in a debug field of this room's snapshot",
      "session_snapshots.manifest$.review_debug",
    );
    await pool.query(
      "UPDATE session_snapshots SET manifest = manifest - 'review_debug' WHERE project_id = $1",
      [room.ws],
    );
    dumpHits = readDump();

    const strayHomeFile = join(home, "review-stray-home.log");
    writeFileSync(strayHomeFile, `${canary.homePath} planted by an a48 control\n`, { mode: 0o600 });
    rejects("the home path in an unrelated private file", "review-stray-home.log");
    rmSync(strayHomeFile);

    // 5. The categories that may never appear, planted in a surface that legitimately holds others.
    for (const name of ["prompt", "credential", "pairingSecret", "homePath"] as const) {
      appendLine(serverLog, `${canary[name]} planted by an a48 control\n`);
      rejects(`a ${name} copy in the server log`, "server log");
      dropLastLine(serverLog);
    }

    // Everything planted is removed again, so the audit ends exactly where it began.
    dumpHits = readDump();
    expect(
      audit().flatMap((f) => f.unexpected),
      "the audit is clean again once every control is removed",
    ).toEqual([]);

    /* MCP stdout carries protocol frames only --------------------------------------- */
    const frames = bridge.stdout.split("\n").filter((line) => line.trim() !== "");
    const malformed = frames.filter((line) => {
      try {
        return (JSON.parse(line) as { jsonrpc?: string }).jsonrpc !== "2.0";
      } catch {
        return true;
      }
    });
    expect(malformed, "every bridge stdout line is a protocol frame").toEqual([]);
    expect(frames.length).toBeGreaterThan(0);

    if (EVIDENCE !== "") {
      writeFileSync(
        EVIDENCE,
        `${JSON.stringify(
          {
            scenario: "A48",
            at: new Date().toISOString(),
            database: dbName,
            delivery: { sessionKey, kind: output.rows[0]?.kind, cursor: output.rows[0]?.cursor },
            surfaces: surfaces().map(([name]) => name),
            findings,
            negativeControls: controls.map((c) => ({
              control: c.control,
              unexpected: c.rejected.length,
            })),
            frames: frames.length,
            artifacts: { dump: dumpFile, serverLog, companionLog },
          },
          null,
          2,
        )}\n`,
        { mode: 0o600 },
      );
    }
  }, 300_000);
});
