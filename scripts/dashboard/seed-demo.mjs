/**
 * LABELLED FIXTURE for the company dashboard (docs/company-dashboard/PLAN.md Task 1.7).
 *
 * Seeds an EMPTY, disposable database with: the Cocurrent operator; North Labs (a company admin
 * who is in no project; Billing Platform with a PM, an engineer approver, an engineer and a viewer,
 * two approved revisions of the account demo graph; Mobile App with nothing approved); South Works
 * (its admin, and Payroll with one approved revision whose requirement title carries a word no North
 * record has); and one person who works in both companies. Approvals go through the real
 * approved-spec transaction; approver rows are inserted directly, as the server tests do.
 *
 *   COCURRENT_DATABASE_URL=postgresql://.../<disposable> node scripts/dashboard/seed-demo.mjs
 *
 * One generated password is printed for every account. Nothing is ever deleted: a database that
 * already has accounts is refused.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const dist = (p) => import(join(ROOT, "apps/server/dist", p));
const { migrate } = await dist("migrate.js");
const { createPool } = await dist("pool.js");
const { hashPassword } = await dist("pilot/crypto.js");
const { proposeSpec, approveSpecProposal, specProjectId } = await dist("collab/spec.js");

const url = process.env.COCURRENT_DATABASE_URL ?? "";
const pool = createPool(url === "" ? null : url);
if (pool === null) {
  console.error("COCURRENT_DATABASE_URL is required (a disposable database)");
  process.exit(2);
}

const SOURCE_PATH = "demo/account-demo.md";
const source = readFileSync(join(ROOT, SOURCE_PATH));
const sha256 = createHash("sha256").update(source).digest("hex");
const manifest = {
  entries: [
    {
      id: "src-account",
      path: SOURCE_PATH,
      sha256,
      anchors: [...source.toString("utf8").matchAll(/^\[([A-Z-]+)\]$/gm)].map((m) => m[1]),
    },
  ],
};
const DEMO_GRAPH = JSON.parse(readFileSync(join(ROOT, "demo/graph.json"), "utf8"));

async function approve(project, lead, baseRevision, change) {
  const graph = structuredClone(DEMO_GRAPH);
  graph.projectId = specProjectId(project);
  graph.baseRevision = baseRevision;
  change?.(graph);
  const actor = { kind: "user", userId: lead };
  const proposal = await proposeSpec(pool, actor, { pilotProjectId: project, graph, sourceManifest: manifest });
  if (!proposal.approvable) throw new Error(`not approvable: ${proposal.diagnostics.join("; ")}`);
  await approveSpecProposal(pool, actor, {
    pilotProjectId: project,
    proposalId: proposal.proposalId,
    expectedProposalDigest: proposal.proposalDigest,
    expectedRevision: baseRevision,
  });
}

try {
  await migrate(pool);
  const existing = await pool.query("SELECT count(*)::int AS n FROM pilot_users");
  if (existing.rows[0].n > 0) {
    console.error("refusing: this database already has accounts; use an empty, disposable database");
    process.exit(2);
  }

  const password = randomBytes(12).toString("base64url");
  const hash = await hashPassword(password);
  const people = {
    operator: ["demo-operator", "Cocurrent Operator"],
    admin: ["demo-admin", "Nora Admin"],
    pm: ["demo-pm", "Sam Lee"],
    approver: ["demo-approver", "Priya Shah"],
    engineer: ["demo-engineer", "Maya Chen"],
    viewer: ["demo-viewer", "Victor Diaz"],
    twoCo: ["demo-twoco", "Arjun Rao"],
    south: ["demo-south", "Sofia Brandt"],
  };
  const id = {};
  for (const [key, [username, name]] of Object.entries(people)) {
    id[key] = randomUUID();
    await pool.query(
      `INSERT INTO pilot_users (id, username, username_key, display_name, password_hash, is_product_admin)
       VALUES ($1, $2, lower($2), $3, $4, $5)`,
      [id[key], username, name, hash, key === "operator"],
    );
  }

  const north = randomUUID();
  const south = randomUUID();
  await pool.query(
    `INSERT INTO pilot_organizations (id, name, name_key, created_by)
     VALUES ($1, 'North Labs', 'north labs', $2), ($3, 'South Works', 'south works', $4)`,
    [north, id.admin, south, id.south],
  );
  for (const [org, who, role] of [
    [north, "admin", "admin"],
    [north, "pm", "member"],
    [north, "approver", "member"],
    [north, "engineer", "member"],
    [north, "viewer", "member"],
    [north, "twoCo", "member"],
    [south, "south", "admin"],
    [south, "twoCo", "member"],
  ]) {
    await pool.query(
      "INSERT INTO pilot_company_members (organization_id, user_id, role, added_by) VALUES ($1, $2, $3, $4)",
      [org, id[who], role, org === north ? id.admin : id.south],
    );
  }

  const billing = randomUUID();
  const mobile = randomUUID();
  const payroll = randomUUID();
  for (const [project, org, name, by] of [
    [billing, north, "Billing Platform", id.admin],
    [mobile, north, "Mobile App", id.admin],
    [payroll, south, "Payroll", id.south],
  ]) {
    await pool.query(
      `INSERT INTO pilot_projects (id, organization_id, name, name_key, created_by)
       VALUES ($1, $2, $3, lower($3), $4)`,
      [project, org, name, by],
    );
  }
  for (const [project, who, authority, taskRole] of [
    [billing, "pm", "pm", "lead"],
    [billing, "approver", "member", "architect"],
    [billing, "engineer", "member", "backend"],
    [billing, "viewer", "viewer", "observer"],
    [billing, "twoCo", "member", "frontend"],
    [mobile, "pm", "pm", "lead"],
    [mobile, "engineer", "member", "mobile"],
    [payroll, "south", "pm", "lead"],
    [payroll, "twoCo", "member", "backend"],
  ]) {
    await pool.query(
      `INSERT INTO pilot_memberships (id, project_id, user_id, authority, task_role)
       VALUES ($1, $2, $3, $4, $5)`,
      [randomUUID(), project, id[who], authority, taskRole],
    );
  }
  // LABELLED FIXTURE: approver rows, as the server tests insert them (appointment is slice 4).
  await pool.query(
    "INSERT INTO collab_project_leads (pilot_project_id, lead_user_id) VALUES ($1, $2), ($3, $4)",
    [billing, id.approver, payroll, id.south],
  );

  await approve(billing, id.approver, 0);
  await approve(billing, id.approver, 1, (g) => {
    const req = g.nodes.find((n) => n.id === "req.email");
    req.description = `${req.description} The new address is confirmed before it replaces the old one.`;
  });
  await approve(payroll, id.south, 0, (g) => {
    g.nodes.find((n) => n.id === "req.email").title = "Zanzibar payroll email change";
  });
  for (const project of [billing, payroll]) {
    await pool.query(
      `INSERT INTO collab_spec_documents (pilot_project_id, sha256, content, byte_size, created_by)
       VALUES ($1, $2, $3, $4, $5)`,
      [project, sha256, source.toString("utf8"), source.byteLength, project === billing ? id.approver : id.south],
    );
  }

  console.log("Seeded the dashboard demo (LABELLED FIXTURE).");
  console.log(`Password for every account: ${password}`);
  for (const [key, [username, name]] of Object.entries(people)) console.log(`  ${username.padEnd(15)} ${name} (${key})`);
} finally {
  await pool.end();
}
