/**
 * The client half of infra/backup-rehearsal.sh. It runs INSIDE a one-off container of the pilot
 * image (`compose run pilot node /client.mjs <mode>`), so it talks to the running pilot over the
 * stack's own network with the image's own contract code:
 *
 *   seed    realistic state through /pilot/v1; identities and expectations to /work/state.json
 *   mutate  after the backup: revoke a device, remove a person from the company, sign out, disable an
 *           account, reset a password, move a person out of a team and its managers, change the
 *           approver, publish a note
 *   check   after the restore: the restored identities, data and room, plus one new write
 *   deletion-seed, deletion-disable, deletion-remove, deletion-enable
 *           the people and projects of the deletion cases (their ids to /work/deletion.json)
 *   smoke   after an upgrade in place (infra/release-rehearsal.sh): what was seeded before it is
 *           still readable, and the room takes a new snapshot
 *
 * One PASS/FAIL line per check, exit status = failures. Secrets (passwords, the session token,
 * device credentials) stay in /work/state.json, mode 0600, and are never printed.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const { signManifest } = await import("/app/packages/contracts/dist/index.js");

const BASE = "http://pilot:4325/pilot/v1";
// The pilot's one allowed browser origin (https://<staging hostname>), from the service's own env.
const ORIGIN = process.env.COCURRENT_PILOT_ALLOWED_ORIGINS ?? "";
const STATE = "/work/state.json";
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

let failures = 0;
const pass = (what) => console.log(`PASS ${what}`);
const fail = (what) => {
  console.log(`FAIL ${what}`);
  failures += 1;
};
const expect = (ok, what, detail = "") => (ok ? pass(what) : fail(`${what}${detail}`));

async function api(method, path, { cookie, device, body, raw, type, headers = {} } = {}) {
  const h = { ...headers, origin: ORIGIN };
  if (cookie !== undefined) h.cookie = cookie;
  if (device !== undefined) h.authorization = `Bearer ${device}`;
  let payload;
  if (raw !== undefined) {
    payload = raw;
    h["content-type"] = type ?? "application/octet-stream";
  } else if (body !== undefined) {
    payload = JSON.stringify(body);
    h["content-type"] = "application/json";
  }
  const res = await fetch(BASE + path, {
    method,
    headers: h,
    ...(payload === undefined ? {} : { body: payload }),
  });
  const text = await res.text();
  let json = {};
  try {
    json = text === "" ? {} : JSON.parse(text);
  } catch {
    json = {};
  }
  return { status: res.status, json, text, setCookie: res.headers.get("set-cookie") ?? "" };
}

/** A seed step that must succeed; anything else is a setup failure (exit 2), not a check. */
async function must(status, method, path, options) {
  const res = await api(method, path, options);
  if (res.status !== status) {
    console.error(`setup: ${method} ${path} answered ${res.status}: ${res.text.slice(0, 400)}`);
    process.exit(2);
  }
  return res.json.data;
}

async function login(username, password) {
  const res = await api("POST", "/auth/login", { body: { username, password } });
  if (res.status !== 200) return null;
  return res.setCookie.split(";")[0];
}

let requestCounter = 0;
const operation = (device, op, args) =>
  api("POST", `/operations/${op}`, {
    device,
    body: {
      protocolVersion: "0.2.0",
      requestId: `rq.backup.${String((requestCounter += 1))}.${randomUUID().slice(0, 8)}`,
      projectId: null,
      sessionId: null,
      args,
    },
  });

/** The next saved-source snapshot of `device` in room `ws`: blobs first, then the manifest. */
async function saveSnapshot(device, ws, files) {
  const latest = (await api("GET", `/rooms/${ws}/snapshots/latest`, { device })).json.data;
  for (const content of Object.values(files)) {
    await must(200, "PUT", `/rooms/${ws}/blobs/${sha(content)}`, { device, raw: content });
  }
  const manifest = signManifest({
    protocolVersion: "0.2.0",
    projectId: ws,
    sessionId: latest.sessionId,
    epochId: latest.epochId,
    baseCommit: latest.baseCommit,
    sequence: (latest.sequence ?? 0) + 1,
    specRevision: latest.intentSpecRevision ?? latest.specRevision,
    intentRevision: latest.intentRevision,
    files: Object.keys(files)
      .toSorted()
      .map((path) => ({
        path,
        operation: "upsert",
        sha256: sha(files[path]),
        size: Buffer.byteLength(files[path]),
        mode: "100644",
      })),
  });
  return api("POST", `/rooms/${ws}/snapshots`, { device, body: manifest });
}

