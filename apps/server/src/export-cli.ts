/**
 * Operator export of one project's, company's or person's data (CC-021).
 *
 *   COCURRENT_DATABASE_URL=… COCURRENT_PILOT_DATA_DIR=/abs/dir \
 *     node apps/server/dist/export-cli.js (--project|--company|--person) <id> --out <new directory>
 *
 * Rows come from one read-only repeatable-read transaction, one JSON-lines file per table of
 * data-map.ts. `manifest.json` is written last: a directory without it is an incomplete export.
 * Exit 0 complete, 1 failed (no manifest) or a stored file left out as missing, altered or not a
 * file of the data directory (manifest lists it), 2 usage. The only write to the database is the audit record.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync, existsSync } from "node:fs";
import { userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { Pool, PoolClient } from "pg";
import {
  ACTIVITY,
  DATA_MAP,
  HIDDEN_UPLOAD,
  TENANT_HELD_BACK,
  UNMAPPED_TABLES,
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

/** Why a stored file is not in the output. */
type Refusal = "missing" | "mismatch" | "not_a_file" | "outside";

export interface ExportProblem {
  readonly path: string;
  readonly problem: Refusal;
  readonly expectedSha256: string;
}

export interface ExportManifest {
  readonly format: "cocurrent-export/1";
  readonly exportId: string;
  readonly scope: { readonly kind: ExportOptions["kind"]; readonly id: string };
  readonly runBy: string;
  readonly snapshotAt: string;
  readonly finishedAt: string;
  /** False when a stored file was left out (`problems`). */
  readonly complete: boolean;
  readonly rows: Readonly<Record<string, number>>;
  readonly notExported: readonly string[];
  readonly leftOutColumns: Readonly<Record<string, readonly string[]>>;
  /** Rows per table that were changed to hold back something a PM cannot read (data-map.ts). */
  readonly heldBack: Readonly<Record<string, number>>;
  readonly uploadsListedOnly: number;
  readonly files: readonly ExportedFile[];
  readonly problems: readonly ExportProblem[];
  /**
   * What expire-cli.ts removed from the projects read, before this export: not an error, so it
   * does not make the export incomplete. Null when nothing was.
   */
  readonly expired: {
    readonly lastAt: string;
    readonly snapshots: number;
    readonly runnerOutputs: number;
  } | null;
  /**
   * Records of this export in the database: one activity row in each project read, or for a
   * person export one operator action no route returns. Zero: the database holds no record.
   */
  readonly auditRecords: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NOBODY = "00000000-0000-0000-0000-000000000000";
/** Rows per fetch. Small because a manifest or a stored response can be a megabyte. */
const PAGE = 10;
const SHA256 = /^[a-f0-9]{64}$/;

/** The id sets data-map.ts filters name. `id` is a checked UUID, so it is written in as text. */
function idSets(kind: ExportOptions["kind"], id: string): string {
  return `WITH ${idSetList(kind, id)
    .map(([name, sql]) => `${name} AS (${sql})`)
    .join(",\n")}`;
}

/**
 * Each set and its query, in an order where a later one may name an earlier one. The base tables
 * (`*_records`), not the views: what is marked deleted is still exported, and is still purged.
 */
export function idSetList(
  kind: ExportOptions["kind"],
  id: string,
): readonly (readonly [string, string])[] {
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
          ? `SELECT organization_id AS id FROM pilot_company_member_records WHERE user_id = ${own}`
          : none,
    ],
    [
      "x_projects",
      kind === "project"
        ? `SELECT ${own} AS id`
        : person
          ? // What the person can see: current memberships, not removed ones.
            `SELECT project_id AS id FROM pilot_membership_records
              WHERE user_id = ${own} AND removed_at IS NULL`
          : `SELECT id FROM pilot_project_records WHERE organization_id = ${own}`,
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
      `SELECT id FROM pilot_device_records WHERE project_id IN (SELECT id FROM x_projects)
        ${person ? `AND user_id = ${own}` : ""}`,
    ],
    ["x_sessions", `SELECT id FROM pilot_sessions WHERE user_id IN (SELECT id FROM x_own_users)`],
    [
      "x_users",
      person
        ? "SELECT id FROM x_own_users"
        : `SELECT user_id AS id FROM pilot_membership_records
             WHERE project_id IN (SELECT id FROM x_projects)
           UNION SELECT user_id FROM pilot_company_member_records
             WHERE organization_id IN (SELECT id FROM x_orgs)`,
    ],
    [
      "x_scopes",
      `SELECT id FROM x_orgs UNION SELECT id FROM x_projects UNION SELECT id FROM x_own_users
       ${
         person
           ? ""
           : `UNION SELECT id FROM pilot_teams WHERE organization_id IN (SELECT id FROM x_orgs)
       UNION SELECT team_id FROM pilot_company_history
              WHERE organization_id IN (SELECT id FROM x_orgs) AND team_id IS NOT NULL`
       }`,
    ],
  ];
  return sets;
}

