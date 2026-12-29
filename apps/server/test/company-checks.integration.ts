import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  cpSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool } from "pg";
import { canonicalHash, checkProfileDigest, type CheckProfile } from "@cocurrent/contracts";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { ChecksUnreachable } from "../src/collab/checks-client.js";
import { createRoomChecks, type CheckEntry, type RoomChecks } from "../src/collab/checks.js";
import { inspect, type RunnerModule } from "../src/checks-service.js";
import { checkProfileViolation } from "../../runner/src/demo-runner.ts";
import { CollabVerification } from "../src/collab/verification.js";
import { approveSpecProposal, proposeSpec, specProjectId } from "../src/collab/spec.js";
import { createPool } from "../src/pool.js";
import {
  accountSourceManifest,
  DEMO_GRAPH,
  DEMO_PROFILE,
  device,
  operation,
  seedM4,
  startServer,
  type M4Fixture,
} from "./support/m4-fixture.js";

/**
 * CC-012: a project's check is approved and a room is pinned through the product. Real routes, real
 * PostgreSQL, a real checks-file entry per project over real harness files and a real Git branch.
 * No container runs: the runner is a recording stand-in.
 */

const DATABASE_URL = process.env.COCURRENT_TEST_DATABASE_URL ?? "";
const PASSWORD = "correct horse battery staple";
const ORIGIN = "http://127.0.0.1:1";
type Server = Awaited<ReturnType<typeof startServer>>;
type Json = Record<string, any>;

const sha = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
const GIT_ENV = {
  PATH: process.env["PATH"] ?? "",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
};

interface Operator {
  root: string;
  trustedRoot: string;
  repository: string;
  entry: CheckEntry;
  git(...args: string[]): string;
  commit(subject: string): string;
  write(path: string, content: string | Buffer): void;
}

/** One project's harness files, baseline branch and checks-file entry. */
function operatorFor(
  pilotProjectId: string,
  profileId: string,
  files: Record<string, string | Buffer> = { "harness/run-check.mjs": "process.exit(0);\n" },
  acceptanceIds: string[] = ["ac.email", "ac.nowhere"],
): Operator {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cc012-checks-")));
  folders.push(root);
  const trustedRoot = join(root, "trusted");
  const repository = join(root, "baseline");
  mkdirSync(trustedRoot);
  mkdirSync(repository);
  const write = (path: string, content: string | Buffer) => {
    mkdirSync(join(trustedRoot, path, ".."), { recursive: true });
    writeFileSync(join(trustedRoot, path), content);
  };
  const inventory = Object.entries(files).map(([path, content]) => {
    write(path, content);
    return { path, sha256: sha(content) };
  });
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-C",
        repository,
        "-c",
        "user.name=cc012",
        "-c",
        "user.email=cc012@example.invalid",
        ...args,
      ],
      { env: GIT_ENV, encoding: "utf8" },
    ).trim();
  git("init", "--quiet", "--initial-branch=main");
  const commit = (subject: string) => {
    git("commit", "--quiet", "--allow-empty", "--cleanup=verbatim", "-m", subject);
    return git("rev-parse", "HEAD");
  };
  const image = String(DEMO_PROFILE.runnerImageDigest);
  const profile = {
    ...(DEMO_PROFILE as unknown as CheckProfile),
    profileId,
    fixtureDigest: canonicalHash({
      version: "demo-trusted-inventory-1",
      files: inventory.toSorted((a, b) => (a.path < b.path ? -1 : 1)),
    }),
    commands: [
      {
        ...(DEMO_PROFILE as any).commands[0],
        argv: ["/checks/harness/run-check.mjs", "--candidate", "/candidate"],
        acceptanceIds,
      },
    ],
  } as CheckProfile;
  return {
    root,
    trustedRoot,
    repository,
    git,
    commit,
    write,
    entry: {
      pilotProjectId,
      baselineRef: "refs/heads/main",
      baselineRepository: repository,
      trustedRoot,
      trustedInventory: inventory,
      privateRoot: join(root, "private"),
      imageRef: `node@${image}`,
      profile,
    },
  };
}

/** Every folder a test made, removed after it however it ended. */
const folders: string[] = [];

const refused = (answer: { status: number; error: Json }) => [
  answer.status,
  answer.error?.["details"]?.[0] ?? answer.error?.["code"],
];

const notAnswering = () => {
  throw new ChecksUnreachable();
};

