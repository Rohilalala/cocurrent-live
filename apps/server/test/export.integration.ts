import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg, { type Pool } from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { ACTIVITY, DATA_MAP, TENANT_HELD_BACK } from "../src/data-map.js";
import { exportData, type ExportManifest, type ExportOptions } from "../src/export-cli.js";
import { migrate } from "../src/migrate.js";
import { hashPassword } from "../src/pilot/crypto.js";
import { createPool } from "../src/pool.js";
import {
  fixtureRoom,
  operation,
  seedM4,
  startServer,
  type Device,
  type M4Fixture,
  type Server,
} from "./support/m4-fixture.js";
import { purgeAudit } from "./support/audit-purge.js";

/**
 * CC-021 slice 3: the operator export. Two companies with one person in both, each with a row in
 * every table, so a filter that lets the other company (or the other person) through is seen.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";
const CLI = fileURLToPath(new URL("../dist/export-cli.js", import.meta.url));

const hex = (n = 32) => randomBytes(n).toString("hex");
const sha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");

/** Planted in every verifier column; no export file may contain it. */
const PLANT = "PLANTEDVERIFIER";

interface Person {
  readonly user: string;
  readonly member: string;
  readonly device: string;
  readonly participant: string;
  /** In everything this person wrote. */
  readonly word: string;
}

interface Tenant {
  readonly org: string;
  readonly project: string;
  readonly ws: string;
  readonly room: string;
  readonly author: Person;
  readonly other: Person;
  /** Ids and words that exist only in this tenant. */
  readonly marks: readonly string[];
  readonly privateFile: { readonly id: string; readonly name: string; readonly text: string };
  readonly blob: { readonly path: string; readonly sha: string };
  readonly sharedUpload: string;
}

async function insert(pool: Pool, table: string, row: Record<string, unknown>): Promise<void> {
  const names = Object.keys(row);
  await pool.query(
    `INSERT INTO ${table} (${names.join(", ")}) VALUES (${names.map((_, i) => `$${String(i + 1)}`).join(", ")})`,
    Object.values(row),
  );
}

async function person(pool: Pool, user: string, name: string): Promise<void> {
  await insert(pool, "pilot_users", {
    id: user,
    username: name,
    username_key: name.toLowerCase(),
    display_name: name,
    password_hash: `scrypt$${PLANT}-password-${hex(4)}`,
  });
}

const j = (v: unknown) => JSON.stringify(v);

function writeAt(path: string, text: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
}