async function pairDevice(projectId, cookie, deviceName) {
  const pairing = await must(201, "POST", "/device-pairings", { body: { deviceName, projectId } });
  await must(200, "POST", "/device-pairings/approve", {
    cookie,
    body: { userCode: pairing.userCode },
  });
  const claimed = await must(200, "GET", `/device-pairings/${pairing.pairingId}`, {
    headers: { "x-cocurrent-pairing-secret": pairing.pollSecret },
  });
  return { id: claimed.deviceId, credential: claimed.deviceCredential };
}

const KNOWLEDGE = {
  schemaVersion: "1",
  title: "Billing wiki",
  nodes: [
    {
      id: "req.invoice",
      kind: "requirement",
      title: "Invoices carry a due date",
      body: "Every invoice states the date payment is due.",
      roleKeys: [],
      sourceRefs: ["wiki/invoices"],
    },
    {
      id: "task.api",
      kind: "task",
      title: "Return the due date from the invoice API",
      body: "GET /invoices/:id includes dueDate.",
      roleKeys: ["backend"],
      sourceRefs: [],
    },
    {
      id: "cmp.api",
      kind: "component",
      title: "Invoice API",
      body: "The service behind /invoices.",
      roleKeys: [],
      sourceRefs: [],
    },
  ],
  edges: [
    { id: "e1", source: "task.api", target: "req.invoice", type: "implements" },
    { id: "e2", source: "task.api", target: "cmp.api", type: "affects" },
  ],
};

const adminPassword = () => readFileSync("/work/admin_password", "utf8").trim();
/** An operator password reset, as the dashboard's operator console does it. */
async function resetPassword(admin, user) {
  user.password = randomBytes(16).toString("hex");
  await must(200, "POST", `/operator/users/${user.id}/password`, {
    cookie: admin,
    body: { newPassword: user.password, password: adminPassword() },
  });
}

