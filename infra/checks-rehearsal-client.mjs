/**
 * The people's half of the checks journey in infra/staging-rehearsal.sh, through /pilot/v1 alone:
 *
 *   project     the admin makes the people and the company, the PM the project; the context is
 *               approved. Prints the project's id.
 *   journey     the approver approves the check, the PM opens a room, two devices save: a failing
 *               combination, a repair, a pass
 *   silent      with the checks service stopped: the pass is not shown as current
 *   back        with it started again: the pass is
 *
 * One PASS/FAIL line per step, exit status = failures. Passwords and device credentials stay in
 * /work/state.json and are never printed.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const { signManifest } = await import("/app/packages/contracts/dist/index.js");

const BASE = "http://pilot:4325/pilot/v1";
const ORIGIN = process.env.COCURRENT_PILOT_ALLOWED_ORIGINS ?? "";
const STATE = "/work/state.json";
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const load = () => JSON.parse(readFileSync(STATE, "utf8"));
const keep = (state) => writeFileSync(STATE, JSON.stringify(state), { mode: 0o600 });

let failures = 0;
const step = (ok, what, detail) => {
  console.log(ok ? `PASS ${what}` : `FAIL ${what}: ${JSON.stringify(detail ?? null).slice(0, 600)}`);
  if (!ok) failures += 1;
};

async function api(method, path, { cookie, device, body, raw, headers = {} } = {}) {
  const h = { ...headers, origin: ORIGIN };
  if (cookie !== undefined) h.cookie = cookie;
  if (device !== undefined) h.authorization = `Bearer ${device}`;
  let payload;
  if (raw !== undefined) {
    payload = raw;
    h["content-type"] = "application/octet-stream";
  } else if (body !== undefined) {
    payload = JSON.stringify(body);
    h["content-type"] = "application/json";
  }
  const res = await fetch(BASE + path, { method, headers: h, ...(payload === undefined ? {} : { body: payload }) });
  const text = await res.text();
  return { status: res.status, data: text === "" ? {} : (JSON.parse(text).data ?? {}), text, setCookie: res.headers.get("set-cookie") ?? "" };
}

/** A step that must succeed for anything after it to mean something: exit 2 if it does not. */
async function must(status, method, path, options) {
  const res = await api(method, path, options);
  if (res.status !== status) {
    console.log(`FAIL ${method} ${path} answered ${res.status}: ${res.text.slice(0, 400)}`);
    process.exit(1);
  }
  return res.data;
}

const login = async (username, password) =>
  (await api("POST", "/auth/login", { body: { username, password } })).setCookie.split(";")[0];

const NODE = (id, kind, title) => ({ id, kind, title, body: title, roleKeys: [], sourceRefs: [] });

async function project() {
  const admin = await login("rehearsal-admin", readFileSync("/work/admin_password", "utf8").trim());
  const users = {};
  for (const name of ["pm", "ann", "ben"]) {
    const password = randomBytes(16).toString("hex");
    const username = `${name}-checks`;
    const user = await must(201, "POST", "/users", { cookie: admin, body: { username, displayName: name, password } });
    users[name] = { id: user.id, username, password };
  }
  const org = await must(201, "POST", "/organizations", { cookie: admin, body: { name: "Checks Co", firstAdminUserId: users.pm.id } });
  const pm = await login(users.pm.username, users.pm.password);
  const made = await must(201, "POST", "/projects", { cookie: pm, body: { organizationId: org.id, name: "Shop" } });
  const p = `/projects/${made.id}`;
  for (const [name, authority, taskRole] of [["pm", "pm", "lead"], ["ann", "member", "backend"], ["ben", "member", "frontend"]]) {
    await must(201, "POST", `${p}/members`, { cookie: pm, body: { userId: users[name].id, authority, taskRole } });
  }
  await must(200, "PUT", `${p}/approver`, { cookie: pm, body: { userId: users.pm.id } });
  await must(201, "POST", `${p}/knowledge/import`, {
    cookie: pm,
    body: {
      expectedKnowledgeRevision: 0,
      document: {
        schemaVersion: "1",
        title: "Shop",
        nodes: [
          NODE("req.discount", "requirement", "Large carts get ten percent off"),
          NODE("task.api", "task", "Price a cart"),
          NODE("task.ui", "task", "Print the receipt"),
          NODE("cmp.shop", "component", "The shop"),
        ],
        edges: [
          { id: "e1", source: "task.api", target: "req.discount", type: "implements" },
          { id: "e2", source: "task.ui", target: "req.discount", type: "implements" },
          { id: "e3", source: "task.api", target: "cmp.shop", type: "affects" },
          { id: "e4", source: "task.ui", target: "cmp.shop", type: "affects" },
        ],
      },
    },
  });
  const draft = await must(201, "POST", `${p}/drafts/from-knowledge`, { cookie: pm, body: {} });
  const proposal = await must(200, "POST", `${p}/drafts/${draft.draft.id}/submit`, { cookie: pm, body: { version: draft.draft.version } });
  await must(200, "POST", `${p}/spec/proposals/${proposal.proposalId}/approve`, {
    cookie: pm,
    body: { expectedProposalDigest: proposal.proposalDigest, expectedRevision: 0, password: users.pm.password },
  });
  keep({ users, projectId: made.id });
  console.log(made.id);
}

let requests = 0;
const operation = (device, op, args) =>
  api("POST", `/operations/${op}`, {
    device,
    body: { protocolVersion: "0.2.0", requestId: `rq.checks.${(requests += 1)}.${randomUUID().slice(0, 8)}`, projectId: null, sessionId: null, args },
  });