/** A company with one project and room; `author` and `other` each own a row in every table. */
async function seed(pool: Pool, dataDir: string, tag: string, authorUser: string): Promise<Tenant> {
  const org = randomUUID();
  const project = randomUUID();
  const room = randomUUID();
  const ws = `ws.${room}`;
  const marks = [org, project, room, `${tag}word`];
  const people: Person[] = [];
  for (const who of ["author", "other"]) {
    const user = who === "author" ? authorUser : randomUUID();
    if (who === "other") {
      await person(pool, user, `${tag}word-other`);
      marks.push(user);
    }
    const p = {
      user,
      member: randomUUID(),
      device: randomUUID(),
      participant: randomUUID(),
      word: `${tag}word-${who}`,
    };
    marks.push(p.member, p.device, p.participant);
    people.push(p);
  }
  const [author, other] = people as [Person, Person];
  await insert(pool, "pilot_organizations", {
    id: org,
    name: `${tag}word company`,
    name_key: `${tag}word company`,
    created_by: author.user,
  });
  await insert(pool, "pilot_projects", {
    id: project,
    organization_id: org,
    name: `${tag}word project`,
    name_key: `${tag}word project`,
    created_by: author.user,
  });
  await insert(pool, "projects", { id: ws, name: `${tag}word ${room}`, lead_member_id: "lead" });
  await insert(pool, "collab_rooms", {
    id: room,
    project_id: ws,
    pilot_project_id: project,
    title: `${tag}word room`,
  });
  const scope = { pilot_project_id: project };
  let sequence = 0;
  let privateFile = { id: "", name: "", text: "" };
  let blob = { path: "", sha: "" };
  let sharedUpload = "";

  for (const p of people) {
    const mine = p === author;
    const w = p.word;
    await insert(pool, "pilot_company_members", {
      organization_id: org,
      user_id: p.user,
      role: mine ? "admin" : "member",
    });
    await insert(pool, "pilot_membership_records", {
      id: p.member,
      project_id: project,
      user_id: p.user,
      authority: mine ? "pm" : "member",
      task_role: "dev",
    });
    const session = randomUUID();
    await insert(pool, "pilot_sessions", {
      id: session,
      user_id: p.user,
      token_sha256: `${PLANT}-token-${hex(8)}`,
      expires_at: new Date(Date.now() + 3_600_000),
    });
    await insert(pool, "pilot_devices", {
      id: p.device,
      project_id: project,
      user_id: p.user,
      name: `${w} laptop`,
      credential_sha256: `${PLANT}-credential-${hex(8)}`,
    });
    await insert(pool, "pilot_device_pairings", {
      id: randomUUID(),
      project_id: project,
      device_name: `${w} laptop`,
      user_code: `${PLANT}-code-${hex(4)}`,
      poll_secret_sha256: `${PLANT}-poll-${hex(8)}`,
      state: "approved",
      approved_by: p.user,
      approved_at: new Date(),
      expires_at: new Date(),
    });
    await insert(pool, "collab_participants", {
      id: p.participant,
      room_id: room,
      device_id: p.device,
      member_id: p.member,
    });

    // Verification.
    const attempt = `att.${hex(16)}`;
    const digest = hex();
    sequence += 1;
    await insert(pool, "attempts", {
      attempt_id: attempt,
      project_id: ws,
      candidate_digest: digest,
      ordinal: sequence,
      request_id: `req.${hex(4)}`,
      request_digest: hex(),
    });
    const bound = {
      attempt_id: attempt,
      project_id: ws,
      candidate_digest: digest,
      ordinal: sequence,
    };
    await insert(pool, "runner_jobs", { ...bound, job: j({ w }), job_digest: digest });
    await insert(pool, "pending_dispatches", {
      attempt_id: attempt,
      project_id: ws,
      ordinal: sequence,
    });
    await insert(pool, "attempt_results", {
      ...bound,
      status: "passed",
      result: j({ logs: `${w} runner log`, checks: [], setupReason: `${w} setup reason` }),
    });
    if (mine) {
      await insert(pool, "project_attempt_cursor", {
        project_id: ws,
        last_ordinal: sequence,
        current_attempt_id: attempt,
      });
    }
    await insert(pool, "collab_candidate_selections", {
      attempt_id: attempt,
      room_id: room,
      selection_digest: hex(),
      required: "[]",
      included: "[]",
      excluded: "[]",
    });

    // Source.
    const source = `${w} source\n`;
    const session_id = `pt.${p.participant}`;
    const blobs_dir = join(dataDir, "collab", ws, "blobs");
    writeAt(join(blobs_dir, sha(source)), source);
    if (mine) blob = { path: join(blobs_dir, sha(source)), sha: sha(source) };
    await insert(pool, "session_snapshots", {
      project_id: ws,
      session_id,
      sequence: 1,
      manifest_hash: hex(),
      epoch_id: "epoch.1",
      base_commit: hex(20),
      spec_revision: 1,
      intent_revision: 1,
      manifest: j({
        files: [
          { path: `${w}.ts`, operation: "upsert", sha256: sha(source), size: source.length },
          { path: "gone.ts", operation: "delete", sha256: null, size: 0 },
        ],
      }),
      blobs_dir,
    });
    await insert(pool, "collab_contribution_views", {
      view_hash: hex(),
      project_id: ws,
      session_id,
      sequence: 1,
      raw_manifest_hash: hex(),
      removed_scopes: [`${w}/**`],
    });
    await insert(pool, "collab_contributions", {
      participant_id: p.participant,
      room_id: room,
      project_id: ws,
      session_id,
      final_sequence: 1,
      final_manifest_hash: hex(),
      retained_by: "leave",
    });

    // Room work.
    const request = randomUUID();
    await insert(pool, "collab_intent_requests", {
      id: request,
      participant_id: p.participant,
      request_id: "r1",
      kind: "define",
      requested: j({ summary: w }),
      outcome: "admitted",
      based_on_revision: 0,
      resulting_revision: 1,
    });
    await insert(pool, "collab_intents", {
      participant_id: p.participant,
      revision: 1,
      lease_id: randomUUID(),
      spec_revision: 1,
      task_ids: [],
      requirement_ids: [],
      contract_ids: [],
      consumes_contract_ids: [],
      planned_paths: [`${w}/**`],
      interfaces: "[]",
      summary: w,
      admitted_by_request: request,
    });
    const claim = randomUUID();
    await insert(pool, "collab_claims", {
      id: claim,
      room_id: room,
      owner_participant_id: p.participant,
      kind: "path",
      mode: "exclusive",
      value: `${w}.ts`,
      granted_by_request: request,
    });
    await insert(pool, "collab_messages", {
      id: randomUUID(),
      room_id: room,
      seq: sequence,
      from_participant_id: p.participant,
      to_kind: "room",
      kind: "info",
      body: `${w} message`,
      refs: "[]",
      created_at: new Date(),
    });
    await insert(pool, "collab_plan_steps", {
      id: randomUUID(),
      room_id: room,
      owner_participant_id: p.participant,
      title: `${w} step`,
      task_ids: [],
      claim_ids: [],
      state: "todo",
      ordinal: sequence,
    });
    await insert(pool, "collab_handoffs", {
      id: randomUUID(),
      room_id: room,
      from_participant_id: p.participant,
      to_kind: "task_role",
      to_task_role: "dev",
      target_participant_ids: [p.participant],
      claim_ids: [claim],
      scope_paths: [`${w}.ts`],
      summary: `${w} handoff`,
      checkpoint_sequence: 1,
      checkpoint_manifest_hash: hex(),
      checkpoint_scope_digest: hex(),
      checkpoint_base_commit: hex(20),
      checkpoint_epoch_id: "epoch.1",
    });
    await insert(pool, "collab_events", {
      room_id: room,
      seq: sequence,
      type: "snapshot.accepted",
      audience: "all",
      subject_ref: session_id,
      revision: 0,
      summary: `${w} event`,
    });
    await insert(pool, "collab_request_ledger", {
      actor_device_id: p.device,
      operation: "claim",
      request_id: "r1",
      room_id: room,
      body_hash: hex(),
      response: j({ w }),
      expires_at: new Date(),
    });
    const sessionKey = hex(16);
    const vector = {
      member_generation: 1,
      context_revision: 1,
      spec_revision: 1,
      room_revision: 0,
      bundle_hash: hex(),
      fence: 1,
    };
    await insert(pool, "collab_session_outputs", {
      device_id: p.device,
      session_key: sessionKey,
      participant_id: p.participant,
      gen: 1,
      ...vector,
      cursor: 0,
      kind: "full",
    });
    await insert(pool, "collab_session_resets", {
      device_id: p.device,
      session_key: sessionKey,
      gen: 1,
      reason: `${w} reset`,
      ...vector,
    });
    await insert(pool, "collab_acks", {
      id: randomUUID(),
      device_id: p.device,
      participant_id: p.participant,
    });
    await insert(pool, "collab_transport_receipts", {
      participant_id: p.participant,
      through_seq: 1,
    });

    // Pilot project.
    await insert(pool, "pilot_context_deliveries", {
      device_id: p.device,
      bundle_hash: hex(),
      member_id: p.member,
      task_role: "dev",
      context_revision: 1,
    });
    await insert(pool, "pilot_session_activity", {
      device_id: p.device,
      session_key: sessionKey,
      project_id: project,
      user_id: p.user,
      member_id: p.member,
      client: `${w} client`,
      last_event: "session.started",
    });
    for (const key of [
      `session-events:${p.device}`,
      `pairing-code:${session}`,
      `login:${mine ? `${tag}-login` : w}:10.0.0.1`,
    ]) {
      // The shared author's sign-in buckets are the person's, not a tenant's.
      await pool.query(
        "INSERT INTO pilot_rate_limits (bucket_key) VALUES ($1) ON CONFLICT DO NOTHING",
        [key],
      );
    }
    await insert(pool, "pilot_knowledge_revisions", {
      id: randomUUID(),
      project_id: project,
      revision: sequence,
      title: `${w} knowledge`,
      document: j({ w }),
      node_count: 0,
      edge_count: 0,
      published_by: p.user,
      published_authority: "pm",
    });
    await insert(pool, "pilot_notes", {
      id: randomUUID(),
      project_id: project,
      title: `${w} note`,
      body: `${w} note body`,
      audience_kind: "project",
      author_id: p.user,
      author_authority: "pm",
    });
    await insert(pool, "pilot_notes", {
      id: randomUUID(),
      project_id: project,
      title: `${w} team share`,
      body: `${w} team share body`,
      audience_kind: "team",
      audience_team_id: randomUUID(),
      author_id: p.user,
      author_authority: "engineer",
    });
    for (const visibility of ["private", "shared", "roles"]) {
      const id = randomUUID();
      const name = `${w}-${visibility}-name.txt`;
      const text = `${w} ${visibility} upload bytes\n`;
      const storage = `${randomUUID()}.bin`;
      writeAt(join(dataDir, "files", storage), text);
      if (mine && visibility === "private") privateFile = { id, name, text };
      if (mine && visibility === "shared") sharedUpload = join(dataDir, "files", storage);
      await insert(pool, "pilot_files", {
        id,
        project_id: project,
        filename: name,
        media_type: "text/plain",
        byte_size: text.length,
        sha256: sha(text),
        storage_name: storage,
        visibility: visibility === "private" ? "private" : "shared",
        ...(visibility !== "private"
          ? {
              audience_kind: visibility === "roles" ? "roles" : "project",
              audience_role_keys: visibility === "roles" ? ["design"] : [],
              shared_by: p.user,
              shared_by_authority: "pm",
              shared_at: new Date(),
            }
          : {}),
        uploader_id: p.user,
      });
      await insert(pool, "pilot_activity", {
        id: randomUUID(),
        project_id: project,
        action: "file.uploaded",
        actor_kind: "user",
        actor_id: p.user,
        actor_label: w,
        subject_ref: `file:${id}`,
        detail: j({ filename: name, byteSize: text.length }),
      });
    }
    const proposal = randomUUID();
    await insert(pool, "pilot_proposals", {
      id: proposal,
      project_id: project,
      title: `${w} proposal`,
      requested_change: w,
      rationale: w,
      author_id: p.user,
      author_member_id: p.member,
      author_task_role: "dev",
      submitted_via: "user",
      base_context_revision: 1,
    });
    await insert(pool, "pilot_proposal_reviews", {
      id: randomUUID(),
      proposal_id: proposal,
      reviewer_id: p.user,
      reviewer_authority: "pm",
      decision: "accept",
      reason: `${w} review`,
      reviewed_against_context_revision: 1,
    });
    const thread = randomUUID();
    await insert(pool, "pilot_threads", {
      id: thread,
      project_id: project,
      title: `${w} thread`,
      created_by: p.user,
    });
    await insert(pool, "pilot_thread_messages", {
      id: randomUUID(),
      thread_id: thread,
      author_id: p.user,
      body: `${w} thread message`,
    });
    await insert(pool, "pilot_thread_reads", {
      thread_id: thread,
      user_id: p.user,
      last_read_at: new Date(),
    });
    // Specification.
    const specProposal = randomUUID();
    const spec = {
      graph: j({ w }),
      graph_hash: hex(),
      source_manifest: "{}",
      source_manifest_hash: hex(),
      proposal_digest: hex(),
    };
    await insert(pool, "collab_spec_proposals", {
      id: specProposal,
      ...scope,
      base_revision: 0,
      ...spec,
      submitted_by_user: p.user,
      submitted_via: "user",
    });
    await insert(pool, "collab_spec_revisions", {
      ...scope,
      revision: sequence,
      proposal_id: specProposal,
      ...spec,
      approved_by_user: p.user,
    });
    await insert(pool, "collab_check_profiles", {
      id: randomUUID(),
      ...scope,
      profile: j({
        profileId: `${w}.profile`,
        commands: [{ checkId: `${w}.check`, argv: [`${w} check argv`] }],
      }),
      profile_digest: hex(),
      submitted_by_user: p.user,
    });
    await insert(pool, "collab_spec_documents", {
      ...scope,
      sha256: hex(),
      content: `${w} document`,
      byte_size: 1,
      created_by: p.user,
    });
    await insert(pool, "collab_spec_drafts", {
      id: randomUUID(),
      ...scope,
      author_user_id: p.user,
      base_revision: 0,
      title: `${w} draft`,
      graph: j({ w }),
    });
    await insert(pool, "collab_lead_appointments", {
      id: randomUUID(),
      ...scope,
      lead_user_id: p.user,
      appointed_by: p.user,
      reason: "appointed",
    });
    if (mine) await insert(pool, "collab_project_leads", { ...scope, lead_user_id: p.user });
    else {
      await insert(pool, "pilot_project_access_requests", {
        id: randomUUID(),
        project_id: project,
        user_id: p.user,
        requested_role: "viewer",
        message: `${w} access`,
      });
    }

    // Company.
    const team = randomUUID();
    await insert(pool, "pilot_teams", { id: team, organization_id: org, name: `${w} team` });
    await insert(pool, "pilot_team_members", {
      team_id: team,
      organization_id: org,
      user_id: p.user,
    });
    await insert(pool, "pilot_team_managers", {
      team_id: team,
      organization_id: org,
      user_id: p.user,
    });
    await pool.query(
      `INSERT INTO pilot_settings (scope, scope_id, settings)
       VALUES ('team', $1, $3), ('user', $2, $3) ON CONFLICT DO NOTHING`,
      [team, p.user, j({ w: mine ? "personal" : w })],
    );
    for (const [kind, id] of [
      ["company", org],
      ["project", project],
    ]) {
      await insert(pool, "pilot_settings_history", {
        id: randomUUID(),
        scope: kind,
        scope_id: id,
        before: "{}",
        after: j({ w }),
        changed_by: p.user,
      });
    }
    await insert(pool, "pilot_operator_actions", {
      id: randomUUID(),
      organization_id: org,
      actor_user_id: p.user,
      target_user_id: p.user,
      action: "sessions.revoked",
    });
    await insert(pool, "pilot_company_history", {
      id: randomUUID(),
      organization_id: org,
      actor_user_id: p.user,
      action: "team.created",
      team_id: randomUUID(),
    });
  }
  await insert(pool, "pilot_project_access_requests", {
    id: randomUUID(),
    project_id: project,
    user_id: author.user,
    requested_role: "member",
    message: `${author.word} access`,
    state: "declined",
    decided_by: other.user,
    decided_at: new Date(),
  });
  return { org, project, ws, room, author, other, marks, privateFile, blob, sharedUpload };
}