async function seed() {
  const state = { users: {}, devices: {} };
  const admin = await login("rehearsal-admin", adminPassword());
  if (admin === null) {
    console.error("setup: the bootstrap admin cannot sign in");
    process.exit(2);
  }
  for (const [name, display] of [
    ["alice", "Alice PM"],
    ["bob", "Bob Engineer"],
    ["carol", "Carol Engineer"],
    ["dave", "Dave Engineer"],
  ]) {
    const password = randomBytes(16).toString("hex");
    const user = await must(201, "POST", "/users", {
      cookie: admin,
      body: { username: `${name}-rehearsal`, displayName: display, password },
    });
    state.users[name] = { id: user.id, username: `${name}-rehearsal`, password };
  }
  const { alice, bob, carol } = state.users;
  // Resets BEFORE the backup: bob's must not be reported as undone; dave gets another one after.
  await resetPassword(admin, bob);
  await resetPassword(admin, state.users.dave);
  const org = await must(201, "POST", "/organizations", {
    cookie: admin,
    body: { name: "Rehearsal Co", firstAdminUserId: alice.id },
  });
  state.organizationId = org.id;
  const aliceCookie = await login(alice.username, alice.password);
  const project = await must(201, "POST", "/projects", {
    cookie: aliceCookie,
    body: { organizationId: org.id, name: "Billing" },
  });
  state.projectId = project.id;
  const p = `/projects/${project.id}`;
  for (const [user, authority, taskRole] of [
    [alice, "pm", "lead"],
    [bob, "member", "backend"],
    [carol, "member", "frontend"],
  ]) {
    await must(201, "POST", `${p}/members`, {
      cookie: aliceCookie,
      body: { userId: user.id, authority, taskRole },
    });
  }
  await must(200, "PUT", `${p}/approver`, { cookie: aliceCookie, body: { userId: alice.id } });
  const team = await must(201, "POST", `/companies/${org.id}/teams`, {
    cookie: aliceCookie,
    body: { name: "Billing team" },
  });
  state.teamId = team.id;
  await must(200, "PUT", `/companies/${org.id}/people/${bob.id}/team`, {
    cookie: aliceCookie,
    body: { teamId: team.id },
  });
  await must(200, "PUT", `/companies/${org.id}/teams/${team.id}/managers/${bob.id}`, {
    cookie: aliceCookie,
  });

  // Approved context, the product's own way: knowledge, imported into a draft, submitted, and
  // approved in the browser by the designated approver with her password.
  await must(201, "POST", `${p}/knowledge/import`, {
    cookie: aliceCookie,
    body: { expectedKnowledgeRevision: 0, document: KNOWLEDGE },
  });
  const draft = await must(201, "POST", `${p}/drafts/from-knowledge`, {
    cookie: aliceCookie,
    body: {},
  });
  const proposal = await must(200, "POST", `${p}/drafts/${draft.draft.id}/submit`, {
    cookie: aliceCookie,
    body: { version: draft.draft.version },
  });
  await must(200, "POST", `${p}/spec/proposals/${proposal.proposalId}/approve`, {
    cookie: aliceCookie,
    body: {
      expectedProposalDigest: proposal.proposalDigest,
      expectedRevision: 0,
      password: alice.password,
    },
  });

  // Held at the backup, taken away after it: erin administers the company, frank is a PM.
  for (const name of ["erin", "frank"]) {
    const password = randomBytes(16).toString("hex");
    const username = `${name}-rehearsal`;
    const user = await must(201, "POST", "/users", {
      cookie: admin,
      body: { username, displayName: name, password },
    });
    state.users[name] = { id: user.id, username, password };
  }
  const { erin, frank } = state.users;
  await must(201, "POST", `/companies/${org.id}/members`, {
    cookie: aliceCookie,
    body: { username: erin.username, role: "admin" },
  });
  const frankMember = await must(201, "POST", `${p}/members`, {
    cookie: aliceCookie,
    body: { userId: frank.id, authority: "pm", taskRole: "lead" },
  });
  state.frankMemberId = frankMember.memberId;

  state.noteBefore = `Billing cut-over ${randomUUID().slice(0, 8)}`;
  await must(201, "POST", `${p}/notes`, {
    cookie: aliceCookie,
    body: {
      title: state.noteBefore,
      body: "Invoices move to the new ledger on the first of the month.",
      audience: { kind: "project" },
    },
  });
  const fileBytes = Buffer.from(`# Runbook\n\nCut-over checklist ${randomUUID()}\n`);
  const file = await must(201, "POST", `${p}/files`, {
    cookie: aliceCookie,
    raw: fileBytes,
    type: "text/markdown",
    headers: { "x-cocurrent-filename": "cut-over.md" },
  });
  state.file = { id: file.file.id, sha256: sha(fileBytes) };

  const room = await must(201, "POST", `${p}/rooms`, {
    cookie: aliceCookie,
    body: { title: "Due dates" },
  });
  state.room = { id: room.id, ws: room.roomId };

  const bobCookie = await login(bob.username, bob.password);
  const carolCookie = await login(carol.username, carol.password);
  state.devices.bobLaptop = await pairDevice(project.id, bobCookie, "bob-laptop");
  state.devices.bobSpare = await pairDevice(project.id, bobCookie, "bob-spare");
  state.devices.carolLaptop = await pairDevice(project.id, carolCookie, "carol-laptop");
  // Approved and never claimed: it could still mint a credential within its lifetime.
  const unclaimed = await must(201, "POST", "/device-pairings", {
    body: { deviceName: "bob-unclaimed", projectId: project.id },
  });
  await must(200, "POST", "/device-pairings/approve", {
    cookie: bobCookie,
    body: { userCode: unclaimed.userCode },
  });
  state.unclaimedPairing = { id: unclaimed.pairingId, pollSecret: unclaimed.pollSecret };

  // LABELLED FIXTURE (HD-B), as the server's own tests do: no production path pins a room to an
  // epoch, a baseline commit and an approved check profile, and snapshots need all three. The
  // profile is approved through the real approved-spec functions by the designated approver.
  const { createPool } = await import("/app/apps/server/dist/pool.js");
  const { proposeCheckProfile, approveCheckProfile } =
    await import("/app/apps/server/dist/collab/spec.js");
  const pool = createPool(process.env.COCURRENT_DATABASE_URL);
  const lead = { kind: "user", userId: alice.id };
  const profile = JSON.parse(readFileSync("/app/demo/check-profile.json", "utf8"));
  const proposed = await proposeCheckProfile(pool, lead, { pilotProjectId: project.id, profile });
  await approveCheckProfile(pool, lead, {
    pilotProjectId: project.id,
    profileId: proposed.profileId,
    expectedDigest: proposed.profileDigest,
  });
  await pool.query(
    "UPDATE collab_rooms SET epoch_id = 'epoch.backup', base_commit = $2, profile_id = $3 WHERE id = $1",
    [room.id, "b".repeat(40), proposed.profileId],
  );
  await pool.end();
  console.log(
    "LABELLED FIXTURE (HD-B): room pinned to an epoch, baseline and approved profile in SQL",
  );

  for (const device of [state.devices.bobLaptop, state.devices.carolLaptop]) {
    const joined = await operation(device.credential, "project.join", { projectId: room.roomId });
    if (joined.status !== 200) {
      console.error(`setup: project.join answered ${joined.status}: ${joined.text.slice(0, 400)}`);
      process.exit(2);
    }
  }
  const defined = await operation(state.devices.bobLaptop.credential, "define", {
    intent: {
      taskIds: ["task.api"],
      requirementIds: [],
      contractIds: [],
      plannedPaths: ["src/invoice.ts", "src/due-date.ts"],
      summary: "return the due date",
      expectedSpecRevision: 1,
      expectedIntentRevision: 0,
    },
  });
  if (defined.json.data?.requestOutcome !== "admitted") {
    console.error(`setup: define was not admitted: ${defined.text.slice(0, 400)}`);
    process.exit(2);
  }
  for (const files of [
    {
      "src/invoice.ts": "export const invoice = { id: 1 };\n",
      "src/due-date.ts": "export const dueDate = () => null;\n",
    },
    {
      "src/invoice.ts": "export const invoice = { id: 1, dueDate: '2026-12-01' };\n",
      "src/due-date.ts": "export const dueDate = (d) => d;\n",
    },
  ]) {
    const saved = await saveSnapshot(state.devices.bobLaptop.credential, room.roomId, files);
    if (saved.json.data?.status !== "accepted") {
      console.error(`setup: snapshot refused: ${saved.text.slice(0, 400)}`);
      process.exit(2);
    }
    state.snapshot = {
      sequence: saved.json.data.sequence,
      manifestHash: saved.json.data.manifestHash,
    };
  }
  // A delivered context bundle, so delivery rows exist too.
  await must(200, "GET", "/context/current", { device: state.devices.bobLaptop.credential });

  state.erinCookie = await login(erin.username, erin.password);
  state.frankCookie = await login(frank.username, frank.password);
  expect(
    (await adminAct(state, state.erinCookie)) === 201 &&
      (await pmAct(state, state.frankCookie)) === 201,
    "before the backup: erin does an admin act and frank a PM act",
  );
  state.aliceCookie = aliceCookie; // the pre-backup browser sessions
  state.bobCookie = bobCookie;
  writeFileSync(STATE, JSON.stringify(state, null, 2), { mode: 0o600 });
  pass(
    `seed: 6 users, a company with a team, a project with approved revision 1, a note, a file, 3 paired devices and an unclaimed pairing, a room with ${String(state.snapshot.sequence)} snapshots`,
  );
}

