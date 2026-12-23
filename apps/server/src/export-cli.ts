/**
 * Operator export of one project's, company's or person's data (CC-021).
 *
 *   COCURRENT_DATABASE_URL=… COCURRENT_PILOT_DATA_DIR=/abs/dir \
 *     node apps/server/dist/export-cli.js (--project|--company|--person) <id> --out <new directory>
 *
 * Rows come from one read-only repeatable-read transaction, one JSON-lines file per table of
 * data-map.ts. `manifest.json` is written last: a directory without it is an incomplete export.
 * Exit 0 complete, 1 failed (no manifest) or a stored file missing or altered (manifest lists it),
 * 2 usage. The only write to the database is the audit record, and a person export makes none.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { userInfo } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { Pool, PoolClient } from "pg";
import {
  ACTIVITY,
  DATA_MAP,
  HIDDEN_UPLOAD,
  TENANT_HELD_BACK,
  UPLOADS,
  exportableColumn,
  type HeldBack,
} from "./data-map.js";
import { recordActivity } from "./pilot/routes.js";
import { createPool, rollback } from "./pool.js";

export interface ExportOptions {
  readonly kind: "project" | "company" | "person";
  readonly id: string;
  /** Must not exist yet; its parent must. */
  readonly out: string;
  /** COCURRENT_PILOT_DATA_DIR, for uploaded files and unreferenced room blobs. */
  readonly dataDir: string;
  /** Called after each table's rows are written. */
  readonly afterTable?: (table: string) => Promise<void> | void;
}