async function pair(projectId, cookie, deviceName) {
  const pairing = await must(201, "POST", "/device-pairings", { body: { deviceName, projectId } });
  await must(200, "POST", "/device-pairings/approve", { cookie, body: { userCode: pairing.userCode } });
  const claimed = await must(200, "GET", `/device-pairings/${pairing.pairingId}`, {
    headers: { "x-cocurrent-pairing-secret": pairing.pollSecret },
  });
  return claimed.deviceCredential;
}

async function save(who, ws, files) {
  const latest = await must(200, "GET", `/rooms/${ws}/snapshots/latest`, { device: who.device });
  for (const content of Object.values(files)) {
    await must(200, "PUT", `/rooms/${ws}/blobs/${sha(content)}`, { device: who.device, raw: content });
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
    files: Object.keys(files).toSorted().map((path) => ({
      path, operation: "upsert", sha256: sha(files[path]), size: Buffer.byteLength(files[path]), mode: "100644",
    })),
  });
  await must(200, "POST", `/rooms/${ws}/snapshots`, { device: who.device, body: manifest });
}

/** The room's verification, as a session sees it, once `accept` says so; companions keep beating. */
async function until(state, accept, seconds = 180) {
  let last = null;
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(1000)) {
    for (const who of state.sessions) {
      const latest = (await api("GET", `/rooms/${state.ws}/snapshots/latest`, { device: who.device })).data;
      await api("POST", "/participants/heartbeat", {
        device: who.device,
        body: {
          projectId: state.ws, sessionId: who.sessionId, epochId: latest.epochId, specRevision: latest.specRevision,
          intentRevision: latest.intentRevision, lastSnapshotSequence: latest.sequence ?? 0,
        },
      });
    }
    last = (await operation(state.sessions[0].device, "status", {})).data.verification;
    if (last !== undefined && accept(last)) return { ok: true, last };
  }
  return { ok: false, last };
}

const DISCOUNT_PERCENT = {
  "src/discount.mjs": "export const discountFor = (cents) => (cents >= 100 ? 10 : 0);\n",
  "src/checkout.mjs": "import { discountFor } from './discount.mjs';\nexport const total = (c) => c * (100 - discountFor(c)) / 100;\n",
};
const receipt = (share) => ({
  "src/receipt.mjs": `import { discountFor } from './discount.mjs';\nexport const saved = (c) => c * ${share};\n`,
});

async function journey() {
  const state = load();
  const p = `/projects/${state.projectId}`;
  const pm = await login(state.users.pm.username, state.users.pm.password);
  // The service read the new checks file by itself and the web server asked it again.
  let page = {};
  for (let i = 0; i < 60 && page.state !== "not_approved"; i += 1) {
    await sleep(1000);
    page = (await api("GET", `${p}/checks`, { cookie: pm })).data;
  }
  step(page.state === "not_approved" && page.check?.problems.length === 0 && page.canApprove === true,
    "the Checks page shows the configured check, with no problem, without a restart", page);
  const approved = await api("POST", `${p}/checks/approve`, {
    cookie: pm,
    body: { expectedDigest: page.check?.digest, password: state.users.pm.password },
  });
  step(approved.status === 200, "the approver approves the check with her password", approved.text);
  const room = await must(201, "POST", `${p}/rooms`, { cookie: pm, body: { title: "Discount" } });
  step(room.checks.pinned !== null, "a room opens pinned to the check and the branch's newest commit", room.checks);
  state.ws = room.roomId;
  state.roomId = room.id;
  state.sessions = [];
  for (const [name, task, paths] of [
    ["ann", "task.api", ["src/discount.mjs", "src/checkout.mjs"]],
    ["ben", "task.ui", ["src/receipt.mjs"]],
  ]) {
    const cookie = await login(state.users[name].username, state.users[name].password);
    const device = await pair(state.projectId, cookie, `${name}-laptop`);
    const joined = await operation(device, "project.join", { projectId: state.ws });
    const defined = await operation(device, "define", {
      intent: { taskIds: [task], requirementIds: [], contractIds: [], plannedPaths: paths, summary: task, expectedSpecRevision: 1, expectedIntentRevision: 0 },
    });
    step(defined.data.requestOutcome === "admitted", `${name}'s device pairs, joins and declares ${task}`, defined.text);
    state.sessions.push({ device, sessionId: joined.data.binding.sessionId });
  }
  keep(state);
  const [ann, ben] = state.sessions;
  const both = (v) => v.candidate?.included.length === 2 && v.candidate.currency === "current";

  await save(ann, state.ws, DISCOUNT_PERCENT);
  await save(ben, state.ws, receipt("discountFor(c)"));
  const failed = await until(state, (v) => both(v) && v.state === "complete_failed");
  step(failed.ok, "two changes that each work alone fail together", failed.last);
  await save(ben, state.ws, receipt("discountFor(c) / 100"));
  const repaired = await until(state, (v) => both(v) && v.state === "complete_passed");
  step(repaired.ok, "the repair passes", repaired.last);
}

async function silent() {
  const state = load();
  const seen = await until(state, (v) => v.state !== "complete_passed" && v.reasons.some((r) => r.code === "CHECKS_UNREACHABLE"), 60);
  step(seen.ok, "with the checks service stopped the pass is not shown as current, and the room says why", seen.last);
}

async function back() {
  const seen = await until(load(), (v) => v.state === "complete_passed", 60);
  step(seen.ok, "with the service started again the pass is current again, without restarting the web server", seen.last);
}

await { project, journey, silent, back }[process.argv[2]]();
process.exit(failures);