/** An act only a company admin may do, and one only a PM of the project may do (rooms.create). */
const adminAct = async (state, cookie) =>
  (
    await api("POST", `/companies/${state.organizationId}/teams`, {
      cookie,
      body: { name: `Team ${randomUUID().slice(0, 8)}` },
    })
  ).status;
const pmAct = async (state, cookie) =>
  (
    await api("POST", `/projects/${state.projectId}/rooms`, {
      cookie,
      body: { title: `Room ${randomUUID().slice(0, 8)}` },
    })
  ).status;

const deviceMe = async (device) =>
  (await api("GET", "/device/me", { device: device.credential })).status;

async function mutate() {
  const state = JSON.parse(readFileSync(STATE, "utf8"));
  const cookie = state.aliceCookie;
  await must(200, "POST", `/devices/${state.devices.bobSpare.id}/revoke`, { cookie });
  await must(200, "DELETE", `/companies/${state.organizationId}/members/${state.users.carol.id}`, {
    cookie,
  });
  await must(200, "POST", "/auth/logout", { cookie: state.bobCookie });
  const admin = await login("rehearsal-admin", adminPassword());
  await must(200, "POST", `/operator/users/${state.users.dave.id}/disable`, { cookie: admin });
  await resetPassword(admin, state.users.dave); // his second reset, after the backup
  const carolBefore = state.users.carol.password;
  await resetPassword(admin, state.users.carol);
  state.users.carol.password = carolBefore; // the restore brings the pre-backup password back
  const company = `/companies/${state.organizationId}`;
  await must(200, "PUT", `${company}/people/${state.users.bob.id}/team`, {
    cookie,
    body: { teamId: null },
  });
  await must(200, "DELETE", `${company}/teams/${state.teamId}/managers/${state.users.bob.id}`, {
    cookie,
  });
  await must(200, "PUT", `/projects/${state.projectId}/approver`, {
    cookie,
    body: { userId: state.users.bob.id },
  });
  await must(200, "PATCH", `${company}/members/${state.users.erin.id}`, {
    cookie,
    body: { role: "member" },
  });
  await must(200, "PATCH", `/projects/${state.projectId}/members/${state.frankMemberId}`, {
    cookie,
    body: { authority: "member" },
  });
  state.noteAfter = `Written after the backup ${randomUUID().slice(0, 8)}`;
  await must(201, "POST", `/projects/${state.projectId}/notes`, {
    cookie,
    body: {
      title: state.noteAfter,
      body: "This note is newer than the backup.",
      audience: { kind: "project" },
    },
  });
  writeFileSync(STATE, JSON.stringify(state, null, 2), { mode: 0o600 });
  expect(
    (await deviceMe(state.devices.bobSpare)) === 401,
    "after the backup: bob-spare revoked (401)",
  );
  expect(
    (await deviceMe(state.devices.carolLaptop)) === 401,
    "after the backup: carol removed from the company, her device refused (401)",
  );
}