/** Every file under `dir`, path → text. */
function contents(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const name of readdirSync(dir, { recursive: true, encoding: "utf8" }).toSorted()) {
    const path = join(dir, name);
    if (statSync(path).isFile()) out.set(name, readFileSync(path, "utf8"));
  }
  return out;
}

const all = (files: Map<string, string>) => [...files.values()].join("\n");

const rowsOf = (files: Map<string, string>, table: string): Record<string, any>[] =>
  (files.get(`tables/${table}.jsonl`) ?? "")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, any>);

async function rowHashes(pool: Pool): Promise<Record<string, string[]>> {
  const tables = await pool.query<{ t: string }>(
    "SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY 1",
  );
  const out: Record<string, string[]> = {};
  for (const { t } of tables.rows) {
    out[t] = (
      await pool.query<{ h: string }>(`SELECT md5(x::text) AS h FROM "${t}" x ORDER BY 1`)
    ).rows.map((r) => r.h);
  }
  return out;
}

describe.skipIf(DATABASE_URL === "")("the operator export", () => {
  let pool: Pool;
  let root: string;
  let dataDir: string;
  let north: Tenant;
  let south: Tenant;
  /** The author of both tenants' work: one person in two companies. */
  const shared = randomUUID();
  /** A second North project the shared person was removed from. */
  let removed: Tenant;
  let n = 0;
  const target = () => join(root, `out-${String((n += 1))}`);

  const run = async (
    kind: ExportOptions["kind"],
    id: string,
    extra: Partial<ExportOptions> = {},
  ): Promise<{ out: string; manifest: ExportManifest; files: Map<string, string> }> => {
    const out = target();
    const manifest = await exportData(pool, { kind, id, out, dataDir, ...extra });
    return { out, manifest, files: contents(out) };
  };

  beforeAll(async () => {
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    await pool.query("DROP SCHEMA IF EXISTS public CASCADE");
    await pool.query("CREATE SCHEMA public");
    await migrate(pool);
    root = mkdtempSync(join(tmpdir(), "cc021-export-"));
    dataDir = join(root, "data");
    await person(pool, shared, "sharedperson");
    north = await seed(pool, dataDir, "north", shared);
    south = await seed(pool, dataDir, "south", shared);
    removed = await seed(pool, dataDir, "gone", shared);
    // `gone` becomes a second North project that the shared person has left.
    await pool.query("UPDATE pilot_projects SET organization_id = $2 WHERE id = $1", [
      removed.project,
      north.org,
    ]);
    await pool.query(
      "UPDATE pilot_membership_records SET removed_at = now() WHERE project_id = $1 AND user_id = $2",
      [removed.project, shared],
    );
  }, 60_000);

  afterAll(async () => {
    if (root !== undefined) rmSync(root, { recursive: true, force: true });
    await pool?.end();
  }, 60_000);

  test("the map names every table, once, and no table that does not exist", async () => {
    const tables = (
      await pool.query<{ t: string }>(
        "SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public'",
      )
    ).rows.map((r) => r.t);
    const mapped = DATA_MAP.map((e) => e.table);
    expect(mapped.toSorted()).toEqual(tables.toSorted());
    expect(new Set(mapped).size).toBe(mapped.length);
  });

  test("a company export holds a row of every tenant table and nothing of the other company", async () => {
    const before = await rowHashes(pool);
    const { out, manifest, files } = await run("company", north.org);
    expect(manifest.problems).toEqual([]);
    expect(manifest.complete).toBe(true);
    for (const e of DATA_MAP) {
      // Browser sessions are a person's, never a company's.
      if (e.tenant !== null) {
        const some = e.table !== "pilot_sessions";
        expect([e.table, manifest.rows[e.table]! > 0]).toEqual([e.table, some]);
      }
    }
    const text = all(files);
    for (const mark of south.marks) expect([mark, text.includes(mark)]).toEqual([mark, false]);
    // The shared person's sign-in state and own settings are theirs, not this company's.
    expect(rowsOf(files, "pilot_settings").filter((r) => r.scope === "user")).toEqual([]);
    expect(text).not.toContain("-login:10.0.0.1");
    expect(rowsOf(files, "pilot_sessions")).toEqual([]);
    for (const own of [north, removed]) {
      expect(text).toContain(`${own.author.word} note body`);
      expect(files.get(`blobs/${own.ws}/${sha(`${own.author.word} source\n`)}`)).toBeDefined();
    }
    // Every file but the manifest is listed with its own hash, 0600 in 0700 directories.
    const listed = new Map(manifest.files.map((f) => [f.path, f]));
    expect([...listed.keys()].toSorted()).toEqual(
      [...files.keys()].filter((f) => f !== "manifest.json"),
    );
    for (const [path, f] of listed) {
      const bytes = readFileSync(join(out, path));
      expect([path, sha(bytes), bytes.length]).toEqual([path, f.sha256, f.bytes]);
    }
    for (const name of ["", ...readdirSync(out, { recursive: true, encoding: "utf8" })]) {
      const stat = statSync(join(out, name));
      expect([name, stat.mode & 0o777]).toEqual([name, stat.isDirectory() ? 0o700 : 0o600]);
    }
    // The only change to the database: one activity row per project read.
    expect(manifest.auditRecords).toBe(2);
    const after = await rowHashes(pool);
    expect(after.pilot_activity).toHaveLength(before.pilot_activity!.length + 2);
    expect(after.pilot_activity).toEqual(expect.arrayContaining(before.pilot_activity!));
    expect({ ...after, pilot_activity: [] }).toEqual({ ...before, pilot_activity: [] });
    const audit = await pool.query(
      "SELECT actor_label, detail FROM pilot_activity WHERE subject_ref = $1",
      [`export:${manifest.exportId}`],
    );
    expect(audit.rows).toHaveLength(2);
    expect(audit.rows[0].actor_label).toMatch(/^server operator \(.+\)$/);
    // No counts: a row is read by one project's members, and totals would be the company's.
    for (const row of audit.rows) {
      expect(row.detail).toEqual({ scope: "company", scopeId: north.org });
    }
    expect(JSON.stringify(audit.rows)).not.toContain("word");
  });

  test("a project export holds that project only", async () => {
    const { manifest, files } = await run("project", north.project);
    expect(manifest.complete).toBe(true);
    expect(manifest.auditRecords).toBe(1);
    const text = all(files);
    for (const mark of [...south.marks, removed.project, removed.ws, removed.room, "goneword"]) {
      expect([mark, text.includes(mark)]).toEqual([mark, false]);
    }
    expect(text).toContain(`${north.other.word} thread message`);
    expect(rowsOf(files, "pilot_company_members")).toEqual([]);
    expect(rowsOf(files, "pilot_organizations")).toEqual([]);
  });

  test("a company or project export holds back what a PM cannot read", async () => {
    for (const [kind, id] of [
      ["company", north.org],
      ["project", north.project],
    ] as const) {
      const { files } = await run(kind, id);
      const text = all(files);
      for (const held of [
        " reset",
        " team share",
        " runner log",
        " check argv",
        "-roles-name.txt",
        " roles upload bytes",
      ]) {
        const phrase = `${north.author.word}${held}`;
        expect([kind, held, text.includes(phrase)]).toEqual([kind, held, false]);
      }
      // What a PM does read stays.
      expect(text).toContain(`${north.author.word} setup reason`);
      expect(text).toContain(`${north.author.word}.check`);
      expect(text).toContain(`${north.author.word} note body`);
      expect(text).toContain(`${north.author.word} message`); // a message to the whole room
    }
    // The person's own export keeps all of theirs.
    const mine = all((await run("person", shared)).files);
    for (const kept of [" reset", " team share body", " check argv", " roles upload bytes"]) {
      expect([kept, mine.includes(`${north.author.word}${kept}`)]).toEqual([kept, true]);
    }
  });

  test("only the verifier and pairing columns, and the server's blob path, are left out", async () => {
    const leftOut = {
      pilot_device_pairings: ["user_code", "poll_secret_sha256"],
      pilot_devices: ["credential_sha256"],
      pilot_sessions: ["token_sha256"],
      pilot_users: ["password_hash"],
      session_snapshots: ["blobs_dir"],
    };
    for (const [kind, id] of [
      ["company", north.org],
      ["project", north.project],
      ["person", shared],
    ] as const) {
      const { manifest, files } = await run(kind, id);
      expect([kind, manifest.leftOutColumns]).toEqual([kind, leftOut]);
      expect(all(files)).not.toContain(dataDir);
    }
    // Who a role-shared note or upload is for.
    const mine = (await run("person", shared)).files;
    expect(rowsOf(mine, "pilot_files").map((f) => f.audience_role_keys)).toContainEqual(["design"]);
    for (const row of rowsOf(mine, "pilot_notes")) expect(row).toHaveProperty("audience_role_keys");
  });

  test("a PM's note to a team is not held back, and only changed rows are counted", async () => {
    const note = randomUUID();
    await insert(pool, "pilot_notes", {
      id: note,
      project_id: north.project,
      title: "pm team note",
      body: "pm-team-note-body",
      audience_kind: "team",
      audience_team_id: randomUUID(),
      author_id: shared,
      author_authority: "pm",
    });
    try {
      const { manifest, files } = await run("project", north.project);
      expect(all(files)).toContain("pm-team-note-body");
      expect(manifest.heldBack).toEqual({
        attempt_results: 2,
        collab_check_profiles: 2,
        collab_session_resets: 2,
        pilot_activity: 4, // the private and the role-shared upload of each person
        pilot_files: 4,
        pilot_notes: 2,
      });
      // With nothing to remove, a row is not counted.
      await pool.query("UPDATE attempt_results SET result = result - 'logs'");
      const again = await run("project", north.project);
      expect(again.manifest.heldBack).not.toHaveProperty("attempt_results");
    } finally {
      await pool.query("DELETE FROM pilot_notes WHERE id = $1", [note]);
    }
  });

  test("a person a row names who is no longer a member is exported by name only", async () => {
    const left = randomUUID();
    const operator = randomUUID();
    await person(pool, left, "departed-author");
    await person(pool, operator, "support-operator");
    const note = randomUUID();
    const action = randomUUID();
    await insert(pool, "pilot_notes", {
      id: note,
      project_id: north.project,
      title: "t",
      body: "b",
      audience_kind: "project",
      author_id: left,
      author_authority: "pm",
    });
    await insert(pool, "pilot_operator_actions", {
      id: action,
      organization_id: north.org,
      actor_user_id: operator,
      action: "sessions.revoked",
    });
    try {
      const users = rowsOf((await run("company", north.org)).files, "pilot_users");
      expect(users.find((u) => u.id === left)).toEqual({
        id: left,
        display_name: "departed-author",
      });
      expect(users.find((u) => u.id === operator)).toEqual({
        id: operator,
        display_name: "support-operator",
      });
      expect(users.filter((u) => u.id === shared)).toHaveLength(1);
      // A person export names no one else.
      expect(rowsOf((await run("person", shared)).files, "pilot_users").map((u) => u.id)).toEqual([
        shared,
      ]);
    } finally {
      await pool.query("DELETE FROM pilot_notes WHERE id = $1", [note]);
      await purgeAudit(pool, "DELETE FROM pilot_operator_actions WHERE id = $1", [action]);
      await pool.query("DELETE FROM pilot_users WHERE id = ANY ($1::uuid[])", [[left, operator]]);
    }
  });

  test("someone only the activity log names is exported too", async () => {
    const actor = randomUUID();
    const row = randomUUID();
    await person(pool, actor, "departed-actor");
    await insert(pool, "pilot_activity", {
      id: row,
      project_id: north.project,
      action: "note.published",
      actor_kind: "user",
      actor_id: actor,
      actor_label: "departed-actor",
      subject_ref: `note:${randomUUID()}`,
    });
    try {
      const users = rowsOf((await run("project", north.project)).files, "pilot_users");
      expect(users.find((u) => u.id === actor)).toEqual({
        id: actor,
        display_name: "departed-actor",
      });
    } finally {
      await purgeAudit(pool, "DELETE FROM pilot_activity WHERE id = $1", [row]);
      await pool.query("DELETE FROM pilot_users WHERE id = $1", [actor]);
    }
  });

  // 3: the wrong directory, though it exists.
  test("a data directory that is not the one the snapshots were stored in fails the run", async () => {
    for (const wrong of [root, join(dataDir, "collab")]) {
      for (const [kind, id] of [
        ["company", north.org],
        ["project", north.project],
        ["person", shared],
      ] as const) {
        const out = target();
        await expect(exportData(pool, { kind, id, out, dataDir: wrong })).rejects.toThrow(
          "was stored in",
        );
        expect(existsSync(out)).toBe(false);
      }
    }
    // Reached through a link, it is the same directory.
    const link = join(root, "data-link");
    symlinkSync(dataDir, link);
    try {
      const out = target();
      const manifest = await exportData(pool, {
        kind: "company",
        id: north.org,
        out,
        dataDir: link,
      });
      expect(manifest.complete).toBe(true);
    } finally {
      rmSync(link);
    }
  });

  // 4: a room's store pointed at something else, still inside the data directory.
  test("a room's blob directory linked elsewhere fails the run", async () => {
    const blobs = join(dataDir, "collab", north.ws, "blobs");
    const away = join(root, "kept");
    for (const [elsewhere, snapshots] of [
      [join(dataDir, "collab", south.ws, "blobs"), true],
      // A room with retained uploads and no snapshot has only this check.
      [join(dataDir, "collab", south.ws, "blobs"), false],
      // Nothing at the other end: it would read as a room with no uploads.
      [join(root, "nowhere"), false],
    ] as const) {
      renameSync(blobs, away);
      symlinkSync(elsewhere, blobs);
      const saved = await pool.query(
        "SELECT to_jsonb(s) AS row FROM session_snapshots s WHERE project_id = $1",
        [north.ws],
      );
      try {
        if (!snapshots) {
          await pool.query("DELETE FROM collab_contribution_views WHERE project_id = $1", [
            north.ws,
          ]);
          await pool.query("DELETE FROM collab_contributions WHERE project_id = $1", [north.ws]);
          await pool.query("DELETE FROM session_snapshots WHERE project_id = $1", [north.ws]);
        }
        const out = target();
        await expect(
          exportData(pool, { kind: "project", id: north.project, out, dataDir }),
        ).rejects.toThrow("blob directory");
        expect(existsSync(out)).toBe(false);
      } finally {
        rmSync(blobs);
        renameSync(away, blobs);
        if (!snapshots) {
          for (const r of saved.rows) {
            await pool.query(
              "INSERT INTO session_snapshots SELECT * FROM jsonb_populate_record(NULL::session_snapshots, $1)",
              [r.row],
            );
          }
        }
      }
    }
  });

  // 2: a rule that reads another table finds the one row, never the installation's list.
  test("a hold-back rule looks up the row it names by id", async () => {
    await pool.query(
      `INSERT INTO collab_messages (id, room_id, seq, from_participant_id, to_kind,
          to_participant_id, audience_participant_ids, kind, body, refs, created_at)
       SELECT gen_random_uuid(), $1, 1000 + n, $2, 'participant', $2, ARRAY[$2::uuid], 'info', 'x',
          '[]', now() FROM generate_series(1, 20000) n`,
      [south.room, south.author.participant],
    );
    await pool.query(
      `INSERT INTO pilot_files (id, project_id, filename, media_type, byte_size, sha256,
          storage_name, uploader_id)
       SELECT gen_random_uuid(), $1, 'bulk', 'text/plain', 0, 'x', 'bulk-' || n, $2
         FROM generate_series(1, 20000) n`,
      [south.project, shared],
    );
    try {
      await pool.query("ANALYZE collab_messages, pilot_files, collab_events, pilot_activity");
      for (const [table, rule, read] of [
        ["collab_events", TENANT_HELD_BACK.collab_events!, "collab_messages"],
        ["pilot_activity", ACTIVITY, "pilot_files"],
      ] as const) {
        const plan = await pool.query(
          `EXPLAIN (FORMAT JSON) WITH x_own_users AS (SELECT NULL::uuid AS id WHERE false)
           SELECT CASE WHEN ${rule.when} THEN 1 END FROM ${table}`,
        );
        const scans: string[] = [];
        const walk = (node: Record<string, any>): void => {
          if (node["Relation Name"] === read) scans.push(String(node["Node Type"]));
          for (const child of node.Plans ?? []) walk(child as Record<string, any>);
        };
        walk(plan.rows[0]["QUERY PLAN"][0].Plan);
        expect([read, scans.length > 0, scans.filter((s) => !s.startsWith("Index"))]).toEqual([
          read,
          true,
          [],
        ]);
      }
    } finally {
      await pool.query("DELETE FROM collab_messages WHERE seq > 1000 AND body = 'x'");
      await pool.query("DELETE FROM pilot_files WHERE filename = 'bulk'");
    }
  }, 60_000);

  test("more rows, uploads and blobs than one page are all exported", async () => {
    const N = 137;
    const blobs = join(dataDir, "collab", north.ws, "blobs");
    const thread = randomUUID();
    await insert(pool, "pilot_threads", {
      id: thread,
      project_id: north.project,
      title: "paged",
      created_by: shared,
    });
    const hashes: string[] = [];
    for (let i = 0; i < N; i += 1) {
      await insert(pool, "pilot_thread_messages", {
        id: randomUUID(),
        thread_id: thread,
        author_id: shared,
        body: `paged ${String(i)}`,
      });
      const text = `paged upload ${String(i)}\n`;
      writeAt(join(dataDir, "files", `paged-${String(i)}.bin`), text);
      await insert(pool, "pilot_files", {
        id: randomUUID(),
        project_id: north.project,
        filename: `paged-${String(i)}.txt`,
        media_type: "text/plain",
        byte_size: text.length,
        sha256: sha(text),
        storage_name: `paged-${String(i)}.bin`,
        uploader_id: shared,
      });
      const source = `paged source ${String(i)}\n`;
      writeAt(join(blobs, sha(source)), source);
      hashes.push(sha(source));
      await insert(pool, "session_snapshots", {
        project_id: north.ws,
        session_id: `pt.${north.author.participant}`,
        sequence: i + 2,
        manifest_hash: sha(`m${String(i)}`),
        epoch_id: "epoch.1",
        base_commit: hex(20),
        spec_revision: 1,
        intent_revision: 1,
        manifest: j({ files: [{ operation: "upsert", sha256: sha(source), size: source.length }] }),
        blobs_dir: blobs,
      });
    }
    try {
      const { manifest, files } = await run("person", shared);
      expect(manifest.complete).toBe(true);
      const messages = await pool.query<{ id: string }>(
        `SELECT m.id::text FROM pilot_thread_messages m JOIN pilot_threads t ON t.id = m.thread_id
          WHERE m.author_id = $1
            AND t.project_id IN (SELECT project_id FROM pilot_memberships WHERE user_id = $1)
          ORDER BY m.id`,
        [shared],
      );
      expect(
        rowsOf(files, "pilot_thread_messages")
          .map((m) => m.id)
          .toSorted(),
      ).toEqual(messages.rows.map((m) => m.id));
      expect([...files.keys()].filter((f) => f.startsWith("files/")).length).toBeGreaterThan(N);
      for (const h of hashes) expect(files.has(`blobs/${north.ws}/${h}`)).toBe(true);
    } finally {
      await pool.query("DELETE FROM pilot_thread_messages WHERE thread_id = $1", [thread]);
      await pool.query("DELETE FROM pilot_threads WHERE id = $1", [thread]);
      await pool.query("DELETE FROM pilot_files WHERE storage_name LIKE 'paged-%'");
      await pool.query("DELETE FROM session_snapshots WHERE base_commit <> '' AND sequence > 1");
      for (const h of hashes) rmSync(join(blobs, h), { force: true });
    }
  });

  test("an export outlasts the server's statement and idle bounds", async () => {
    for (const bound of ["statement_timeout", "idle_in_transaction_session_timeout"] as const) {
      const bounded = new pg.Pool({ connectionString: DATABASE_URL, [bound]: 250 });
      bounded.on("error", () => undefined);
      bounded.on("connect", (c) => c.on("error", () => undefined));
      const lock = await pool.connect();
      try {
        // A statement that waits past the bound, and a pause between statements past it.
        await lock.query("BEGIN");
        await lock.query("LOCK TABLE pilot_notes IN ACCESS EXCLUSIVE MODE");
        const unlocked = new Promise((done) => setTimeout(done, 700)).then(() =>
          lock.query("ROLLBACK"),
        );
        const manifest = await exportData(bounded, {
          kind: "project",
          id: north.project,
          out: target(),
          dataDir,
          afterTable: async (t) => {
            if (t === "pilot_notes") await new Promise((done) => setTimeout(done, 700));
          },
        });
        await unlocked;
        expect([bound, manifest.complete]).toEqual([bound, true]);
      } finally {
        lock.release();
        await bounded.end();
      }
    }
  }, 30_000);

  test("a data directory that is absent or a file is refused before anything is written", async () => {
    const file = join(root, "not-a-directory");
    writeFileSync(file, "x");
    for (const dir of [join(root, "nowhere"), file]) {
      const out = target();
      await expect(
        exportData(pool, { kind: "company", id: north.org, out, dataDir: dir }),
      ).rejects.toThrow("data directory");
      expect(existsSync(out)).toBe(false);
    }
  });

  test("a room's blob directory that is gone is reported, file by file", async () => {
    const dir = join(dataDir, "collab", north.ws, "blobs");
    const away = join(root, "moved-away");
    renameSync(dir, away);
    try {
      const out = target();
      expect(await cli(["--project", north.project, "--out", out]).exit).toBe(1);
      const manifest = JSON.parse(
        readFileSync(join(out, "manifest.json"), "utf8"),
      ) as ExportManifest;
      expect(manifest.complete).toBe(false);
      expect(manifest.problems.map((p) => p.problem)).toEqual(["missing", "missing"]);
    } finally {
      renameSync(away, dir);
    }
  });

  test("altered bytes, links and paths out of the data directory are left out and reported", async () => {
    const source = readFileSync(north.blob.path);
    const secret = join(root, "outside.txt");
    writeFileSync(secret, "OUTSIDE-THE-DATA-DIRECTORY");
    const blobs = join(dataDir, "collab", north.ws, "blobs");
    const linked = sha("OUTSIDE-THE-DATA-DIRECTORY");
    const escaping = randomUUID();
    const folder = sha("a folder");
    try {
      writeFileSync(north.blob.path, "ALTERED-BYTES");
      symlinkSync(secret, join(blobs, linked));
      mkdirSync(join(blobs, folder));
      await insert(pool, "pilot_files", {
        id: escaping,
        project_id: north.project,
        filename: "x.txt",
        media_type: "text/plain",
        byte_size: 1,
        sha256: linked,
        storage_name: "../../outside.txt",
        uploader_id: shared,
        visibility: "shared",
        audience_kind: "project",
        shared_by: shared,
        shared_by_authority: "pm",
        shared_at: new Date(),
      });
      const { manifest, files } = await run("project", north.project);
      expect(manifest.complete).toBe(false);
      expect(manifest.problems.map((p) => [p.problem, p.path]).toSorted()).toEqual(
        [
          ["mismatch", `blobs/${north.ws}/${north.blob.sha}`],
          ["not_a_file", `blobs/${north.ws}/${folder}`],
          ["not_a_file", `blobs/${north.ws}/${linked}`],
          ["outside", `files/${escaping}`],
        ].toSorted(),
      );
      const text = all(files);
      expect(text).not.toContain("ALTERED-BYTES");
      expect(text).not.toContain("OUTSIDE-THE-DATA-DIRECTORY");
      expect([...files.keys()].filter((f) => f.endsWith(".partial"))).toEqual([]);
    } finally {
      writeFileSync(north.blob.path, source);
      rmSync(join(blobs, linked), { force: true });
      rmSync(join(blobs, folder), { recursive: true, force: true });
      await pool.query("DELETE FROM pilot_files WHERE id = $1", [escaping]);
    }
  });

  test("a table the map does not know fails the run by name; the restore's table is known", async () => {
    await pool.query("CREATE TABLE cocurrent_restore_overrides (detail text)");
    try {
      const { manifest } = await run("project", north.project);
      expect(manifest.notExported).toContain("cocurrent_restore_overrides");
      await pool.query("CREATE TABLE pilot_surprises (body text)");
      const out = target();
      await expect(
        exportData(pool, { kind: "project", id: north.project, out, dataDir }),
      ).rejects.toThrow("pilot_surprises");
      expect(existsSync(out)).toBe(false);
    } finally {
      await pool.query("DROP TABLE IF EXISTS pilot_surprises, cocurrent_restore_overrides");
    }
  });

  test("a manifest that cannot be written leaves no audit row", async () => {
    const audits = "SELECT count(*)::int AS n FROM pilot_activity WHERE action = 'data.exported'";
    const before = (await pool.query(audits)).rows[0].n;
    const out = target();
    await expect(
      exportData(pool, {
        kind: "company",
        id: north.org,
        out,
        dataDir,
        // In the way of the manifest, as a full disk would be.
        afterTable: (t) => {
          if (t === "pilot_users") mkdirSync(join(out, "manifest.json.partial"));
        },
      }),
    ).rejects.toThrow();
    expect(existsSync(join(out, "manifest.json"))).toBe(false);
    expect((await pool.query(audits)).rows[0].n).toBe(before);
  });

  test("a repeated scope or a malformed id is a usage error", async () => {
    for (const args of [
      ["--person", shared, "--person", shared, "--out", target()],
      ["--project", north.project, "--project", south.project, "--out", target()],
      ["--person", shared, "--out", target(), "--out", target()],
      ["--person", "not-a-uuid", "--out", target()],
    ]) {
      expect([args, await cli(args).exit]).toEqual([args, 2]);
    }
  });

  test("a person export is recorded where no colleague reads, and nothing else changes", async () => {
    const before = await rowHashes(pool);
    const { manifest } = await run("person", shared);
    expect(manifest.auditRecords).toBe(1);
    expect(manifest.runBy).toMatch(/^server operator \(.+\)$/);
    expect(manifest.scope).toEqual({ kind: "person", id: shared });
    expect(manifest.snapshotAt).toMatch(/^\d{4}-/);
    const after = await rowHashes(pool);
    expect(after.pilot_operator_actions).toHaveLength(before.pilot_operator_actions!.length + 1);
    expect({ ...after, pilot_operator_actions: [] }).toEqual({
      ...before,
      pilot_operator_actions: [],
    });
    const record = await pool.query(
      `SELECT organization_id, actor_user_id, target_user_id, actor_label
         FROM pilot_operator_actions WHERE action = 'person.exported'
        ORDER BY created_at DESC LIMIT 1`,
    );
    expect(record.rows[0]).toEqual({
      organization_id: null,
      actor_user_id: null,
      target_user_id: shared,
      actor_label: manifest.runBy,
    });
    const out = target();
    const command = cli(["--person", shared, "--out", out]);
    expect(await command.exit).toBe(0);
    expect(command.stderr()).not.toContain("leaves no record");
  });

  test("a person export holds what they wrote where they still are, and no one else's words", async () => {
    const { manifest, files } = await run("person", shared);
    expect(manifest.complete).toBe(true);
    for (const e of DATA_MAP) {
      if (e.person !== null)
        expect([e.table, manifest.rows[e.table]! > 0]).toEqual([e.table, true]);
    }
    const text = all(files);
    for (const t of [north, south]) {
      expect(text).toContain(`${t.author.word} thread message`);
      expect(text).toContain(`${t.author.word} source`);
      expect(text).not.toContain(t.other.word);
    }
    // Removed from that project: only their own membership and access request remain theirs.
    expect(text).not.toContain("goneword-other");
    for (const [path, body] of files) {
      if (
        /membership_records|access_requests|manifest|pilot_(team|company)|operator|settings|rate_limits/.test(
          path,
        )
      )
        continue;
      expect([path, body.includes("goneword-author")]).toEqual([path, false]);
    }
    expect(
      rowsOf(files, "pilot_projects")
        .map((r) => r.id)
        .toSorted(),
    ).toEqual([north.project, south.project].toSorted());
    expect(rowsOf(files, "pilot_users").map((r) => r.id)).toEqual([shared]);
  });

  test("no verifier value is written anywhere, and a new column follows the rule", async () => {
    // Columns of migration 0020 (PR #42), a future verifier and a future plain column.
    await pool.query(`ALTER TABLE session_snapshots ADD COLUMN capture_digest TEXT;
      ALTER TABLE collab_participants ADD COLUMN capture_blocked TEXT;
      ALTER TABLE pilot_devices ADD COLUMN refresh_secret TEXT, ADD COLUMN api_key TEXT,
        ADD COLUMN pin_hash TEXT, ADD COLUMN nickname TEXT`);
    try {
      await pool.query(`UPDATE pilot_devices SET refresh_secret = '${PLANT}-r', api_key = '${PLANT}-k',
          pin_hash = '${PLANT}-p', nickname = 'kept-nickname';
        UPDATE session_snapshots SET capture_digest = 'kept-capture';
        UPDATE collab_participants SET capture_blocked = 'kept-blocked'`);
      for (const [kind, id] of [
        ["company", north.org],
        ["project", north.project],
        ["person", shared],
      ] as const) {
        const { manifest, files } = await run(kind, id);
        const text = all(files);
        expect([kind, text.includes(PLANT)]).toEqual([kind, false]);
        expect(text).toContain("kept-nickname");
        expect(text).toContain("kept-capture");
        expect(text).toContain("kept-blocked");
        expect(manifest.leftOutColumns.pilot_devices).toEqual([
          "credential_sha256",
          "refresh_secret",
          "api_key",
          "pin_hash",
        ]);
      }
    } finally {
      await pool.query(`ALTER TABLE session_snapshots DROP COLUMN capture_digest;
        ALTER TABLE collab_participants DROP COLUMN capture_blocked;
        ALTER TABLE pilot_devices DROP COLUMN refresh_secret, DROP COLUMN api_key,
          DROP COLUMN pin_hash, DROP COLUMN nickname`);
    }
  });

  test("a private upload is listed without name or bytes, except in its owner's export", async () => {
    for (const [kind, id] of [
      ["company", north.org],
      ["project", north.project],
    ] as const) {
      const { manifest, files } = await run(kind, id);
      const listed = rowsOf(files, "pilot_files").find((r) => r.id === north.privateFile.id);
      expect(listed).toEqual({
        id: north.privateFile.id,
        project_id: north.project,
        byte_size: north.privateFile.text.length,
        uploader_id: shared,
        visibility: "private",
      });
      const text = all(files);
      expect(text).not.toContain("-private-name.txt");
      expect(text).not.toContain("private upload bytes");
      expect(text).not.toContain(sha(north.privateFile.text));
      expect(files.has(`files/${north.privateFile.id}`)).toBe(false);
      expect(manifest.uploadsListedOnly).toBeGreaterThanOrEqual(2);
      // Shared uploads are whole.
      expect(text).toContain(`${north.author.word} shared upload bytes`);
      expect(text).toContain(`${north.author.word}-shared-name.txt`);
    }
    const mine = await run("person", shared);
    expect(mine.files.get(`files/${north.privateFile.id}`)).toBe(north.privateFile.text);
    expect(all(mine.files)).toContain(north.privateFile.name);
    expect(mine.manifest.uploadsListedOnly).toBe(0);
    const theirs = await run("person", north.other.user);
    expect(all(theirs.files)).not.toContain(north.author.word);
  });

  test("a missing or altered stored file is reported and the command exits non-zero", async () => {
    const source = readFileSync(north.blob.path);
    const upload = readFileSync(north.sharedUpload);
    try {
      writeFileSync(north.blob.path, "tampered");
      rmSync(north.sharedUpload);
      const out = target();
      expect(await cli(["--project", north.project, "--out", out]).exit).toBe(1);
      const manifest = JSON.parse(
        readFileSync(join(out, "manifest.json"), "utf8"),
      ) as ExportManifest;
      expect(manifest.complete).toBe(false);
      expect(manifest.problems.map((p) => [p.problem, p.path.split("/")[0]]).toSorted()).toEqual([
        ["mismatch", "blobs"],
        ["missing", "files"],
      ]);
      rmSync(north.blob.path);
      const gone = await run("project", north.project);
      expect(gone.manifest.problems.map((p) => p.problem)).toEqual(["missing", "missing"]);
    } finally {
      writeFileSync(north.blob.path, source);
      writeFileSync(north.sharedUpload, upload);
    }
  });

  test("a retained blob that no snapshot names is exported with the tenant", async () => {
    const orphan = "uploaded, never admitted\n";
    const path = join(dataDir, "collab", north.ws, "blobs", sha(orphan));
    writeFileSync(path, orphan);
    try {
      expect(all((await run("project", north.project)).files)).toContain(orphan);
      expect(all((await run("person", shared)).files)).not.toContain(orphan);
    } finally {
      rmSync(path);
    }
  });

  const cli = (args: string[]) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: {
        ...process.env,
        COCURRENT_DATABASE_URL: DATABASE_URL,
        COCURRENT_PILOT_DATA_DIR: dataDir,
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    const exit = new Promise<number | string | null>((done) => {
      child.on("exit", (code, signal) => done(signal ?? code));
    });
    return { child, exit, stderr: () => stderr };
  };

  test("the command: success, usage, an unknown id and an existing directory", async () => {
    const out = target();
    expect(await cli(["--person", shared, "--out", out]).exit).toBe(0);
    expect(existsSync(join(out, "manifest.json"))).toBe(true);
    const before = contents(out);
    expect(await cli(["--person", shared, "--out", out]).exit).toBe(1);
    expect(contents(out)).toEqual(before);
    const empty = target();
    mkdirSync(empty);
    await expect(
      exportData(pool, { kind: "project", id: north.project, out: empty, dataDir }),
    ).rejects.toThrow("EEXIST");
    expect(readdirSync(empty)).toEqual([]);
    const unknown = target();
    expect(await cli(["--company", randomUUID(), "--out", unknown]).exit).toBe(1);
    expect(existsSync(unknown)).toBe(false);
    for (const args of [
      ["--out", target()],
      ["--person", shared],
      ["--person", shared, "--company", north.org, "--out", target()],
      ["--person", shared, "--out", target(), "--force"],
    ]) {
      expect(await cli(args).exit).toBe(2);
    }
  });

  test("a failed or killed run leaves no manifest", async () => {
    const out = target();
    const audits = "SELECT count(*)::int AS n FROM pilot_activity WHERE action = 'data.exported'";
    const before = (await pool.query(audits)).rows[0].n;
    await expect(
      exportData(pool, {
        kind: "company",
        id: north.org,
        out,
        dataDir,
        afterTable: (t) => {
          if (t === "collab_messages") throw new Error("disk full");
        },
      }),
    ).rejects.toThrow("disk full");
    expect(existsSync(join(out, "tables/collab_acks.jsonl"))).toBe(true);
    expect(existsSync(join(out, "manifest.json"))).toBe(false);

    // Held on the last table, then killed.
    const lock = await pool.connect();
    const killed = target();
    try {
      await lock.query("BEGIN");
      await lock.query("LOCK TABLE pilot_users IN ACCESS EXCLUSIVE MODE");
      const held = cli(["--company", north.org, "--out", killed]);
      const reached = join(killed, "tables/pilot_sessions.jsonl");
      for (let i = 0; i < 400 && !existsSync(reached); i += 1) {
        await new Promise((done) => setTimeout(done, 50));
      }
      expect(existsSync(reached)).toBe(true);
      held.child.kill("SIGKILL");
      expect(await held.exit).toBe("SIGKILL");
    } finally {
      await lock.query("ROLLBACK");
      lock.release();
    }
    expect(existsSync(join(killed, "manifest.json"))).toBe(false);
    expect((await pool.query(audits)).rows[0].n).toBe(before);
  });

  test("rows written during the export do not appear in any part of it", async () => {
    const thread = randomUUID();
    const late = "written-during-the-export";
    const { manifest, files } = await run("project", north.project, {
      // After the messages, before the threads they belong to.
      afterTable: async (t) => {
        if (t !== "pilot_thread_messages") return;
        await insert(pool, "pilot_threads", {
          id: thread,
          project_id: north.project,
          title: late,
          created_by: shared,
        });
        await insert(pool, "pilot_thread_messages", {
          id: randomUUID(),
          thread_id: thread,
          author_id: shared,
          body: late,
        });
      },
    });
    try {
      expect(manifest.complete).toBe(true);
      expect(all(files)).not.toContain(late);
      const threads = new Set(rowsOf(files, "pilot_threads").map((r) => r.id));
      for (const m of rowsOf(files, "pilot_thread_messages"))
        expect(threads).toContain(m.thread_id);
    } finally {
      await pool.query("DELETE FROM pilot_thread_messages WHERE thread_id = $1", [thread]);
      await pool.query("DELETE FROM pilot_threads WHERE id = $1", [thread]);
    }
  });
});