const jsonObject = (entries: readonly (readonly [string, string])[]): string =>
  `jsonb_build_object(${entries.map(([c, sql]) => `'${c}', ${sql}`).join(", ")})`;

/** One JSON line per row, and whether holding something back changed it. */
function rowQuery(
  sets: string,
  table: string,
  columns: readonly string[],
  where: string,
  rule: HeldBack | undefined,
): string {
  const select = columns.map((c) => `"${c}"`).join(", ");
  const from = `FROM (SELECT ${select} FROM "${table}" WHERE ${where}) src`;
  if (rule === undefined) {
    return `${sets} SELECT row_to_json(src)::text AS line, false AS held ${from}`;
  }
  const held =
    rule.keep === undefined
      ? `to_jsonb(src) || ${jsonObject(Object.entries(rule.replace ?? {}))}`
      : jsonObject(rule.keep.map((c) => [c, `src."${c}"`]));
  return `${sets} SELECT o.line::text AS line, o.line IS DISTINCT FROM to_jsonb(src) AS held ${from}
    CROSS JOIN LATERAL (SELECT CASE WHEN ${rule.when} THEN ${held} ELSE to_jsonb(src) END AS line) o`;
}

/**
 * The people the exported rows name who are not exported as members: id and display name. Not
 * the username: someone outside the member list may be the operator.
 */
async function namedPeople(
  client: PoolClient,
  sets: string,
  filter: (table: string) => string | null,
): Promise<string> {
  const references = (
    await client.query<{ t: string; c: string }>(
      `SELECT c.conrelid::regclass::text AS t, a.attname::text AS c
         FROM pg_constraint c
         JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
        WHERE c.contype = 'f' AND c.confrelid = 'public.pilot_users'::regclass`,
    )
  ).rows;
  // No foreign key: the actor is a user or a device.
  references.push({ t: "pilot_activity", c: "actor_id" });
  const named = references.flatMap(({ t, c }) => {
    const where = filter(t);
    return where === null ? [] : [`SELECT "${c}" AS id FROM "${t}" WHERE ${where}`];
  });
  return `${sets} SELECT json_build_object('id', u.id, 'display_name', u.display_name)::text AS line
    FROM pilot_users u
   WHERE u.id IN (${named.join(" UNION ALL ")}) AND u.id NOT IN (SELECT id FROM x_users)`;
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

/**
 * Copies a stored file that hashes to `expected` and lies in the data directory `root` (a real
 * path). Anything else is refused and leaves nothing behind.
 */
function copyStored(
  out: string,
  path: string,
  from: string,
  root: string,
  expected: string,
): ExportedFile | Refusal {
  try {
    if (!lstatSync(from).isFile()) return "not_a_file";
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") return "missing";
    throw err;
  }
  const inside = relative(root, realpathSync(from));
  if (inside === ".." || inside.startsWith(`..${sep}`)) return "outside";
  const source = openSync(from, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const partial = `${path}.partial`;
    const file = newFile(out, partial);
    const buffer = Buffer.alloc(1 << 16);
    for (;;) {
      const n = readSync(source, buffer);
      if (n === 0) break;
      file.write(buffer.subarray(0, n));
    }
    const copied = file.end();
    if (copied.sha256 !== expected) {
      unlinkSync(join(out, partial));
      return "mismatch";
    }
    renameSync(join(out, partial), join(out, path));
    return { ...copied, path };
  } finally {
    closeSync(source);
  }
}

export function listDir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

/**
 * The path with its links followed, also when its last parts do not exist. A link with nothing
 * at the other end is "", which matches no expected path.
 */
function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw err;
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true) return "";
    const parent = dirname(path);
    return parent === path ? path : join(realPath(parent), basename(path));
  }
}