async function check() {
  const state = JSON.parse(readFileSync(STATE, "utf8"));
  const { alice, carol, dave } = state.users;
  const p = `/projects/${state.projectId}`;

  const me = await api("GET", "/auth/me", { cookie: state.aliceCookie });
  expect(
    me.status === 200 && me.json.data?.memberships?.some((m) => m.projectId === state.projectId),
    "the pre-backup browser session still authenticates and sees its project",
    ` (HTTP ${String(me.status)})`,
  );
  const fresh = await login(alice.username, alice.password);
  expect(fresh !== null, "a password set before the backup signs in");
  expect(
    (await api("GET", "/auth/me", { cookie: state.bobCookie })).status === 401,
    "bob's browser session, signed out after the backup, stays signed out (401)",
  );
  expect(
    (await login(dave.username, dave.password)) === null,
    "dave, disabled after the backup, cannot sign in",
  );
  const claim = await api("GET", `/device-pairings/${state.unclaimedPairing.id}`, {
    headers: { "x-cocurrent-pairing-secret": state.unclaimedPairing.pollSecret },
  });
  expect(
    claim.json.data?.state === "expired" && claim.json.data.deviceCredential === null,
    "a pairing approved before the backup and never claimed has expired and mints no credential",
    ` (HTTP ${String(claim.status)}, ${String(claim.json.data?.state)})`,
  );

  const laptop = state.devices.bobLaptop.credential;
  expect(
    (await deviceMe(state.devices.bobLaptop)) === 200,
    "the pre-backup device bob-laptop still authenticates",
  );
  const bundle = await api("GET", "/context/current", { device: laptop });
  expect(
    bundle.status === 200 && bundle.text.includes(state.noteBefore),
    "bob-laptop's context bundle carries the pre-backup note",
  );
  expect(
    (await deviceMe(state.devices.bobSpare)) === 401,
    "bob-spare, revoked after the backup, stays revoked (401)",
  );
  expect(
    (await deviceMe(state.devices.carolLaptop)) === 401,
    "carol-laptop stays refused: her removal after the backup was re-applied",
  );
  const carolCookie = await login(carol.username, carol.password);
  const carolOrgs =
    carolCookie === null ? null : await api("GET", "/organizations", { cookie: carolCookie });
  expect(
    carolOrgs !== null && carolOrgs.status === 200 && carolOrgs.json.data.length === 0,
    "carol is in no company after the restore",
  );

  expect(
    (await api("GET", "/auth/me", { cookie: state.erinCookie })).status === 200 &&
      (await adminAct(state, state.erinCookie)) === 403,
    "erin, a company admin at the backup and a member since, is refused an admin act (403)",
  );
  expect(
    (await api("GET", "/auth/me", { cookie: state.frankCookie })).status === 200 &&
      (await pmAct(state, state.frankCookie)) === 403,
    "frank, a PM at the backup and an engineer since, is refused a PM act (403)",
  );

  const notes = await api("GET", `${p}/notes`, { cookie: state.aliceCookie });
  const titles = (notes.json.data ?? []).map((n) => n.title);
  expect(titles.includes(state.noteBefore), "the pre-backup note is restored");
  expect(
    !titles.includes(state.noteAfter),
    "the note written after the backup is absent: the data-loss window is backup to failure",
  );

  const download = await fetch(`${BASE}${p}/files/${state.file.id}/download`, {
    headers: { cookie: state.aliceCookie },
  });
  const bytes = Buffer.from(await download.arrayBuffer());
  expect(
    download.status === 200 && sha(bytes) === state.file.sha256,
    "the uploaded file downloads with its recorded sha256",
  );

  const latest = (await api("GET", `/rooms/${state.room.ws}/snapshots/latest`, { device: laptop }))
    .json.data;
  expect(
    latest?.sequence === state.snapshot.sequence &&
      latest?.manifestHash === state.snapshot.manifestHash,
    `the room's latest snapshot is the pre-backup one (sequence ${String(state.snapshot.sequence)})`,
  );
  const next = await saveSnapshot(laptop, state.room.ws, {
    "src/invoice.ts": "export const invoice = { id: 1, dueDate: '2026-12-02' };\n",
    "src/due-date.ts": "export const dueDate = (d) => d ?? null;\n",
  });
  expect(
    next.json.data?.status === "accepted" &&
      next.json.data.sequence === state.snapshot.sequence + 1,
    "a new snapshot and its blobs are accepted after the restore",
    ` (${next.text.slice(0, 200)})`,
  );
}