/** Content made through the product's own routes, so every copy the server keeps of it exists. */
describe.skipIf(DATABASE_URL === "")("the operator export of content made by the product", () => {
  let pool: Pool;
  let fx: M4Fixture;
  let server: Server;
  let root: string;
  let org: string;
  let participants: Record<"p1" | "p2" | "p3", string>;

  const DIRECT = "zebra-quartz-direct-phrase";
  const ROLE = "zebra-quartz-role-phrase";
  const ROOMWIDE = "zebra-quartz-roomwide-phrase";
  const UPLOAD = "zebra-quartz-upload-phrase";
  const UPLOAD_NAME = "zebra-quartz-upload-name.txt";

  beforeAll(async () => {
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    fx = await seedM4(pool);
    server = await startServer(pool);
    root = mkdtempSync(join(tmpdir(), "cc021-product-"));
    org = (
      await pool.query<{ organization_id: string }>(
        "SELECT organization_id FROM pilot_projects WHERE id = $1",
        [fx.project],
      )
    ).rows[0]!.organization_id;
    const room = await fixtureRoom(pool, fx.project);
    participants = { p1: "", p2: "", p3: "" };
    for (const who of ["p1", "p2", "p3"] as const) {
      const joined = await operation(server.origin, fx.devices[who], "project.join", {
        projectId: room.ws,
      });
      expect(joined.status, JSON.stringify(joined.json)).toBe(200);
      participants[who] = String(joined.json.data.binding.sessionId);
    }
    const send = async (from: Device, to: Record<string, unknown>, body: string) => {
      const sent = await operation(server.origin, from, "message", {
        action: "send",
        to,
        kind: "question",
        body,
        refs: { paths: [`${body}/**`] },
      });
      expect(sent.status, JSON.stringify(sent.json)).toBe(200);
      return String(sent.json.data.message.messageId);
    };
    const direct = await send(
      fx.devices.p1,
      { kind: "participant", participantId: participants.p2 },
      DIRECT,
    );
    await send(fx.devices.p1, { kind: "task_role", taskRole: "frontend" }, ROLE);
    await send(fx.devices.p1, { kind: "room" }, ROOMWIDE);
    // The answer to a resolve is stored too.
    const resolved = await operation(server.origin, fx.devices.p2, "message", {
      action: "resolve",
      messageId: direct,
      expectedRevision: 1,
    });
    expect(resolved.status, JSON.stringify(resolved.json)).toBe(200);
    const uploaded = await fetch(`${server.origin}/pilot/v1/projects/${fx.project}/files`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${fx.devices.p1.secret}`,
        "content-type": "text/plain",
        "x-cocurrent-filename": UPLOAD_NAME,
      },
      body: `${UPLOAD}\n`,
    });
    expect(uploaded.status, await uploaded.clone().text()).toBe(201);
  }, 60_000);

  afterAll(async () => {
    await server?.app.close();
    if (root !== undefined) rmSync(root, { recursive: true, force: true });
    await pool?.end();
  }, 60_000);

  const run = async (kind: ExportOptions["kind"], id: string, name: string) => {
    const out = join(root, `${name}-${kind}`);
    const manifest = await exportData(pool, { kind, id, out, dataDir: server.dataDir });
    expect(manifest.problems).toEqual([]);
    return contents(out);
  };

  test("a direct or role message is listed without its text, in every file", async () => {
    // The product really did keep a second copy.
    const copies = await pool.query(
      "SELECT 1 FROM collab_request_ledger WHERE response::text LIKE $1",
      [`%${DIRECT}%`],
    );
    expect(copies.rowCount).toBeGreaterThan(0);
    for (const [kind, id] of [
      ["company", org],
      ["project", fx.project],
    ] as const) {
      const files = await run(kind, id, "messages");
      for (const [path, body] of files) {
        expect([path, body.includes(DIRECT), body.includes(ROLE)]).toEqual([path, false, false]);
      }
      expect(all(files)).toContain(ROOMWIDE);
      const listed = rowsOf(files, "collab_messages").find(
        (m) => m.to_kind === "participant",
      ) as Record<string, any>;
      expect(Object.keys(listed).toSorted()).toEqual(
        [
          "audience_participant_ids",
          "created_at",
          "from_participant_id",
          "id",
          "room_id",
          "seq",
          "to_kind",
          "to_participant_id",
          "to_task_role",
        ].toSorted(),
      );
      expect(`pt.${String(listed.from_participant_id)}`).toBe(participants.p1);
      expect(`pt.${String(listed.to_participant_id)}`).toBe(participants.p2);
    }
    const sender = all(await run("person", fx.devices.p1.userId, "messages"));
    expect(sender).toContain(DIRECT);
    expect(sender).toContain(ROLE);
  });

  test("a held message's kind and state leave no export table but its own row", async () => {
    const held = await pool.query<{ id: string }>(
      "SELECT id::text FROM collab_messages WHERE to_kind <> 'room'",
    );
    expect(held.rows).toHaveLength(2);
    const files = await run("company", org, "events");
    for (const { id } of held.rows) {
      const where = [...files].filter(([, body]) => body.includes(`msg.${id}`)).map(([p]) => p);
      expect(where).toEqual([]);
    }
    const events = rowsOf(files, "collab_events");
    // Two posts and a resolution: nothing but where and when.
    const bare = events.filter((e) => e.type === undefined);
    expect(bare).toHaveLength(3);
    for (const e of bare) {
      expect(Object.keys(e).toSorted()).toEqual(["created_at", "room_id", "seq"]);
    }
    expect(events.filter((e) => String(e.type).startsWith("message.")).map((e) => e.type)).toEqual([
      "message.posted",
    ]);
    const stored = rowsOf(files, "collab_request_ledger").filter((r) => r.operation === "message");
    expect(stored).toHaveLength(4);
    const cut = stored.filter((r) => r.response === undefined);
    expect(cut).toHaveLength(3);
    // No body hash, request id or device to tie the row to a message.
    for (const r of cut) {
      expect(Object.keys(r).toSorted()).toEqual(["created_at", "operation", "room_id"]);
    }
    const manifest = JSON.parse(files.get("manifest.json")!) as ExportManifest;
    expect(manifest.heldBack).toMatchObject({
      collab_messages: 2,
      collab_events: 3,
      collab_request_ledger: 3,
    });
  });

  test("a company made through the product does not export the operator's login name", async () => {
    const operator = randomUUID();
    const admin = randomUUID();
    const password = "correct horse battery staple";
    const LOGIN = "zebra-operator-login";
    for (const [id, login, name, isOperator] of [
      [operator, LOGIN, "Support Person", true],
      [admin, "first-admin", "First Admin", false],
    ] as const) {
      await insert(pool, "pilot_users", {
        id,
        username: login,
        username_key: login,
        display_name: name,
        password_hash: await hashPassword(password),
        is_product_admin: isOperator,
      });
    }
    const headers = { origin: "http://127.0.0.1:1", host: "127.0.0.1:1" };
    const signedIn = await server.app.inject({
      method: "POST",
      url: "/pilot/v1/auth/login",
      headers,
      payload: { username: LOGIN, password },
    });
    const cookie = String(signedIn.headers["set-cookie"]).split(";")[0]!;
    const made = await server.app.inject({
      method: "POST",
      url: "/pilot/v1/organizations",
      headers: { ...headers, cookie },
      payload: { name: "Made Here", firstAdminUserId: admin },
    });
    expect(made.statusCode, made.payload).toBe(201);
    const company = (JSON.parse(made.payload) as { data: { id: string } }).data.id;
    const files = await run("company", company, "made");
    for (const [path, body] of files) expect([path, body.includes(LOGIN)]).toEqual([path, false]);
    expect(rowsOf(files, "pilot_users").find((u) => u.id === operator)).toEqual({
      id: operator,
      display_name: "Support Person",
    });
  });

  test("an uploaded private file is listed without name or bytes, in every file", async () => {
    for (const [kind, id] of [
      ["company", org],
      ["project", fx.project],
    ] as const) {
      const files = await run(kind, id, "uploads");
      for (const [path, body] of files) {
        expect([path, body.includes(UPLOAD), body.includes(UPLOAD_NAME)]).toEqual([
          path,
          false,
          false,
        ]);
      }
    }
    const owner = all(await run("person", fx.devices.p1.userId, "uploads"));
    expect(owner).toContain(UPLOAD);
    expect(owner).toContain(UPLOAD_NAME);
  });
});