export interface ExportedFile {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface ExportProblem {
  readonly path: string;
  readonly problem: "missing" | "mismatch";
  readonly expectedSha256: string;
}

export interface ExportManifest {
  readonly format: "cocurrent-export/1";
  readonly exportId: string;
  readonly scope: { readonly kind: ExportOptions["kind"]; readonly id: string };
  readonly runBy: string;
  readonly snapshotAt: string;
  readonly finishedAt: string;
  /** False when a stored file was missing or did not match its recorded hash. */
  readonly complete: boolean;
  readonly rows: Readonly<Record<string, number>>;
  readonly notExported: readonly string[];
  readonly leftOutColumns: Readonly<Record<string, readonly string[]>>;
  /** Rows per table with something a PM cannot read held back (data-map.ts). */
  readonly heldBack: Readonly<Record<string, number>>;
  readonly uploadsListedOnly: number;
  readonly files: readonly ExportedFile[];
  readonly problems: readonly ExportProblem[];
  /** Projects whose activity log records this export. Zero: the database holds no record. */
  readonly auditRecords: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NOBODY = "00000000-0000-0000-0000-000000000000";
/** Rows per fetch: a manifest or a stored response can be a megabyte. */
const PAGE = 50;
const SHA256 = /^[a-f0-9]{64}$/;

/** The id sets data-map.ts filters name. `id` is a checked UUID, so it is written in as text. */
function idSets(kind: ExportOptions["kind"], id: string): string {
  const own = `'${id}'::uuid`;
  const none = "SELECT NULL::uuid AS id WHERE false";
  const person = kind === "person";
  const sets: readonly (readonly [string, string])[] = [
    ["x_own_users", person ? `SELECT ${own} AS id` : none],
    [
      "x_orgs",
      kind === "company"
        ? `SELECT ${own} AS id`
        : person
          ? `SELECT organization_id AS id FROM pilot_company_members WHERE user_id = ${own}`
          : none,
    ],
    [
      "x_projects",
      kind === "project"
        ? `SELECT ${own} AS id`
        : person
          ? // What the person can see: current memberships, not removed ones.
            `SELECT project_id AS id FROM pilot_memberships WHERE user_id = ${own}`
          : `SELECT id FROM pilot_projects WHERE organization_id = ${own}`,
    ],
    [
      "x_rooms",
      `SELECT id, project_id AS ws FROM collab_rooms
        WHERE pilot_project_id IN (SELECT id FROM x_projects)`,
    ],
    [
      "x_participants",
      person
        ? `SELECT p.id FROM collab_participants p JOIN pilot_membership_records m ON m.id = p.member_id
            WHERE m.user_id = ${own} AND m.project_id IN (SELECT id FROM x_projects)`
        : "SELECT id FROM collab_participants WHERE room_id IN (SELECT id FROM x_rooms)",
    ],
    [
      "x_devices",
      `SELECT id FROM pilot_devices WHERE project_id IN (SELECT id FROM x_projects)
        ${person ? `AND user_id = ${own}` : ""}`,
    ],
    ["x_sessions", `SELECT id FROM pilot_sessions WHERE user_id IN (SELECT id FROM x_own_users)`],
    [
      "x_users",
      person
        ? "SELECT id FROM x_own_users"
        : `SELECT user_id AS id FROM pilot_membership_records
             WHERE project_id IN (SELECT id FROM x_projects)
           UNION SELECT user_id FROM pilot_company_members
             WHERE organization_id IN (SELECT id FROM x_orgs)`,
    ],
    [
      "x_scopes",
      `SELECT id FROM x_orgs UNION SELECT id FROM x_projects UNION SELECT id FROM x_own_users
       ${person ? "" : "UNION SELECT id FROM pilot_teams WHERE organization_id IN (SELECT id FROM x_orgs)"}`,
    ],
  ];
  return `WITH ${sets.map(([name, sql]) => `${name} AS (${sql})`).join(",\n")}`;
}

/** One JSON line per row, and whether something of it was held back. */
function rowQuery(
  sets: string,
  table: string,
  columns: readonly string[],
  where: string,
  rule: HeldBack | undefined,
): string {
  const from = (select: string) => `FROM (SELECT ${select} FROM "${table}" WHERE ${where}) src`;
  const all = columns.map((c) => `"${c}"`).join(", ");
  if (rule === undefined) {
    return `${sets} SELECT row_to_json(src)::text AS line, false AS held ${from(all)}`;
  }
  // `when` is decided on the stored row, before anything is rewritten.
  const select = columns.map((c) => {
    const to = rule.replace?.[c];
    return to === undefined
      ? `"${c}"`
      : `CASE WHEN ${rule.when} THEN ${to} ELSE "${c}" END AS "${c}"`;
  });
  const kept = rule.keep?.map((c) => `'${c}', src."${c}"`).join(", ");
  const whole = "to_jsonb(src) - 'held'";
  const line =
    kept === undefined
      ? `(${whole})::text`
      : `(CASE WHEN src.held THEN jsonb_build_object(${kept}) ELSE ${whole} END)::text`;
  return `${sets} SELECT ${line} AS line, src.held AS held
    ${from(`${select.join(", ")}, COALESCE((${rule.when}), false) AS held`)}`;
}

async function each<Row extends object>(
  client: PoolClient,
  query: string,
  page: (rows: Row[]) => void,
): Promise<void> {
  await client.query(`DECLARE export_rows NO SCROLL CURSOR FOR ${query}`);
  for (;;) {
    const { rows } = await client.query(`FETCH ${String(PAGE)} FROM export_rows`);
    if (rows.length === 0) break;
    page(rows as Row[]);
  }
  await client.query("CLOSE export_rows");
}

/** A new 0600 file that hashes what goes into it. */
function newFile(root: string, path: string) {
  const target = join(root, path);
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const fd = openSync(target, "wx", 0o600);
  const hash = createHash("sha256");
  let bytes = 0;
  return {
    write(chunk: Buffer): void {
      writeFileSync(fd, chunk);
      hash.update(chunk);
      bytes += chunk.length;
    },
    end(): ExportedFile {
      closeSync(fd);
      return { path, sha256: hash.digest("hex"), bytes };
    },
  };
}

/** Null when there is nothing to read at `from`. */
function copyFile(root: string, path: string, from: string): ExportedFile | null {
  let source: number;
  try {
    source = openSync(from, "r");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  try {
    const file = newFile(root, path);
    const buffer = Buffer.alloc(1 << 16);
    for (;;) {
      const n = readSync(source, buffer);
      if (n === 0) return file.end();
      file.write(buffer.subarray(0, n));
    }
  } finally {
    closeSync(source);
  }
}

function listDir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

function osUser(): string {
  try {
    return userInfo().username;
  } catch {
    return `uid ${String(process.getuid?.() ?? "unknown")}`;
  }
}

export async function exportData(pool: Pool, options: ExportOptions): Promise<ExportManifest> {
  const { kind, id, dataDir } = options;
  if (!UUID.test(id)) throw new Error(`the ${kind} id must be a UUID`);
  const out = resolve(options.out);
  const exportId = randomUUID();
  const rows: Record<string, number> = {};
  const notExported: string[] = [];
  const leftOutColumns: Record<string, string[]> = {};
  const files: ExportedFile[] = [];
  const problems: ExportProblem[] = [];
  const heldBack: Record<string, number> = {};
  let uploadsListedOnly = 0;
  let projects: string[] = [];
  let snapshotAt = "";

  const copy = (path: string, from: string, expected: string): void => {
    const file = copyFile(out, path, from);
    if (file === null) problems.push({ path, problem: "missing", expectedSha256: expected });
    else {
      files.push(file);
      if (file.sha256 !== expected) {
        problems.push({ path, problem: "mismatch", expectedSha256: expected });
      }
    }
  };

  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    // A large export outlasts the server's request bounds, between statements as well as in one.
    await client.query("SET LOCAL statement_timeout = 0");
    await client.query("SET LOCAL idle_in_transaction_session_timeout = 0");
    const subject = {
      project: "pilot_projects",
      company: "pilot_organizations",
      person: "pilot_users",
    };
    const found = await client.query<{ at: Date }>(
      `SELECT now() AS at FROM ${subject[kind]} WHERE id = $1`,
      [id],
    );
    if (found.rows[0] === undefined) throw new Error(`no such ${kind}`);
    snapshotAt = found.rows[0].at.toISOString();
    mkdirSync(out, { mode: 0o700 }); // fails on an existing directory

    const sets = idSets(kind, id);
    const columns = new Map<string, string[]>();
    for (const c of (
      await client.query<{ t: string; c: string }>(
        `SELECT table_name AS t, column_name AS c FROM information_schema.columns
          WHERE table_schema = 'public' ORDER BY table_name, ordinal_position`,
      )
    ).rows) {
      columns.set(c.t, [...(columns.get(c.t) ?? []), c.c]);
    }

    const filter = (table: string): string | null => {
      const entry = DATA_MAP.find((e) => e.table === table);
      return (kind === "person" ? entry?.person : entry?.tenant) ?? null;
    };
    for (const { table } of DATA_MAP) {
      const where = filter(table);
      if (where === null) {
        notExported.push(table);
        continue;
      }
      const all = columns.get(table) ?? [];
      const exported = all.filter((c) => exportableColumn(table, c));
      const left = all.filter((c) => !exportableColumn(table, c));
      if (left.length > 0) leftOutColumns[table] = left;
      const file = newFile(out, `tables/${table}.jsonl`);
      let count = 0;
      const tenantRule = kind === "person" ? undefined : TENANT_HELD_BACK[table];
      const rule =
        table === "pilot_files" ? UPLOADS : table === "pilot_activity" ? ACTIVITY : tenantRule;
      await each<{ line: string; held: boolean }>(
        client,
        rowQuery(sets, table, exported, where, rule),
        (page) => {
          count += page.length;
          for (const r of page) if (r.held) heldBack[table] = (heldBack[table] ?? 0) + 1;
          file.write(Buffer.from(page.map((r) => `${r.line}\n`).join("")));
        },
      );
      rows[table] = count;
      files.push(file.end());
      await options.afterTable?.(table);
    }

    const uploads = `${sets} SELECT id::text, storage_name, sha256, COALESCE((${HIDDEN_UPLOAD}), false) AS hidden FROM pilot_files
      WHERE ${filter("pilot_files") ?? "false"}`;
    await each<{ id: string; storage_name: string; sha256: string; hidden: boolean }>(
      client,
      uploads,
      (page) => {
        for (const f of page) {
          if (f.hidden) uploadsListedOnly += 1;
          else copy(`files/${f.id}`, join(dataDir, "files", f.storage_name), f.sha256);
        }
      },
    );

    // Every source blob an exported snapshot names…
    const copied = new Set<string>();
    await each<{ ws: string; dir: string; sha256: string }>(
      client,
      `${sets} SELECT DISTINCT project_id AS ws, blobs_dir AS dir, file->>'sha256' AS sha256
         FROM session_snapshots, jsonb_array_elements(manifest->'files') AS file
        WHERE (${filter("session_snapshots") ?? "false"})
          AND file->>'operation' <> 'delete'`,
      (page) => {
        for (const b of page) {
          // The hash names a file: anything but a hash is a corrupt manifest.
          if (!SHA256.test(b.sha256)) throw new Error("a stored manifest holds an invalid sha256");
          const path = `blobs/${b.ws}/${b.sha256}`;
          if (copied.has(path)) continue;
          copied.add(path);
          copy(path, join(b.dir, b.sha256), b.sha256);
        }
      },
    );
    // …and, for a tenant, the retained uploads no snapshot names. Nobody can say whose they are.
    if (kind !== "person") {
      const rooms = await client.query<{ ws: string }>(
        `${sets} SELECT ws FROM x_rooms ORDER BY ws`,
      );
      for (const { ws } of rooms.rows) {
        const dir = join(dataDir, "collab", ws, "blobs");
        for (const name of listDir(dir)) {
          const path = `blobs/${ws}/${name}`;
          if (SHA256.test(name) && !copied.has(path)) copy(path, join(dir, name), name);
        }
      }
    }
    // A person export is not recorded: every colleague reads a project's activity log, so a row
    // there would tell them about it. An operator action name for it needs a migration.
    if (kind !== "person") {
      projects = (
        await client.query<{ id: string }>(`${sets} SELECT id::text FROM x_projects ORDER BY id`)
      ).rows.map((r) => r.id);
    }
    await client.query("COMMIT");
  } catch (err) {
    broken = await rollback(client);
    throw err;
  } finally {
    client.release(broken);
  }

  // One activity row in each project read: who and what. No counts and no content.
  const runBy = `server operator (${osUser()})`;
  const audit = await pool.connect();
  try {
    await audit.query("BEGIN");
    for (const projectId of projects) {
      await recordActivity(audit, {
        projectId,
        action: "data.exported",
        actorKind: "user",
        actorId: NOBODY, // the command has no signed-in user
        actorLabel: runBy,
        subjectRef: `export:${exportId}`,
        detail: { scope: kind, scopeId: id },
      });
    }
    await audit.query("COMMIT");
  } catch (err) {
    broken = await rollback(audit);
    throw err;
  } finally {
    audit.release(broken);
  }

  const manifest: ExportManifest = {
    format: "cocurrent-export/1",
    exportId,
    scope: { kind, id },
    runBy,
    snapshotAt,
    finishedAt: new Date().toISOString(),
    complete: problems.length === 0,
    rows,
    notExported,
    leftOutColumns,
    heldBack,
    uploadsListedOnly,
    files,
    problems,
    auditRecords: projects.length,
  };
  // Last, and by rename: a manifest is either whole or absent.
  const partial = join(out, "manifest.json.partial");
  writeFileSync(partial, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  renameSync(partial, join(out, "manifest.json"));
  return manifest;
}

const USAGE =
  "usage: export-cli (--project <id> | --company <id> | --person <id>) --out <new directory>\n";

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  let values: { project?: string; company?: string; person?: string; out?: string };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        project: { type: "string" },
        company: { type: "string" },
        person: { type: "string" },
        out: { type: "string" },
      },
    }));
  } catch {
    process.stderr.write(USAGE);
    return 2;
  }
  const { out, ...scopes } = values;
  const [scope, ...more] = Object.entries(scopes) as [ExportOptions["kind"], string][];
  if (scope === undefined || more.length > 0 || out === undefined || out === "") {
    process.stderr.write(USAGE);
    return 2;
  }
  const dataDir = process.env.COCURRENT_PILOT_DATA_DIR ?? "";
  if (!isAbsolute(dataDir)) {
    process.stderr.write("COCURRENT_PILOT_DATA_DIR must be an absolute path\n");
    return 2;
  }
  const pool = createPool(process.env.COCURRENT_DATABASE_URL ?? null);
  if (pool === null) {
    process.stderr.write("COCURRENT_DATABASE_URL is required\n");
    return 2;
  }
  try {
    const manifest = await exportData(pool, { kind: scope[0], id: scope[1], out, dataDir });
    process.stdout.write(
      `exported ${scope[0]} ${scope[1]} to ${resolve(out)}: ${String(manifest.files.length)} files\n`,
    );
    if (manifest.auditRecords === 0) {
      process.stderr.write(
        "this export leaves no record in the database: note it in your own records (manifest.json)\n",
      );
    }
    if (manifest.complete) return 0;
    process.stderr.write(
      `INCOMPLETE: ${String(manifest.problems.length)} stored files are missing or altered (manifest.json "problems")\n`,
    );
    return 1;
  } finally {
    await pool.end();
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      process.stderr.write(`export failed: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 1;
    },
  );
}