async function smoke() {
  const state = JSON.parse(readFileSync(STATE, "utf8"));
  const p = `/projects/${state.projectId}`;
  const cookie = state.aliceCookie;
  const laptop = state.devices.bobLaptop.credential;

  expect(
    (await api("GET", "/auth/me", { cookie })).status === 200 &&
      (await login(state.users.alice.username, state.users.alice.password)) !== null,
    "upgraded: the earlier browser session still authenticates and the password signs in",
  );
  const notes = await api("GET", `${p}/notes`, { cookie });
  expect(
    (notes.json.data ?? []).some((n) => n.title === state.noteBefore),
    "upgraded: the earlier note is listed",
  );
  const bundle = await api("GET", "/context/current", { device: laptop });
  expect(
    bundle.status === 200 && bundle.text.includes(state.noteBefore),
    "upgraded: the paired device's context bundle carries it",
  );
  const download = await fetch(`${BASE}${p}/files/${state.file.id}/download`, {
    headers: { cookie },
  });
  expect(
    download.status === 200 && sha(Buffer.from(await download.arrayBuffer())) === state.file.sha256,
    "upgraded: the earlier file downloads with its recorded sha256",
  );
  const next = await saveSnapshot(laptop, state.room.ws, {
    "src/invoice.ts": "export const invoice = { id: 1, dueDate: '2026-12-03' };\n",
    "src/due-date.ts": "export const dueDate = (d) => d ?? '';\n",
  });
  expect(
    next.json.data?.status === "accepted" &&
      next.json.data.sequence === state.snapshot.sequence + 1,
    "upgraded: the room continues from its earlier snapshot and accepts a new one",
    ` (${next.text.slice(0, 200)})`,
  );
}