describe.skipIf(DATABASE_URL === "")("CC-012: a project's check and a room's pins", () => {
  let pool: Pool;
  let fx: M4Fixture;
  /** Each test gets its own two projects, checks entries and server: approvals are never deleted. */
  let project = "";
  let other = "";
  let org = "";
  let a: Operator;
  let b: Operator;
  let commits: string[] = [];
  const runs: Json[] = [];
  const servers: Server[] = [];
  const verifications: CollabVerification[] = [];
  let server: Server;
  let checks: RoomChecks;
  /** Usernames by part: the approver (a PM), another PM, an engineer, a viewer, a stranger. */
  const names = { approver: "", pm: "", engineer: "", viewer: "", outsider: "" };
  const users = { approver: "", pm: "", engineer: "", viewer: "", outsider: "" };
  const cookies = new Map<string, string>();

  /** As the checks service builds it, with the container stood in for. */
  const checksOf = (entries: CheckEntry[]) => {
    const runner: RunnerModule = {
      checkProfileViolation,
      imageViolation: async () => null,
      runDemoCandidate: async (input) => {
        runs.push(input);
        return { candidateDigest: "", attemptId: input.attemptId, status: "passed", checks: [] };
      },
    };
    return createRoomChecks(entries, runner.runDemoCandidate, {
      inspect: (entry) => inspect(entry, runner),
    });
  };

  const serve = async (with_: RoomChecks | undefined) => {
    const verification =
      with_ === undefined
        ? undefined
        : new CollabVerification({ pool, databaseUrl: DATABASE_URL, checks: with_ });
    if (verification !== undefined) verifications.push(verification);
    const made = await startServer(pool, verification);
    servers.push(made);
    return made;
  };

  const signIn = async (username: string) => {
    const res = await fetch(`${server.origin}/pilot/v1/auth/login`, {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ username, password: PASSWORD }),
    });
    expect(res.status).toBe(200);
    return res.headers.get("set-cookie")?.split(";")[0] ?? "";
  };

  const as = async (
    who: keyof typeof names | null,
    method: string,
    path: string,
    body?: unknown,
    at: Server = server,
    origin = ORIGIN,
  ): Promise<{ status: number; data: Json; error: Json }> => {
    const res = await fetch(`${at.origin}/pilot/v1${path}`, {
      method,
      headers: {
        origin,
        ...(who === null ? {} : { cookie: cookies.get(who) ?? "" }),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const json = (await res.json()) as Json;
    return { status: res.status, data: json["data"], error: json["error"] };
  };
  const P = () => `/projects/${project}`;
  const digest = () => checkProfileDigest(a.entry.profile);
  const view = async (at: Server = server, who: keyof typeof names = "approver") =>
    (await as(who, "GET", `${P()}/checks`, undefined, at)).data;
  const approve = (
    body: Json = { expectedDigest: digest(), password: PASSWORD },
    at: Server = server,
    who: keyof typeof names | null = "approver",
  ) => as(who, "POST", `${P()}/checks/approve`, body, at);
  const openRoom = (body: Json = {}, at: Server = server, who: keyof typeof names = "pm") =>
    as(who, "POST", `${P()}/rooms`, { title: "Room", ...body }, at);
  const roomRow = async (id: string) =>
    (
      await pool.query<{
        epoch_id: string | null;
        base_commit: string | null;
        profile_id: string | null;
      }>("SELECT epoch_id, base_commit, profile_id FROM collab_rooms WHERE id = $1", [id])
    ).rows[0]!;
  const pin = (
    id: string,
    body: Json = {},
    at: Server = server,
    who: keyof typeof names | null = "pm",
  ) => as(who, "POST", `${P()}/rooms/${id}/pins`, body, at);
  const count = async (sql: string, args: unknown[] = []) =>
    Number((await pool.query<{ n: string }>(sql, args)).rows[0]?.n);
  const approvals = () =>
    count(
      "SELECT count(*) AS n FROM collab_check_profiles WHERE pilot_project_id = $1 AND state = 'approved'",
      [project],
    );
  const activity = (action: string) =>
    count("SELECT count(*) AS n FROM pilot_activity WHERE project_id = $1 AND action = $2", [
      project,
      action,
    ]);

  /** A project with an approved specification, the approver leading it, and no approved check. */
  const newProject = async () => {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO pilot_projects (id, organization_id, name, name_key, created_by)
       VALUES ($1, $2, $3, $3, $4)`,
      [id, org, `p-${id.slice(0, 8)}`, fx.lead],
    );
    for (const [part, authority] of [
      ["approver", "pm"],
      ["pm", "pm"],
      ["engineer", "member"],
      ["viewer", "viewer"],
    ] as const) {
      await pool.query(
        `INSERT INTO pilot_memberships (id, project_id, user_id, authority, task_role)
         VALUES ($1, $2, $3, $4, 'backend')`,
        [randomUUID(), id, users[part], authority],
      );
    }
    await pool.query(
      "INSERT INTO collab_project_leads (pilot_project_id, lead_user_id) VALUES ($1, $2)",
      [id, users.approver],
    );
    const lead = { kind: "user", userId: users.approver } as const;
    const proposal = await proposeSpec(pool, lead, {
      pilotProjectId: id,
      graph: { ...structuredClone(DEMO_GRAPH), projectId: specProjectId(id) },
      sourceManifest: accountSourceManifest(),
    });
    await approveSpecProposal(pool, lead, {
      pilotProjectId: id,
      proposalId: proposal.proposalId,
      expectedProposalDigest: proposal.proposalDigest,
      expectedRevision: 0,
    });
    return id;
  };

  beforeAll(async () => {
    const created = createPool(DATABASE_URL);
    if (created === null) throw new Error("no database");
    pool = created;
    fx = await seedM4(pool);
    org = (
      await pool.query<{ organization_id: string }>(
        "SELECT organization_id FROM pilot_projects WHERE id = $1",
        [fx.project],
      )
    ).rows[0]!.organization_id;
    users.approver = fx.lead;
    users.pm = fx.devices.p1.userId;
    users.engineer = fx.devices.p2.userId;
    users.viewer = fx.devices.p3.userId;
    users.outsider = fx.devices.outsider.userId;
    for (const part of Object.keys(names) as (keyof typeof names)[]) {
      names[part] = (
        await pool.query<{ username: string }>("SELECT username FROM pilot_users WHERE id = $1", [
          users[part],
        ])
      ).rows[0]!.username;
    }
    server = await serve(undefined);
    for (const part of Object.keys(names) as (keyof typeof names)[]) {
      cookies.set(part, await signIn(names[part]));
    }
  }, 120_000);

  beforeEach(async () => {
    await pool.query("DELETE FROM pilot_rate_limits");
    project = await newProject();
    other = await newProject();
    a = operatorFor(project, `profile.${project}`);
    b = operatorFor(other, `profile.${other}`);
    commits = [a.commit("first"), a.commit("second"), a.commit("third")];
    b.commit("other project");
    checks = checksOf([a.entry, b.entry]);
    server = await serve(checks);
  });

  afterEach(() => {
    for (const root of folders.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  afterAll(async () => {
    for (const v of verifications) await v.close();
    for (const s of servers) await s.app.close();
    await pool?.end();
  });

  /* ---------------------------------------------------------------- approval */

  test("only the approver, signed in from the dashboard with their password, approves", async () => {
    const body = { expectedDigest: digest(), password: PASSWORD };
    expect(refused(await approve(body, server, null))).toEqual([401, "UNAUTHENTICATED"]);
    expect(refused(await approve(body, server, "outsider"))).toEqual([404, "NOT_FOUND"]);
    const foreign = await as(
      "approver",
      "POST",
      `${P()}/checks/approve`,
      body,
      server,
      "http://elsewhere.invalid",
    );
    expect(foreign.status).toBe(403);
    // The approver's own paired device: a human act only.
    const theirs = await device(pool, project, fx.lead, "approver-laptop");
    const viaDevice = await fetch(`${server.origin}/pilot/v1${P()}/checks/approve`, {
      method: "POST",
      headers: { authorization: `Bearer ${theirs.secret}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(viaDevice.status).toBe(403);
    for (const who of ["pm", "engineer", "viewer"] as const) {
      expect(refused(await approve(body, server, who)), who).toEqual([403, "FORBIDDEN"]);
    }
    expect((await approve({ expectedDigest: digest() })).status).toBe(400);
    expect((await approve({ ...body, profile: a.entry.profile })).status).toBe(400);
    expect(refused(await approve({ ...body, password: "wrong password here" }))).toEqual([
      403,
      "FORBIDDEN",
    ]);
    expect(await approvals()).toBe(0);
  });

  test("a project without an approver has nobody to approve", async () => {
    await pool.query("DELETE FROM collab_project_leads WHERE pilot_project_id = $1", [project]);
    try {
      expect(refused(await approve())).toEqual([409, "NO_DESIGNATED_LEAD"]);
    } finally {
      await pool.query(
        "INSERT INTO collab_project_leads (pilot_project_id, lead_user_id) VALUES ($1, $2)",
        [project, fx.lead],
      );
    }
  });

  test("password attempts are limited", async () => {
    for (let i = 0; i < 5; i += 1) await approve({ expectedDigest: digest(), password: "nope" });
    expect((await approve()).status).toBe(429);
    expect(await approvals()).toBe(0);
  });

  test("nothing configured, or another digest than the one shown, is refused", async () => {
    const off = await serve(undefined);
    expect(refused(await approve(undefined, off))).toEqual([409, "CHECKS_NOT_CONFIGURED"]);
    const only = await serve(checksOf([b.entry]));
    expect(
      refused(
        await approve(
          { expectedDigest: checkProfileDigest(b.entry.profile), password: PASSWORD },
          only,
        ),
      ),
    ).toEqual([409, "CHECKS_NOT_CONFIGURED"]);
    // Another project's check, by its digest.
    expect(
      refused(
        await approve({
          expectedDigest: checkProfileDigest(b.entry.profile),
          password: PASSWORD,
        }),
      ),
    ).toEqual([409, "DIGEST_MISMATCH"]);
    expect(await approvals()).toBe(0);
  });

  test("a harness that is not what its hashes say cannot be approved", async () => {
    a.write("harness/run-check.mjs", "process.exit(0); // changed\n");
    expect(refused(await approve())).toEqual([409, "HARNESS_CHANGED"]);
    const shown = await view();
    expect(shown["canApprove"]).toBe(false);
    expect(shown["check"]["files"][0]).toMatchObject({ note: "mismatch", text: null });
    expect(shown["check"]["problems"]).toEqual([
      "harness/run-check.mjs no longer matches its recorded hash",
    ]);
    a.write("harness/run-check.mjs", "process.exit(0);\n");

    expect(await approvals()).toBe(0);
  });

  /** Holds the project's lead row, as an approval does, until `release`; counts who waits. */
  const holdLead = async () => {
    const holder = await pool.connect();
    await holder.query("BEGIN");
    await holder.query(
      "SELECT 1 FROM collab_project_leads WHERE pilot_project_id = $1 FOR UPDATE",
      [project],
    );
    const waiting = async (expected: number) => {
      let seen = 0;
      for (let i = 0; i < 200 && seen < expected; i += 1) {
        await new Promise((r) => setTimeout(r, 25));
        seen = await count(
          `SELECT count(*) AS n FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'`,
        );
      }
      return seen;
    };
    const release = async () => {
      await holder.query("COMMIT");
      holder.release();
    };
    return { holder, waiting, release };
  };

  test("two approvals at once wait for the lead lock and make one row", async () => {
    const lead = await holdLead();
    const both = Promise.all([approve(), approve()]);
    expect(await lead.waiting(2)).toBe(2);
    await lead.release();
    expect((await both).map((r) => r.data["replayed"]).toSorted()).toEqual([false, true]);
    expect(await approvals()).toBe(1);
  });

  test("an approval records who and when, once, however often it is repeated", async () => {
    const before = await activity("check_profile.approved");
    const answers = await Promise.all([approve(), approve()]);
    expect(answers.map((r) => r.status)).toEqual([200, 200]);
    expect(answers.map((r) => r.data["replayed"]).toSorted()).toEqual([false, true]);
    expect((await approve()).data["replayed"]).toBe(true);
    expect(await approvals()).toBe(1);
    expect(await activity("check_profile.approved")).toBe(before + 1);
    const shown = await view(server, "viewer");
    expect(shown["state"]).toBe("approved");
    expect(shown["approval"]["by"]).toBeTruthy();
    expect(shown["canApprove"]).toBe(false);
  });

  test("the harness folder may hold only what is listed", async () => {
    const o = operatorFor(project, "profile.unlisted");
    o.write("harness/assert.mjs", "export default 1;\n");
    for (let i = 0; i < 5; i += 1) o.write(`extra/${String(i)}.mjs`, "x\n");
    symlinkSync("/etc", join(o.trustedRoot, "linked"));
    o.commit("base"); // an empty repository has no branch, which is a problem of its own
    const at = await serve(checksOf([o.entry]));
    const shown = await view(at);
    expect(shown["canApprove"]).toBe(false);
    expect(shown["check"]["problems"]).toHaveLength(1);
    expect(shown["check"]["problems"][0]).toMatch(
      /^the trusted check folder on the server holds what is not on the approved list: ([^,;]+, ){4}[^,;]+ \(7 in all\); the operator needs to remove it/,
    );
    const answer = await approve(
      { expectedDigest: checkProfileDigest(o.entry.profile), password: PASSWORD },
      at,
    );
    expect(refused(answer)).toEqual([409, "HARNESS_CHANGED"]);
    expect(await approvals()).toBe(0);
  });

  test("a credential in any listed file blocks approval; other unshown files do not", async () => {
    const token = `ghp_${"a1B2c3D4e5".repeat(4).slice(0, 36)}`;
    // Across the end of the first piece a large file is scanned in.
    const big = Buffer.alloc((1 << 20) + 200_000, " ");
    big.write(token, (1 << 20) - 10);
    for (const [name, content] of [
      ["big.mjs", big],
      ["blob.bin", Buffer.concat([Buffer.from([0, 255, 10]), Buffer.from(`${token}\n`)])],
    ] as const) {
      const o = operatorFor(project, `profile.${name}`, { [name]: content });
      const at = await serve(checksOf([o.entry]));
      for (let load = 0; load < 2; load += 1) {
        const shown = await view(at);
        expect(shown["check"]["files"][0], name).toMatchObject({ note: "credential" });
        expect(shown["check"]["problems"][0]).toBe(
          `${name} holds what looks like a credential; the operator needs to take it out`,
        );
      }
      const body = { expectedDigest: checkProfileDigest(o.entry.profile), password: PASSWORD };
      expect(refused(await approve(body, at))).toEqual([409, "HARNESS_CREDENTIAL"]);
    }
    const unseen = operatorFor(project, "profile.unseen", {
      // The file the command runs: the gate wants it listed.
      "harness/run-check.mjs": "process.exit(0);\n",
      "big.mjs": Buffer.alloc(70_000, " "),
      "blob.bin": Buffer.from([0, 255]),
    });
    unseen.commit("base");
    const at = await serve(checksOf([unseen.entry]));
    expect((await view(at))["canApprove"]).toBe(true);
  });

  test("a file the server cannot read, or reached through a link, is a named problem", async () => {
    const o = operatorFor(project, "profile.unreadable", {
      "locked.mjs": "1\n",
      "sub/inner.mjs": "2\n",
    });
    chmodSync(join(o.trustedRoot, "locked.mjs"), 0o000);
    // A link that stays inside the folder: the runner refuses it all the same.
    renameSync(join(o.trustedRoot, "sub"), join(o.trustedRoot, "store"));
    symlinkSync("store", join(o.trustedRoot, "sub"));
    const shown = await view(await serve(checksOf([o.entry])));
    expect(shown["check"]["files"].map((f: Json) => f["note"])).toEqual(["unreadable", "missing"]);
    expect(shown["check"]["problems"]).toContain("locked.mjs cannot be read by the server");
    expect(shown["check"]["problems"]).toContain(
      "sub/inner.mjs is not a file in the harness folder",
    );
    chmodSync(join(o.trustedRoot, "locked.mjs"), 0o600);
  });

  test("nothing outside the harness folder is read, whatever a path says", async () => {
    const o = operatorFor(project, "profile.outside");
    writeFileSync(join(o.root, "outside.mjs"), "not yours\n");
    // Straight to RoomChecks: the checks file refuses such a path at start.
    const direct = checksOf([
      {
        ...o.entry,
        trustedInventory: [{ path: "../outside.mjs", sha256: sha("not yours\n") }],
      },
    ]);
    const { files } = await direct.harness(project);
    expect(files[0]).toMatchObject({ note: "missing", text: null });
  });

  test("a commit with an impossible date breaks neither the list nor opening a room", async () => {
    await approve();
    const tree = a.git("rev-parse", "HEAD^{tree}");
    const who = "a <a@example.invalid> 99999999999999 +0000";
    const bad = execFileSync(
      "git",
      ["-C", a.repository, "hash-object", "-t", "commit", "-w", "--stdin", "--literally"],
      {
        env: GIT_ENV,
        encoding: "utf8",
        input: `tree ${tree}\nparent ${commits[2]}\nauthor ${who}\ncommitter ${who}\n\nbad date\n`,
      },
    ).trim();
    a.git("update-ref", "refs/heads/main", bad);
    const listed = await as("pm", "GET", `${P()}/checks/commits`);
    expect(listed.status).toBe(200);
    expect(listed.data["commits"][0]).toEqual({ commit: bad, subject: "bad date", at: null });
    expect(listed.data["commits"]).toHaveLength(4);
    const opened = await openRoom();
    expect(opened.status).toBe(201);
    expect(opened.data["checks"]["pinned"]["baseCommit"]).toBe(bad);
    const laptop = await device(pool, project, users.pm, "date-laptop");
    const viaDevice = await fetch(`${server.origin}/pilot/v1${P()}/rooms`, {
      method: "POST",
      headers: { authorization: `Bearer ${laptop.secret}`, "content-type": "application/json" },
      body: JSON.stringify({ title: "t" }),
    });
    expect(viaDevice.status).toBe(201);
  });

  test("the repository's own settings start no program and fake no ancestry", async () => {
    await approve();
    a.git("checkout", "--quiet", "-b", "side", commits[0]!);
    const off = a.commit("off the branch");
    a.git("checkout", "--quiet", "main");
    const onBranch = async () => (await checks.find(project, off))?.onBranch;
    // A grafts file and a replacement ref can each claim the branch descends from that commit.
    writeFileSync(join(a.repository, ".git/info/grafts"), `${commits[2]} ${off}\n`);
    expect(await onBranch()).toBe(false);
    rmSync(join(a.repository, ".git/info/grafts"));
    a.git("replace", "--graft", commits[2]!, off);
    expect(await onBranch()).toBe(false);
    a.git("replace", "--delete", commits[2]!);
    // A partial clone would run `uploadpack` to fetch a commit it does not have.
    const marker = join(a.root, "ran");
    const program = join(a.root, "uploadpack.sh");
    writeFileSync(program, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`, { mode: 0o755 });
    for (const [key, value] of [
      ["core.repositoryformatversion", "1"],
      ["extensions.partialClone", "origin"],
      ["remote.origin.url", a.repository],
      ["remote.origin.promisor", "true"],
      ["remote.origin.uploadpack", program],
    ]) {
      a.git("config", key!, value!);
    }
    expect(await checks.find(project, "1".repeat(40))).toBeNull();
    expect(existsSync(marker)).toBe(false);
  });

  test("git reads no one's global configuration", async () => {
    const home = mkdtempSync(join(tmpdir(), "cc012-home-"));
    folders.push(home);
    mkdirSync(join(home, "git"));
    for (const file of [".gitconfig", "git/config"]) writeFileSync(join(home, file), "[[[\n");
    const saved = { ...process.env };
    Object.assign(process.env, {
      HOME: home,
      XDG_CONFIG_HOME: home,
      GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
    });
    try {
      expect(await checks.commits(project)).toHaveLength(3);
    } finally {
      process.env = saved;
    }
  });

  test("an approver disabled while the request waits for the lock approves nothing", async () => {
    const lead = await holdLead();
    const waiting = approve();
    expect(await lead.waiting(1)).toBeGreaterThan(0);
    await pool.query("UPDATE pilot_users SET disabled_at = now() WHERE id = $1", [users.approver]);
    try {
      await lead.release();
      expect(refused(await waiting)).toEqual([403, "FORBIDDEN"]);
      expect(await approvals()).toBe(0);
    } finally {
      await pool.query("UPDATE pilot_users SET disabled_at = NULL WHERE id = $1", [users.approver]);
      cookies.set("approver", await signIn(names.approver));
    }
  });

  test("a device neither reads a check, lists commits nor sets a room up", async () => {
    const room = (await openRoom()).data;
    await approve();
    const laptop = await device(pool, project, users.approver, "approvers-laptop");
    for (const [method, path] of [
      ["GET", "checks"],
      ["GET", "checks/commits"],
      ["POST", `rooms/${room["id"]}/pins`],
    ] as const) {
      const res = await fetch(`${server.origin}/pilot/v1${P()}/${path}`, {
        method,
        headers: {
          authorization: `Bearer ${laptop.secret}`,
          ...(method === "POST" ? { "content-type": "application/json" } : {}),
        },
        ...(method === "POST" ? { body: "{}" } : {}),
      });
      expect(res.status, path).toBe(403);
      expect(((await res.json()) as Json)["error"]["message"]).toBe(
        "this is done by a person signed in to the dashboard, not by a paired device",
      );
    }
    expect((await roomRow(room["id"])).base_commit).toBeNull();
  });

  /* ---------------------------------------------------------------- the page */

  test("every member reads what the check is; the states say where it stands", async () => {
    const off = await serve(undefined);
    expect(await view(off)).toMatchObject({ state: "not_configured", check: null });
    const shown = await view(server, "viewer");
    expect(shown).toMatchObject({
      state: "not_approved",
      canApprove: false,
      youApprove: false,
      approval: null,
    });
    expect(await view()).toMatchObject({ canApprove: true, youApprove: true });
    expect(shown["check"]["digest"]).toBe(digest());
    expect(shown["check"]["files"][0]).toMatchObject({
      path: "harness/run-check.mjs",
      text: "process.exit(0);\n",
      note: null,
    });
    const [email, nowhere] = shown["check"]["commands"][0]["covers"];
    expect(email).toMatchObject({ id: "ac.email" });
    expect(email["title"]).toBeTruthy();
    expect(email["requirements"]).toEqual(["Update email"]);
    expect(nowhere).toEqual({ id: "ac.nowhere", title: null, requirements: [] });
    expect((await as("outsider", "GET", `${P()}/checks`)).status).toBe(404);

    await approve();
    const later = await serve(
      checksOf([{ ...a.entry, profile: { ...a.entry.profile, profileId: "profile.a2" } }]),
    );
    expect((await view(later))["state"]).toBe("changed");
  });

  test("harness text is bounded, never a credential, and cannot act on the page", async () => {
    const files = {
      "a.mjs": "const x = '\u202E evil';\r\nconsole.log(\u0007x);\n",
      "key.mjs": `const token = "ghp_${"a1B2c3D4e5".repeat(4).slice(0, 36)}";\n`,
      "big.mjs": `// ${"x".repeat(70_000)}\n`,
      "blob.bin": Buffer.from([0, 1, 2, 255]),
      "link.mjs": "replaced by a link below\n",
      ...Object.fromEntries(
        Array.from({ length: 10 }, (_, i) => [`m${String(i)}.mjs`, `// ${"y".repeat(60_000)}\n`]),
      ),
    };
    const o = operatorFor(project, "profile.files", files);
    rmSync(join(o.trustedRoot, "link.mjs"));
    writeFileSync(join(o.root, "outside.mjs"), "replaced by a link below\n");
    symlinkSync(join(o.root, "outside.mjs"), join(o.trustedRoot, "link.mjs"));
    const at = await serve(checksOf([o.entry]));
    const shown = (await view(at))["check"]["files"] as Json[];
    const by = new Map(shown.map((f) => [f["path"] as string, f]));
    expect(by.get("a.mjs")!["text"]).toBe("const x = '\\u{202E} evil';\nconsole.log(\\u{7}x);\n");
    expect(by.get("key.mjs")).toMatchObject({ note: "credential", text: null });
    expect(JSON.stringify(shown)).not.toContain("ghp_");
    expect(by.get("big.mjs")).toMatchObject({ note: "too_large", text: null });
    expect(by.get("blob.bin")).toMatchObject({ note: "binary", text: null });
    expect(by.get("link.mjs")).toMatchObject({ note: "missing", text: null });
    const total = shown.reduce((n, f) => n + (f["text"] === null ? 0 : (f["size"] as number)), 0);
    expect(total).toBeLessThanOrEqual(512 * 1024);
    expect(shown.filter((f) => f["note"] === "too_large").length).toBeGreaterThan(1);
  });

  test("prose keeps its joiners; harness text writes them out", async () => {
    const persian = "\u0645\u06CC\u200C\u0634\u0648\u062F \u{1F469}\u200D\u{1F4BB}";
    const o = operatorFor(project, "profile.joiners", { "j.mjs": `// ${persian}\n` });
    o.commit(`${persian} \u202E`);
    const at = await serve(checksOf([o.entry]));
    const listed = (await as("pm", "GET", `${P()}/checks/commits`, undefined, at)).data[
      "commits"
    ] as Json[];
    expect(listed[0]!["subject"]).toBe(`${persian} \\u{202E}`);
    const file = (await view(at))["check"]["files"][0]["text"] as string;
    expect(file).toContain("\\u{200C}");
    expect(file).toContain("\\u{200D}");
  });

  test("a commit once read is shown from memory, and pinning still asks the repository", async () => {
    const room = (await openRoom({}, await serve(undefined))).data;
    await approve();
    await pin(room["id"], { baseCommit: commits[1] });
    const shown = async () =>
      (await as("pm", "GET", `${P()}/rooms/${room["id"]}`)).data["checks"]["pinned"]["subject"];
    expect(await shown()).toBe("second");
    // The repository goes away: what was read is still shown, and nothing new is pinned from it.
    renameSync(a.repository, `${a.repository}.gone`);
    try {
      expect(await shown()).toBe("second");
      expect(await checks.find(project, commits[1]!)).toBeNull();
    } finally {
      renameSync(`${a.repository}.gone`, a.repository);
    }
  });

  test("the commits offered are the branch's newest twenty, with bounded harmless subjects", async () => {
    const o = operatorFor(project, "profile.many");
    for (let i = 0; i < 22; i += 1) o.commit(`c${String(i)}`);
    o.commit(`x\u202Ey ${"z".repeat(5_000)}`);
    const at = await serve(checksOf([o.entry]));
    const listed = (await as("pm", "GET", `${P()}/checks/commits`, undefined, at)).data[
      "commits"
    ] as Json[];
    expect(listed).toHaveLength(20);
    expect(listed[0]!["subject"].startsWith("x\\u{202E}y zz")).toBe(true);
    expect(listed[0]!["subject"].length).toBeLessThan(220);
    expect(listed[1]!["subject"]).toBe("c21");
    for (const who of ["engineer", "viewer"] as const) {
      expect((await as(who, "GET", `${P()}/checks/commits`, undefined, at)).status).toBe(403);
    }
  });

  /* ------------------------------------------------------------ opening a room */

  test("an approved check pins the room as it opens: the newest commit, or the one chosen", async () => {
    await approve();
    const before = await activity("room.pinned");
    const newest = await openRoom();
    expect(newest.status).toBe(201);
    expect(newest.data["checks"]).toEqual({
      pinned: { baseCommit: commits[2], subject: "third" },
      reason: null,
    });
    const row = await roomRow(newest.data["id"]);
    expect(row.base_commit).toBe(commits[2]);
    expect(row.epoch_id).toMatch(/^epoch\.[0-9a-f-]{36}$/);
    expect(row.profile_id).not.toBeNull();
    const older = await openRoom({ baseCommit: commits[0] });
    expect((await roomRow(older.data["id"])).base_commit).toBe(commits[0]);
    expect((await roomRow(older.data["id"])).epoch_id).not.toBe(row.epoch_id);
    expect(await activity("room.pinned")).toBe(before + 2);
    const shown = (await as("viewer", "GET", `${P()}/rooms/${older.data["id"]}`)).data["checks"];
    expect(shown).toMatchObject({
      canPin: false,
      pinned: { baseCommit: commits[0], subject: "first", check: { configured: true } },
    });
    expect(shown["pinned"]["check"]["approvedBy"]).toBeTruthy();
  });

  test("only a full hash on the branch is a starting commit", async () => {
    await approve();
    a.git("checkout", "--quiet", "-b", "side", commits[0]!);
    const off = a.commit("off the branch");
    a.git("checkout", "--quiet", "main");
    a.git("tag", "-a", "-m", "tag", "v1", commits[1]!);
    const tag = a.git("rev-parse", "v1");
    const rooms = () =>
      count("SELECT count(*) AS n FROM collab_rooms WHERE pilot_project_id = $1", [project]);
    for (const commit of [off, tag, "0".repeat(40)]) {
      expect(refused(await openRoom({ baseCommit: commit })), commit).toEqual([
        409,
        "COMMIT_NOT_ON_BRANCH",
      ]);
    }
    for (const value of [commits[1]!.slice(0, 12), "--all", "main", "HEAD~1", 7, null]) {
      expect((await openRoom({ baseCommit: value })).status, String(value)).toBe(400);
    }
    expect(await rooms()).toBe(0);
    // Rewound: a commit that was on the branch no longer is.
    a.git("update-ref", "refs/heads/main", commits[0]!);
    expect(refused(await openRoom({ baseCommit: commits[2] }))).toEqual([
      409,
      "COMMIT_NOT_ON_BRANCH",
    ]);
  });

  test("a coding session never chooses the commit: it gets the newest, and the answer names it", async () => {
    await approve();
    const laptop = await device(pool, project, users.pm, "pm-laptop");
    const post = (body: Json) =>
      fetch(`${server.origin}/pilot/v1${P()}/rooms`, {
        method: "POST",
        headers: { authorization: `Bearer ${laptop.secret}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    expect((await post({ title: "t", baseCommit: commits[0] })).status).toBe(400);
    const made = await post({ title: "t" });
    expect(made.status).toBe(201);
    const { data } = (await made.json()) as Json;
    expect(data["checks"]["pinned"]).toEqual({ baseCommit: commits[2], subject: "third" });
  });

  test("without an approved check of this project a room opens unchecked, and says why", async () => {
    const reason = async (at: Server) => {
      const made = await openRoom({}, at);
      expect(made.status).toBe(201);
      expect(await roomRow(made.data["id"])).toEqual({
        epoch_id: null,
        base_commit: null,
        profile_id: null,
      });
      return made.data["checks"]["reason"];
    };
    expect(await reason(await serve(undefined))).toBe("not_configured");
    expect(await reason(server)).toBe("not_approved");
    await approve();
    const changed = await serve(
      checksOf([{ ...a.entry, profile: { ...a.entry.profile, profileId: "profile.a2" } }]),
    );
    expect(await reason(changed)).toBe("changed");
  });

  test("an approved check with no starting commit opens no room, whatever the reason", async () => {
    await approve();
    /** A copy of the project's repository with one thing wrong with it. */
    const broken = (damage: (repository: string) => void) => {
      const copy = realpathSync(mkdtempSync(join(tmpdir(), "cc012-broken-")));
      cpSync(a.repository, copy, { recursive: true });
      damage(copy);
      return checksOf([{ ...a.entry, baselineRepository: copy }]);
    };
    const rooms = async () => (await pool.query("SELECT 1 FROM collab_rooms")).rowCount;
    const before = await rooms();
    const cases: [string, RoomChecks | undefined][] = [
      [
        "the refs folder is missing",
        broken((at) => rmSync(join(at, ".git/refs/heads"), { recursive: true })),
      ],
      ["the branch was deleted", broken((at) => rmSync(join(at, ".git/refs/heads/main")))],
      ["the repository cannot be read", broken((at) => chmodSync(join(at, ".git"), 0o000))],
      ["the entry was removed from the checks file", checksOf([b.entry])],
      ["the server has no checks at all", undefined],
    ];
    for (const [name, offered] of cases) {
      const at = await serve(offered);
      const made = await openRoom({}, at);
      expect([made.status, made.error?.details], name).toEqual([409, ["NO_STARTING_COMMIT"]]);
      expect(made.error.message, name).toMatch(/try again.*person who runs the server/);
    }
    expect(await rooms()).toBe(before);
  });

  test("opening while the approval is being committed waits for it and is pinned", async () => {
    const lead = await holdLead();
    await lead.holder.query(
      `INSERT INTO collab_check_profiles
         (id, pilot_project_id, profile, profile_digest, submitted_by_user, state,
          approved_by_user, approved_at)
       VALUES ($1, $2, $3::jsonb, $4, $5, 'approved', $5, now())`,
      [randomUUID(), project, JSON.stringify(a.entry.profile), digest(), fx.lead],
    );
    const opening = openRoom();
    expect(await lead.waiting(1)).toBeGreaterThan(0);
    await lead.release();
    expect((await opening).data["checks"]["pinned"]["baseCommit"]).toBe(commits[2]);
  });

  /* ------------------------------------------------------------- pinning later */

  test("a room opened without checks is set up once, by whoever may open rooms", async () => {
    const room = (await openRoom()).data;
    const id = room["id"] as string;
    expect(refused(await pin(id))).toEqual([409, "CHECK_NOT_APPROVED"]);
    await approve();
    expect((await as("pm", "GET", `${P()}/rooms/${id}`)).data["checks"]["canPin"]).toBe(true);
    expect(refused(await pin(id, {}, server, null))).toEqual([401, "UNAUTHENTICATED"]);
    expect((await pin(id, {}, server, "outsider")).status).toBe(404);
    for (const who of ["engineer", "viewer"] as const) {
      expect((await pin(id, {}, server, who)).status, who).toBe(403);
    }
    expect((await pin(randomUUID())).status).toBe(404);
    // Another project's room through an address the same person may open rooms in.
    expect((await as("pm", "POST", `/projects/${other}/rooms/${id}/pins`, {})).status).toBe(404);
    const foreign = await as(
      "pm",
      "POST",
      `${P()}/rooms/${id}/pins`,
      {},
      server,
      "http://elsewhere.invalid",
    );
    expect(foreign.status).toBe(403);
    expect(refused(await pin(id, {}, await serve(undefined)))).toEqual([
      409,
      "NO_STARTING_COMMIT",
    ]);
    const changed = await serve(
      checksOf([{ ...a.entry, profile: { ...a.entry.profile, profileId: "profile.a2" } }]),
    );
    expect(refused(await pin(id, {}, changed))).toEqual([409, "CHECK_NOT_APPROVED"]);
    expect(refused(await pin(id, { baseCommit: "0".repeat(40) }))).toEqual([
      409,
      "COMMIT_NOT_ON_BRANCH",
    ]);
    const gone = await serve(checksOf([{ ...a.entry, baselineRef: "refs/heads/gone" }]));
    expect(refused(await pin(id, {}, gone))).toEqual([409, "NO_STARTING_COMMIT"]);
    expect((await pin(id, { extra: 1 })).status).toBe(400);
    expect(await roomRow(id)).toEqual({ epoch_id: null, base_commit: null, profile_id: null });

    const before = await activity("room.pinned");
    const set = await pin(id, { baseCommit: commits[1] });
    expect(set.data["pinned"]).toEqual({ baseCommit: commits[1], subject: "second" });
    expect((await roomRow(id)).base_commit).toBe(commits[1]);
    expect(await activity("room.pinned")).toBe(before + 1);
    expect(refused(await pin(id))).toEqual([409, "ROOM_PINNED"]);
    expect((await roomRow(id)).base_commit).toBe(commits[1]);
  });

  test("a closed room is not set up", async () => {
    // Opened while the project had no approved check.
    const room = (await openRoom({}, await serve(undefined))).data;
    await approve();
    expect((await as("pm", "POST", `${P()}/rooms/${room["id"]}/close`, {})).status).toBe(200);
    expect(refused(await pin(room["id"]))).toEqual([409, "ROOM_CLOSED"]);
  });

  test("two people setting up one room at once: one commit wins, one event is written", async () => {
    const room = (await openRoom({}, await serve(undefined))).data;
    await approve();
    const answers = await Promise.all([
      pin(room["id"], { baseCommit: commits[0] }),
      pin(room["id"], { baseCommit: commits[1] }, server, "approver"),
    ]);
    expect(answers.map((r) => r.status).toSorted()).toEqual([200, 409]);
    const won = answers.find((r) => r.status === 200)!.data["pinned"]["baseCommit"];
    expect((await roomRow(room["id"])).base_commit).toBe(won);
    expect(
      await count(
        "SELECT count(*) AS n FROM collab_events WHERE room_id = $1 AND type = 'room.checks_on'",
        [room["id"]],
      ),
    ).toBe(1);
  });

  test("a session already in the room learns that checks are on, from status and events", async () => {
    const off = await serve(undefined);
    const room = (await openRoom({}, off)).data;
    const who = await device(pool, project, users.engineer, "eng-laptop");
    await operation(server.origin, who, "project.join", { projectId: room["roomId"] });
    const status = async () =>
      (await operation(server.origin, who, "status", {})).json["data"]["verification"]["state"];
    expect(await status()).toBe("setup_required");
    await approve();
    await pin(room["id"]);
    expect(await status()).toBe("awaiting_participants");
    const events = await pool.query<{ summary: string; audience: string }>(
      "SELECT summary, audience FROM collab_events WHERE room_id = $1 AND type = 'room.checks_on'",
      [room["id"]],
    );
    expect(events.rows).toEqual([
      {
        audience: "all",
        summary: expect.stringContaining(`cocurrent-pilot companion --room ${room["roomId"]}`),
      },
    ]);
  });

  /* ----------------------------------------------------- no pass without approval */

  test("a room runs only its own project's configured check, and only the approved one", async () => {
    await approve();
    const room = (await openRoom()).data;
    const state = async (at: Server) =>
      (await as("pm", "GET", `${P()}/rooms/${room["id"]}`, undefined, at)).data["verification"];
    expect((await state(server))["state"]).toBe("awaiting_participants");
    // The checks file changed, or this project's entry went: nothing here is verified.
    const changed = await serve(
      checksOf([{ ...a.entry, profile: { ...a.entry.profile, profileId: "profile.a2" } }]),
    );
    expect(await state(changed)).toMatchObject({
      state: "setup_required",
      reasons: [{ detail: "the configured check is not the one this room was set up with" }],
    });
    expect((await state(await serve(checksOf([b.entry]))))["state"]).toBe("setup_required");

    // The runner is never called for another project's check, even one that hashes to the job's.
    const job = {
      checkProfileDigest: digest(),
      baseCommit: commits[2],
      participants: [],
      policyVersion: "0.2.0",
      projectId: room["roomId"],
      epochId: "epoch.x",
      specRevision: 1,
      runnerImageDigest: a.entry.profile.runnerImageDigest,
      imageIdentityKind: "registry-manifest",
    } as never;
    const input = { job, attemptId: "att.x", snapshots: [], profile: a.entry.profile };
    runs.length = 0;
    for (const [whose, entries] of [
      [other, [a.entry, b.entry]],
      [project, [b.entry]],
      [project, [{ ...a.entry, profile: { ...a.entry.profile, profileId: "profile.a2" } }]],
    ] as const) {
      expect(await checksOf([...entries]).run(whose, input)).toMatchObject({
        status: "setup_required",
      });
    }
    expect(runs).toEqual([]);
    expect(await checks.run(project, input)).toMatchObject({ status: "passed" });
    expect(runs).toHaveLength(1);
  });

  test("a silent checks service is its own state, never no check configured", async () => {
    // Opened while the project had no approved check.
    const room = (await openRoom({}, await serve(undefined))).data;
    await approve();
    let up = false;
    const silent = await serve({
      ...checks,
      reachable: () => up,
      configured: (id) => (up ? checks.configured(id) : undefined),
      harness: async (id) => (up ? checks.harness(id) : notAnswering()),
      commits: async (id) => (up ? checks.commits(id) : notAnswering()),
      commit: async (id, commit) => (up ? checks.commit(id, commit) : notAnswering()),
      find: async (id, commit) => (up ? checks.find(id, commit) : notAnswering()),
      problems: async (id) => (up ? checks.problems(id) : notAnswering()),
    });
    const page = () => as("approver", "GET", `${P()}/checks`, undefined, silent);
    expect((await page()).data).toMatchObject({
      state: "unreachable",
      check: null,
      canApprove: false,
    });
    expect(refused(await approve(undefined, silent))).toEqual([409, "CHECKS_UNREACHABLE"]);
    expect(refused(await pin(room["id"], {}, silent))).toEqual([409, "CHECKS_UNREACHABLE"]);
    const seen = (await as("pm", "GET", `${P()}/rooms/${room["id"]}`, undefined, silent)).data;
    expect(seen["checks"]["state"]).toBe("unreachable");
    expect(seen["verification"]["reasons"].map((r: Json) => r["code"])).toContain(
      "CHECKS_UNREACHABLE",
    );
    expect(JSON.stringify(seen)).not.toMatch(/no check is configured/);
    // The project has an approved check: no room opens without it, from the page or a session.
    const rooms = async () =>
      (await pool.query("SELECT 1 FROM collab_rooms WHERE pilot_project_id = $1", [project]))
        .rowCount;
    const before = await rooms();
    const quiet = await as("pm", "POST", `${P()}/rooms`, { title: "quiet" }, silent);
    expect(refused(quiet)).toEqual([409, "CHECKS_UNREACHABLE"]);
    expect(quiet.error?.["message"]).toContain("try again in a moment");
    const laptop = await device(pool, project, users.pm, "quiet-laptop");
    const session = await fetch(`${silent.origin}/pilot/v1${P()}/rooms`, {
      method: "POST",
      headers: { authorization: `Bearer ${laptop.secret}`, "content-type": "application/json" },
      body: JSON.stringify({ title: "quiet" }),
    });
    expect(session.status).toBe(409);
    expect(await rooms()).toBe(before);
    // A project that never approved one opens as before.
    const theirs = await as("approver", "POST", `/projects/${other}/rooms`, { title: "B" }, silent);
    expect(theirs.data["checks"]).toEqual({ pinned: null, reason: "unreachable" });
    // The service dies between the cached configuration and the harness text: still not an error.
    up = true;
    const dying = await serve({ ...checks, harness: async () => notAnswering() });
    expect((await as("approver", "GET", `${P()}/checks`, undefined, dying)).data["state"]).toBe(
      "unreachable",
    );
  });

  test("a service silent at the first look and back at the next opens and pins nothing", async () => {
    // Opened while the project had no approved check.
    const room = (await openRoom({}, await serve(undefined))).data;
    await approve();
    // As the real client: what it says changes only between ticks, never between two reads of one.
    let armed = false;
    let back = true;
    const silent = () => {
      if (armed) {
        armed = false;
        back = false;
        queueMicrotask(() => (back = true));
      }
      return !back;
    };
    const at = await serve({
      ...checks,
      reachable: () => !silent(),
      configured: (id) => (silent() ? undefined : checks.configured(id)),
    });
    const rooms = async () =>
      (await pool.query("SELECT 1 FROM collab_rooms WHERE pilot_project_id = $1", [project]))
        .rowCount;
    const before = await rooms();
    armed = true;
    const opened = await as("pm", "POST", `${P()}/rooms`, { title: "flicker" }, at);
    expect(refused(opened)).toEqual([409, "CHECKS_UNREACHABLE"]);
    expect(await rooms()).toBe(before);
    armed = true;
    expect(refused(await pin(room["id"], {}, at))).toEqual([409, "CHECKS_UNREACHABLE"]);
  });

  test("a checks file that was not taken is a note: it blocks nothing", async () => {
    const at = await serve({ ...checks, note: () => "the checks file was not taken" });
    const shown = await view(at);
    expect(shown["note"]).toBe("the checks file was not taken");
    expect(shown["canApprove"]).toBe(true);
    expect((await approve(undefined, at)).status).toBe(200);
    expect((await view(at))["state"]).toBe("approved");
  });

  test("one project's approval is no approval for another", async () => {
    await approve();
    const theirs = (await as("approver", "GET", `/projects/${other}/checks`)).data;
    expect(theirs["state"]).toBe("not_approved");
    const made = await as("approver", "POST", `/projects/${other}/rooms`, { title: "B" });
    expect(made.data["checks"]).toEqual({ pinned: null, reason: "not_approved" });
  });
});
