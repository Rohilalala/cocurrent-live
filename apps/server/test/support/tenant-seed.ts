import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Pool } from "pg";

/** One company with a row in every table: the export's and the purge's test data. */

export const hex = (n = 32) => randomBytes(n).toString("hex");
export const sha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");

/** Planted in every verifier column; no export file may contain it. */
export const PLANT = "PLANTEDVERIFIER";

export interface Person {
  readonly user: string;
  readonly member: string;
  readonly device: string;
  readonly participant: string;
  /** In everything this person wrote. */
  readonly word: string;
}

export interface Tenant {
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

export async function insert(
  pool: Pool,
  table: string,
  row: Record<string, unknown>,
): Promise<void> {
  const names = Object.keys(row);
  await pool.query(
    `INSERT INTO ${table} (${names.join(", ")}) VALUES (${names.map((_, i) => `$${String(i + 1)}`).join(", ")})`,
    Object.values(row),
  );
}

export async function person(pool: Pool, user: string, name: string): Promise<void> {
  await insert(pool, "pilot_users", {
    id: user,
    username: name,
    username_key: name.toLowerCase(),
    display_name: name,
    password_hash: `scrypt$${PLANT}-password-${hex(4)}`,
  });
}

export const j = (v: unknown) => JSON.stringify(v);

export function writeAt(path: string, text: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
}

/** A company with one project and room; `author` and `other` each own a row in every table. */
export async function seed(
  pool: Pool,
  dataDir: string,
  tag: string,
  authorUser: string,
): Promise<Tenant> {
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
      result: j({
        logs: `${w} runner log`,
        output: `${w} check output`,
        checks: [],
        setupReason: `${w} setup reason`,
      }),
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
    await insert(pool, "collab_changes", {
      room_id: room,
      participant_id: p.participant,
      sequence: 1,
      files: j([{ path: `${w}.ts`, start: null }]),
    });
    await insert(pool, "collab_versions", {
      room_id: room,
      participant_id: p.participant,
      path: `${w}.ts`,
      saved: hex(),
      file: hex(),
      sequence: 1,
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
  const [first, second] = [author.participant, other.participant].toSorted() as [string, string];
  const pair = { room_id: room, participant_a: first, participant_b: second };
  await insert(pool, "collab_pairs", { ...pair, a_sequence: 1, b_sequence: 1, left_out: [`${tag}word.lock`] });
  await insert(pool, "collab_findings", {
    ...pair,
    key: `${tag}word key`,
    kind: "lines",
    cause: first,
    cause_file: `${tag}word.ts`,
    effect_file: `${tag}word.ts`,
    gone: false,
    a_sequence: 1,
    b_sequence: 1,
    sides: j({ [`${tag}word.ts`]: [[hex(), true], [hex(), true]] }),
  });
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

export async function rowHashes(pool: Pool): Promise<Record<string, string[]>> {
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