/* The deletion cases (delete-cli.js). The command itself is run by the shell, between these. */

const DELETIONS = "/work/deletion.json";
const deletions = () => JSON.parse(readFileSync(DELETIONS, "utf8"));

/**
 * One company: erin (marked), frank (disabled, then marked), gina (removed from the company while
 * her project is marked), harry (untouched). Projects: kept, marked, undone, purged.
 */
async function deletionSeed() {
  const state = { users: {}, projects: {}, devices: {} };
  const admin = await login("rehearsal-admin", adminPassword());
  if (admin === null) {
    console.error("setup: the bootstrap admin cannot sign in");
    process.exit(2);
  }
  for (const name of ["alice", "erin", "frank", "gina", "harry"]) {
    const password = randomBytes(16).toString("hex");
    const user = await must(201, "POST", "/users", {
      cookie: admin,
      body: { username: `${name}-deletion`, displayName: name, password },
    });
    state.users[name] = { id: user.id, username: `${name}-deletion`, password };
  }
  const { alice } = state.users;
  const org = await must(201, "POST", "/organizations", {
    cookie: admin,
    body: { name: "Deletion Co", firstAdminUserId: alice.id },
  });
  state.organizationId = org.id;
  const cookie = await login(alice.username, alice.password);
  state.aliceCookie = cookie;
  const members = {
    kept: ["erin", "frank", "harry"],
    marked: ["gina"],
    undone: ["harry"],
    purged: ["harry"],
  };
  for (const [key, names] of Object.entries(members)) {
    const project = await must(201, "POST", "/projects", {
      cookie,
      body: { organizationId: org.id, name: key },
    });
    state.projects[key] = project.id;
    for (const name of ["alice", ...names]) {
      await must(201, "POST", `/projects/${project.id}/members`, {
        cookie,
        body: {
          userId: state.users[name].id,
          authority: name === "alice" ? "pm" : "member",
          taskRole: "backend",
        },
      });
    }
    for (const name of names) {
      const own = await login(state.users[name].username, state.users[name].password);
      state.devices[`${name}-${key}`] = await pairDevice(project.id, own, `${name}-${key}`);
    }
  }
  // What the purge has to remove: a note and an uploaded file of the purged project.
  state.marker = `purge-marker-${randomUUID()}`;
  const p = `/projects/${state.projects.purged}`;
  await must(201, "POST", `${p}/notes`, {
    cookie,
    body: { title: state.marker, body: state.marker, audience: { kind: "project" } },
  });
  await must(201, "POST", `${p}/files`, {
    cookie,
    raw: Buffer.from(`${state.marker}\n`),
    type: "text/markdown",
    headers: { "x-cocurrent-filename": "purged.md" },
  });
  writeFileSync(DELETIONS, JSON.stringify(state, null, 2), { mode: 0o600 });
  for (const [name, device] of Object.entries(state.devices)) {
    if ((await deviceMe(device)) !== 200) {
      console.error(`setup: ${name} does not authenticate`);
      process.exit(2);
    }
  }
}

async function operator(action, userId, body) {
  const admin = await login("rehearsal-admin", adminPassword());
  await must(200, "POST", `/operator/users/${userId}/${action}`, {
    cookie: admin,
    ...(body === undefined ? {} : { body }),
  });
}

async function deletionDisable() {
  await operator("disable", deletions().users.frank.id);
}

async function deletionEnable() {
  await operator("enable", deletions().users.frank.id, { password: adminPassword() });
}

async function deletionRemove() {
  const state = deletions();
  await must(200, "DELETE", `/companies/${state.organizationId}/members/${state.users.gina.id}`, {
    cookie: state.aliceCookie,
  });
}

const modes = {
  seed,
  mutate,
  check,
  smoke,
  "deletion-seed": deletionSeed,
  "deletion-disable": deletionDisable,
  "deletion-remove": deletionRemove,
  "deletion-enable": deletionEnable,
};
const mode = modes[process.argv[2] ?? ""];
if (mode === undefined) {
  console.error("usage: client.mjs seed|mutate|check|smoke|deletion-*");
  process.exit(2);
}
await mode();
process.exit(failures);