/**
 * Every room's store is where this data directory says, and every snapshot's blobs are in it.
 * Otherwise uploads that no snapshot names would be missing from a "complete" export, and an
 * expiry would find no file to remove.
 */
export function checkRoomStores(
  dataRoot: string,
  rooms: readonly string[],
  stored: readonly { ws: string; dir: string }[],
): void {
  const store = (ws: string) => join(dataRoot, "collab", ws, "blobs");
  for (const ws of rooms) {
    if (realPath(store(ws)) !== store(ws)) {
      throw new Error(
        `the blob directory of room ${ws} is linked elsewhere; it has to be ${store(ws)}`,
      );
    }
  }
  for (const { ws, dir } of stored) {
    if (realPath(dir) !== store(ws)) {
      throw new Error(
        `a snapshot of room ${ws} was stored in ${dir}, not in ${store(ws)}: set ` +
          "COCURRENT_PILOT_DATA_DIR to the directory the server runs with, or, if the data was " +
          "moved, put it (or a link to it) back at the recorded path",
      );
    }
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
  // Before anything is written: with the wrong directory, unreferenced uploads would simply be
  // absent from an export that calls itself complete.
  if (statSync(dataDir, { throwIfNoEntry: false })?.isDirectory() !== true) {
    throw new Error(`the data directory ${dataDir} does not exist or is not a directory`);
  }
  const dataRoot = realpathSync(dataDir);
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
  let expired: ExportManifest["expired"] = null;

  const copy = (path: string, from: string, expected: string): void => {
    const file = copyStored(out, path, from, dataRoot, expected);
    if (typeof file === "string") {
      problems.push({ path, problem: file, expectedSha256: expected });
    } else files.push(file);
  };

  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    // A large export outlasts the server's request bounds, between statements as well as in one.
    await client.query("SET LOCAL statement_timeout = 0");
    await client.query("SET LOCAL idle_in_transaction_session_timeout = 0");
    const subject = {
      project: "pilot_project_records",
      company: "pilot_organization_records",
      person: "pilot_users",
    };
    const found = await client.query<{ at: Date }>(
      `SELECT now() AS at FROM ${subject[kind]} WHERE id = $1`,
      [id],
    );
    if (found.rows[0] === undefined) throw new Error(`no such ${kind}`);
    snapshotAt = found.rows[0].at.toISOString();
    // A table nobody mapped would be left out without a word.
    const tables = (
      await client.query<{ t: string }>(
        "SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY 1",
      )
    ).rows.map((r) => r.t);
    const unmapped = tables.filter(
      (t) => !UNMAPPED_TABLES.includes(t) && !DATA_MAP.some((e) => e.table === t),
    );
    if (unmapped.length > 0) {
      throw new Error(`data-map.ts does not list these tables: ${unmapped.join(", ")}`);
    }
    notExported.push(...tables.filter((t) => UNMAPPED_TABLES.includes(t)));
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
    const store = (ws: string) => join(dataRoot, "collab", ws, "blobs");
    const rooms = (
      await client.query<{ ws: string }>(`${sets} SELECT ws FROM x_rooms ORDER BY ws`)
    ).rows.map((r) => r.ws);
    const stored = await client.query<{ ws: string; dir: string }>(
      `${sets} SELECT DISTINCT project_id AS ws, blobs_dir AS dir FROM session_snapshots
        WHERE ${filter("session_snapshots") ?? "false"}`,
    );
    checkRoomStores(dataRoot, rooms, stored.rows);
    mkdirSync(out, { mode: 0o700 }); // fails on an existing directory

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
          // One write a row: joining a page would hold its large rows twice over.
          for (const r of page) file.write(Buffer.from(`${r.line}\n`));
        },
      );
      if (table === "pilot_users" && kind !== "person") {
        const names = await namedPeople(client, sets, filter);
        await each<{ line: string }>(client, names, (page) => {
          count += page.length;
          for (const r of page) file.write(Buffer.from(`${r.line}\n`));
        });
      }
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
    // …the versions a comparison was told their changes started from…
    await each<{ ws: string; sha256: string }>(
      client,
      `${sets} SELECT r.project_id AS ws, f->>'start' AS sha256
         FROM (SELECT * FROM collab_changes WHERE ${filter("collab_changes") ?? "false"}) c
         JOIN collab_rooms r ON r.id = c.room_id, jsonb_array_elements(c.files) f
        WHERE f->>'start' IS NOT NULL
       UNION SELECT r.project_id, v.file
         FROM (SELECT * FROM collab_versions WHERE ${filter("collab_versions") ?? "false"}) v
         JOIN collab_rooms r ON r.id = v.room_id`,
      (page) => {
        for (const b of page) {
          if (!SHA256.test(b.sha256)) throw new Error("a stored change list holds an invalid sha256");
          const path = `blobs/${b.ws}/${b.sha256}`;
          const from = join(store(b.ws), b.sha256);
          // One that was refused, or never sent, is not there.
          if (copied.has(path) || !existsSync(from)) continue;
          copied.add(path);
          copy(path, from, b.sha256);
        }
      },
    );
    // …and, for a tenant, the retained uploads no snapshot names. Nobody can say whose they are.
    if (kind !== "person") {
      for (const ws of rooms) {
        const dir = store(ws);
        for (const name of listDir(dir)) {
          const path = `blobs/${ws}/${name}`;
          if (SHA256.test(name) && !copied.has(path)) copy(path, join(dir, name), name);
        }
      }
    }
    const gone = (
      await client.query<{ at: Date | null; snapshots: number; outputs: number }>(
        `${sets} SELECT max(created_at) AS at,
                coalesce(sum((detail ->> 'snapshots')::int), 0)::int AS snapshots,
                coalesce(sum((detail ->> 'runnerOutputs')::int), 0)::int AS outputs
           FROM pilot_activity
          WHERE action = 'data.expired' AND project_id IN (SELECT id FROM x_projects)`,
      )
    ).rows[0];
    if (gone !== undefined && gone.at !== null) {
      expired = {
        lastAt: gone.at.toISOString(),
        snapshots: gone.snapshots,
        runnerOutputs: gone.outputs,
      };
    }
    // A person export is never written to a project's activity log: every colleague reads it.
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

  const runBy = `server operator (${osUser()})`;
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
    expired,
    auditRecords: kind === "person" ? 1 : projects.length,
  };
  // Manifest to disk in full, then the audit row, then its name: a full disk leaves neither. What
  // is left is a crash or a failed rename between the commit and the rename, which leaves an audit
  // row for a directory with no manifest.
  const partial = join(out, "manifest.json.partial");
  const fd = openSync(partial, "wx", 0o600);
  try {
    writeFileSync(fd, `${JSON.stringify(manifest, null, 2)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }

  // One activity row in each project read: who and what. No counts and no content. A person
  // export is an operator action with no company, which no route returns.
  const audit = await pool.connect();
  try {
    await audit.query("BEGIN");
    if (kind === "person") {
      await audit.query(
        `INSERT INTO pilot_operator_actions (id, target_user_id, action, actor_label)
         VALUES ($1, $2, 'person.exported', $3)`,
        [randomUUID(), id, runBy],
      );
    }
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
  renameSync(partial, join(out, "manifest.json"));
  return manifest;
}

const USAGE =
  "usage: export-cli (--project <id> | --company <id> | --person <id>) --out <new directory>\n";

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  let values: Partial<Record<ExportOptions["kind"] | "out", string[]>>;
  try {
    const flag = { type: "string", multiple: true } as const;
    ({ values } = parseArgs({
      args: argv,
      options: { project: flag, company: flag, person: flag, out: flag },
    }));
  } catch {
    process.stderr.write(USAGE);
    return 2;
  }
  // `multiple` so that a repeated flag is seen; parseArgs would keep the last one.
  const { out: outs = [], ...scopes } = values;
  const given = Object.entries(scopes).flatMap(([kind, ids]) =>
    ids.map((id) => [kind as ExportOptions["kind"], id] as const),
  );
  const [scope] = given;
  const [out] = outs;
  if (scope === undefined || given.length > 1 || outs.length > 1 || !out) {
    process.stderr.write(USAGE);
    return 2;
  }
  if (!UUID.test(scope[1])) {
    process.stderr.write(`the ${scope[0]} id must be a UUID\n`);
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
    if (manifest.expired !== null) {
      process.stdout.write(
        `expired before this export: ${String(manifest.expired.snapshots)} snapshots, ` +
          `${String(manifest.expired.runnerOutputs)} runner outputs (manifest.json "expired")\n`,
      );
    }
    if (manifest.complete) return 0;
    process.stderr.write(
      `INCOMPLETE: ${String(manifest.problems.length)} stored files were left out (manifest.json "problems")\n`,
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
