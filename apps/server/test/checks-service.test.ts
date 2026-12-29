import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer as createHttpServer, request } from "node:http";
import { createServer, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { checkProfileDigest, type CheckProfile, type RunnerJob } from "@cocurrent/contracts";
import { afterEach, describe, expect, test, vi } from "vitest";
import { checkProfileViolation, demoFixtureDigest } from "../../runner/src/demo-runner.ts";
import { main } from "../src/checks-serve-cli.js";
import {
  MAX_WAITING,
  checksLabel,
  createChecksService,
  inspect,
  removeLeftovers,
  type ChecksServiceOptions,
  type RunnerModule,
} from "../src/checks-service.js";
import { remoteChecks } from "../src/collab/checks-client.js";
import { Turns } from "../src/collab/turns.js";
import { CLEANUP_FAILED, readChecksFile, type CheckEntry } from "../src/collab/checks.js";
import { createOperability } from "../src/operability.js";
import { DEMO_PROFILE } from "./support/m4-fixture.js";

/**
 * D07: the checks service and the web server's side of it, over a real Unix socket, with the
 * runner's container stage stood in for. The hostile cases speak to the socket as a broken-into web
 * server would.
 */

const PROJECT = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const IMAGE = `sha256:${"a".repeat(64)}`;
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const undo of cleanups.splice(0).toReversed()) await undo();
});

/** A short folder: a Unix socket's path has about 100 bytes. */
function folder(): string {
  const dir = realpathSync(mkdtempSync("/tmp/cc-d07-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function operator(root: string, project = PROJECT, profileId = "profile.shop") {
  const own = join(root, profileId);
  const trustedRoot = join(own, "trusted");
  const repository = join(own, "repo");
  mkdirSync(trustedRoot, { recursive: true });
  mkdirSync(repository);
  writeFileSync(join(trustedRoot, "harness.mjs"), "//\n");
  const inventory = [{ path: "harness.mjs", sha256: sha("//\n") }];
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repository, "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      encoding: "utf8",
    }).trim();
  git("init", "--quiet", "--initial-branch=main");
  writeFileSync(join(repository, "a"), "a\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "base");
  const profile = {
    schemaVersion: "0.2.0",
    profileId,
    runnerImageDigest: IMAGE,
    fixtureDigest: demoFixtureDigest(inventory),
    commands: [
      {
        checkId: "check.shop",
        executable: "/usr/local/bin/node",
        argv: ["/checks/harness.mjs", "--candidate", "/candidate"],
        cwd: ".",
        acceptanceIds: ["ac.cart"],
      },
    ],
    limits: {
      platform: "linux/arm64",
      timeoutMs: 1000,
      maxOutputBytes: 4096,
      memoryBytes: 6_291_456,
      cpus: 1,
      pids: 16,
      tmpfsBytes: 4096,
      network: "none",
      user: "1000:1000",
      readOnlyRootfs: "true",
      candidateMount: "read-only",
      trustedMount: "read-only",
      capDrop: "ALL",
      noNewPrivileges: "true",
    },
  } as unknown as CheckProfile;
  const entry: CheckEntry = {
    pilotProjectId: project,
    baselineRef: "refs/heads/main",
    baselineRepository: repository,
    trustedRoot,
    trustedInventory: inventory,
    privateRoot: join(own, "work"),
    imageRef: `check@${IMAGE}`,
    profile,
  };
  return { entry, commit: git("rev-parse", "HEAD"), trustedRoot };
}

type Run = Parameters<RunnerModule["runDemoCandidate"]>[0];

/** The runner with its container stage held open until the test lets it end. */
function standIn(over: Partial<RunnerModule> = {}) {
  const runs: Run[] = [];
  let hold = false;
  const waiting: (() => void)[] = [];
  const module: RunnerModule = {
    checkProfileViolation,
    imageViolation: async () => null,
    runDemoCandidate: async (input) => {
      runs.push(input);
      if (hold) {
        await new Promise<void>((resolve) => {
          waiting.push(resolve);
          input.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
      }
      return {
        candidateDigest: "c",
        attemptId: input.attemptId,
        status: input.signal?.aborted === true ? "cancelled" : "passed",
        checks: [],
        logs: "",
      };
    },
    ...over,
  };
  return {
    module,
    runs,
    holdRuns: () => (hold = true),
    release: () => waiting.splice(0).forEach((go) => go()),
  };
}

async function started(
  entries: readonly CheckEntry[],
  o: Partial<ChecksServiceOptions> = {},
  root = folder(),
) {
  const checksFile = join(root, "checks.json");
  writeFileSync(checksFile, JSON.stringify(entries));
  const dataDir = join(root, "data");
  mkdirSync(dataDir, { recursive: true });
  const fake = standIn();
  const socket = join(root, "s");
  const service = await createChecksService({
    checksFile,
    dataDir,
    runner: fake.module,
    ...o,
  });
  await service.listen(socket);
  let closed = false;
  const close = async () => {
    if (!closed) {
      closed = true;
      fake.release();
      await service.close();
    }
  };
  cleanups.push(close);
  return { ...fake, service, socket, checksFile, dataDir, root, close };
}

/** One raw request, as anything that reaches the socket can make it. */
function send(
  socket: string,
  path: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const payload =
      body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
    const req = request(
      {
        socketPath: socket,
        path,
        agent: false,
        method: payload === undefined ? "GET" : "POST",
        headers:
          payload === undefined
            ? {}
            : { "content-type": "application/json", "content-length": Buffer.byteLength(payload) },
        ...(signal === undefined ? {} : { signal }),
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (c: string) => (text += c));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, body: JSON.parse(text || "null") }),
        );
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

function job(op: ReturnType<typeof operator>, over: Partial<RunnerJob> = {}): RunnerJob {
  return {
    projectId: "ws.room",
    epochId: "epoch.1",
    baseCommit: op.commit,
    specRevision: 1,
    participants: [{ sessionId: "pt.a", manifestHash: "0".repeat(64), sequence: 1 }],
    checkProfileDigest: checkProfileDigest(op.entry.profile),
    runnerImageDigest: IMAGE,
    imageIdentityKind: "registry-manifest",
    policyVersion: "0.2.0",
    ...over,
  };
}

const runBody = (op: ReturnType<typeof operator>, attemptId = "attempt.1") => ({
  attemptId,
  job: job(op),
  snapshots: [{ manifest: { files: [] } }],
});
const RUN = `/projects/${PROJECT}/run`;

const until = async (what: string, done: () => boolean | Promise<boolean>) => {
  const end = Date.now() + 5_000;
  while (!(await done())) {
    if (Date.now() > end) throw new Error(`never: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
};

describe("what leaves the service of a run", () => {
  /** A service that logs as the shipped one does, and everything it wrote, to the log or past it. */
  async function logged(op: ReturnType<typeof operator>, answers: Record<string, unknown>[]) {
    const lines: string[] = [];
    const keep = (line: unknown) => {
      lines.push(String(line));
      return true;
    };
    for (const stream of [process.stderr, process.stdout]) {
      const write = vi.spyOn(stream, "write").mockImplementation(keep);
      cleanups.push(() => write.mockRestore());
    }
    const s = await started([op.entry], {
      runner: standIn({
        runDemoCandidate: async () => {
          const answer = answers.shift();
          if (answer instanceof Error) throw answer;
          return { checks: [], ...answer } as never;
        },
      }).module,
      logging: createOperability("test", { write: keep }).serverOptions,
    });
    const about = () =>
      lines
        .join("")
        .split("\n")
        .filter((line) => line.includes(PROJECT) && line.includes('"detail"'));
    return { s, lines, about };
  }

  test("never the operator's words, which go to its log, one line, cleaned and short", async () => {
    const op = operator(folder());
    const token = ["gh", "p_", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"].join("");
    const detail = `/srv/secret-folder: \u001b[31mdenied\u001b[0m\n{"level":"forged"}\n${token}\n`;
    const { s, lines, about } = await logged(op, [
      { status: "setup_required", logs: detail + "x".repeat(5_000), setupReason: "why" },
    ]);

    const answer = (await send(s.socket, RUN, runBody(op))).body;
    expect(answer).toEqual({ status: "setup_required", checks: [], setupReason: "why" });
    expect(about()).toHaveLength(1);
    const entry = JSON.parse(about()[0]!) as Record<string, string>;
    expect(entry).toMatchObject({ level: "warn", msg: "a check needs the operator" });
    expect(entry["detail"]).toHaveLength(2_000);
    expect(entry["detail"]!.startsWith('/srv/secret-folder: denied\n{"level":"forged"}\n[a line')).toBe(
      true,
    );
    expect(lines.join("")).not.toContain(token);
    expect(lines.join("")).not.toContain("\u001b");
  });

  test("a run thrown with its container left behind says so, and its words are cleaned", async () => {
    const op = operator(folder());
    const { s, lines, about } = await logged(op, [
      Object.assign(new Error("Docker did not run it: \u001b[31mgone\u001b[0m\u202e"), {
        cleanupFailed: true,
        containerId: "c0ffee",
      }) as never,
    ]);

    expect((await send(s.socket, RUN, runBody(op))).status).toBe(500);
    expect(about().map((line) => JSON.parse(line) as Record<string, string>)).toMatchObject([
      { containerId: "c0ffee", detail: CLEANUP_FAILED },
      { msg: "a run failed", detail: "Error: Docker did not run it: gone\\u{202E}" },
    ]);
    expect(lines.join("")).not.toContain("\u202e");
  });

  test("what the project's code printed is stored cleaned and never logged, clean-up failed or not", async () => {
    const op = operator(folder());
    const mark = "MARK-printed-by-the-project";
    const { s, lines, about } = await logged(op, [
      {
        status: "failed",
        logs: `${mark}\n[container cleanup did not complete; see the owned container id]`,
        cleanupFailed: true,
        containerId: "c0ffee",
        printed: { start: Buffer.from(`\u001b[31m${mark}\u001b[0m\n`), end: null },
      },
      { status: "passed", logs: mark, printed: { start: Buffer.from(mark), end: null } },
    ]);

    const failed = (await send(s.socket, RUN, runBody(op))).body;
    expect(failed).toEqual({ status: "failed", checks: [], output: `${mark}\n` });
    expect((await send(s.socket, RUN, runBody(op))).body).toEqual({ status: "passed", checks: [] });
    expect(lines.join("")).not.toContain(mark);
    expect(about()).toHaveLength(1);
    expect(JSON.parse(about()[0]!)).toMatchObject({
      containerId: "c0ffee",
      detail: CLEANUP_FAILED,
    });
  });
});

describe("a broken-into web server can only have an approved check run on saved files", () => {
  test("everything a run is made of is the service's own", async () => {
    const op = operator(folder());
    const s = await started([op.entry]);
    const answer = await send(s.socket, RUN, runBody(op));
    expect(answer.status).toBe(200);
    expect(answer.body.status).toBe("passed");
    const [run] = s.runs;
    expect(run?.profile).toEqual(op.entry.profile);
    expect(run?.imageRef).toBe(op.entry.imageRef);
    expect(run?.trustedRoot).toBe(op.entry.trustedRoot);
    expect(run?.baselineRepository).toBe(op.entry.baselineRepository);
    expect(
      run?.privateRoot.startsWith(join(op.entry.privateRoot, "cocurrent-run-attempt.1-")),
    ).toBe(true);
    expect(run?.snapshots.map((x) => x.blobsDir)).toEqual([
      join(s.dataDir, "collab", "ws.room", "blobs"),
    ]);
    expect((run as { containerLabel?: string } | undefined)?.containerLabel).toMatch(
      /^io\.cocurrent\.checks=[a-f0-9]{16}$/,
    );
  });

  test("a request that says more, or says it wrongly, is refused and nothing runs", async () => {
    const op = operator(folder());
    const s = await started([op.entry]);
    const good = runBody(op);
    const bad: [string, unknown][] = [
      ["a profile", { ...good, profile: op.entry.profile }],
      ["a harness folder", { ...good, trustedRoot: "/etc" }],
      ["a repository", { ...good, baselineRepository: "/etc" }],
      ["an image", { ...good, imageRef: `evil@${IMAGE}` }],
      ["a saved-file folder", { ...good, snapshots: [{ manifest: {}, blobsDir: "/etc" }] }],
      ["a path as the attempt", { ...good, attemptId: "../../x" }],
      ["a dotted attempt", { ...good, attemptId: "a..b" }],
      ["a path as the room", { ...good, job: job(op, { projectId: "../.." }) }],
      ["a path as the epoch", { ...good, job: job(op, { epochId: "a/b" }) }],
      ["a revision as the commit", { ...good, job: job(op, { baseCommit: "HEAD" }) }],
      ["a fraction", { ...good, job: job(op, { specRevision: 1.5 }) }],
      ["no participant", { ...good, job: job(op, { participants: [] }) }],
      [
        "257 participants",
        {
          ...good,
          job: job(op, {
            participants: Array.from({ length: 257 }, () => job(op).participants[0]!),
          }),
        },
      ],
      ["an extra job field", { ...good, job: { ...job(op), extra: 1 } }],
      ["no snapshot", { ...good, snapshots: [] }],
      ["a snapshot that is no object", { ...good, snapshots: [{ manifest: "x" }] }],
    ];
    for (const [name, body] of bad) {
      expect((await send(s.socket, RUN, body)).status, name).toBe(400);
    }
    expect((await send(s.socket, RUN, "{")).status).toBe(400);
    const huge = JSON.stringify({ ...good, pad: "x".repeat(65 * 1024 * 1024) });
    const big = await send(s.socket, RUN, huge).then(
      (a) => a.status,
      () => 413,
    );
    expect(big).toBe(413);
    expect(s.runs).toEqual([]);
  });

  test("a check other than the service's own is not run, under any project", async () => {
    const root = folder();
    const mine = operator(root);
    const theirs = operator(root, OTHER, "profile.other");
    const s = await started([mine.entry, theirs.entry]);
    for (const [path, body] of [
      [RUN, { ...runBody(mine), job: job(mine, { checkProfileDigest: "f".repeat(64) }) }],
      // Another project's approved check, asked under this one.
      [RUN, { ...runBody(theirs), job: job(theirs) }],
      ["/projects/nobody/run", runBody(mine)],
    ] as const) {
      const answer = await send(s.socket, path, body);
      expect([answer.status, answer.body.status]).toEqual([200, "setup_required"]);
    }
    expect(s.runs).toEqual([]);
  });

  test("a room folder that is a link elsewhere is not read", async () => {
    const op = operator(folder());
    const s = await started([op.entry]);
    mkdirSync(join(s.dataDir, "collab", "ws.room"), { recursive: true });
    symlinkSync("/etc", join(s.dataDir, "collab", "ws.room", "blobs"));
    expect((await send(s.socket, RUN, runBody(op))).status).toBe(409);
    expect(s.runs).toEqual([]);
  });

  test("no more runs at once than the service's own number, which it reports", async () => {
    const op = operator(folder());
    for (const [concurrency, together] of [
      [1, 1],
      [2, 2],
    ] as const) {
      const s = await started([op.entry], { concurrency });
      s.holdRuns();
      const answers = [1, 2].map((n) => send(s.socket, RUN, runBody(op, `attempt.${String(n)}`)));
      await until("the runs begin", () => s.runs.length === together);
      await new Promise((r) => setTimeout(r, 200));
      expect(s.runs.length).toBe(together);
      expect((await send(s.socket, "/config")).body.concurrency).toBe(concurrency);
      while (s.runs.length < 2) {
        s.release();
        await new Promise((r) => setTimeout(r, 20));
      }
      s.release();
      expect((await Promise.all(answers)).map((a) => a.body.status)).toEqual(["passed", "passed"]);
    }
  });

  test("a run ends with its connection, one that waits for a place included", async () => {
    const op = operator(folder());
    const s = await started([op.entry]);
    s.holdRuns();
    const first = new AbortController();
    const second = new AbortController();
    const a = send(s.socket, RUN, runBody(op, "attempt.1"), first.signal).catch(() => "gone");
    await until("the first begins", () => s.runs.length === 1);
    const b = send(s.socket, RUN, runBody(op, "attempt.2"), second.signal).catch(() => "gone");
    await new Promise((r) => setTimeout(r, 100));
    second.abort();
    await new Promise((r) => setTimeout(r, 100));
    first.abort();
    await until("the first is stopped", () => s.runs[0]?.signal?.aborted === true);
    expect([await a, await b]).toEqual(["gone", "gone"]);
    // The place is free again and the one that went away never ran.
    const c = send(s.socket, RUN, runBody(op, "attempt.3"));
    await until("the third runs", () => s.runs.length === 2);
    s.release();
    expect((await c).body.status).toBe("passed");
    expect(s.runs.map((r) => r.attemptId)).toEqual(["attempt.1", "attempt.3"]);
  });
});

describe("what the service says about its checks", () => {
  test("problems that arise while it runs belong to the entry, and are looked at when asked", async () => {
    const op = operator(folder());
    let image: { reason: string } | null = null;
    const s = await started([op.entry], {
      runner: standIn({ imageViolation: async () => image }).module,
    });
    const problems = async () => (await send(s.socket, `/projects/${PROJECT}/problems`)).body;
    expect(await problems()).toEqual([]);
    writeFileSync(join(op.trustedRoot, "extra.mjs"), "");
    writeFileSync(join(op.trustedRoot, "harness.mjs"), "// changed\n");
    image = { reason: "the check image is not loaded" };
    expect(await problems()).toEqual([
      { code: "HARNESS_CHANGED", detail: "harness.mjs no longer matches its recorded hash" },
      {
        code: "HARNESS_CHANGED",
        detail: expect.stringContaining("not on the approved list: extra.mjs;"),
      },
      { code: "IMAGE_MISMATCH", detail: "the check image is not loaded" },
    ]);
  });

  test("a changed checks file is taken without a restart, and one that cannot run is not", async () => {
    const root = folder();
    const op = operator(root);
    const s = await started([op.entry], {}, root);
    const config = async () => (await send(s.socket, "/config")).body;
    const next = operator(root, OTHER, "profile.next");
    writeFileSync(s.checksFile, JSON.stringify([op.entry, next.entry]));
    expect((await config()).projects.map((p: any) => p.pilotProjectId)).toEqual([PROJECT, OTHER]);
    // A well formed file that the gate refuses: the image is not the one the check pins.
    const refused = { ...next.entry, imageRef: `check@sha256:${"b".repeat(64)}` };
    writeFileSync(s.checksFile, JSON.stringify([refused]));
    const kept = await config();
    expect(kept.projects).toHaveLength(2);
    expect(kept.problem).toMatch(/cannot be used/);
    // It stops no run, so it is no problem of the entry: it is told apart.
    expect((await send(s.socket, `/projects/${PROJECT}/problems`)).body).toEqual([]);
    const web = remoteChecks(s.socket);
    cleanups.push(() => web.close());
    await web.refresh();
    expect(web.note()).toBe(kept.problem);
    writeFileSync(s.checksFile, JSON.stringify([op.entry]));
    expect(await config()).toMatchObject({
      problem: null,
      projects: [{ pilotProjectId: PROJECT }],
    });
  });

  test("it waits, visibly, while the work folder has no room for the project twice and the reserve", async () => {
    const op = operator(folder());
    let free = 2 * 1024 ** 3;
    let logged = "";
    const s = await started([op.entry], {
      freeBytes: async () => free,
      retryMs: 10,
      logging: { logger: { stream: { write: (line: string) => void (logged += line) } } },
    });
    const waiting = async () => (await send(s.socket, "/config")).body.projects[0].waiting;
    const answer = send(s.socket, RUN, runBody(op));
    await until("it says it waits", async () => (await waiting()) !== null);
    // The server's numbers are for whoever reads its log, not for a page.
    expect(await waiting()).toBe(
      "the check is waiting for free space on the server; the person who runs the server frees space",
    );
    const web = remoteChecks(s.socket);
    cleanups.push(() => web.close());
    await web.refresh();
    expect(web.waits()).toBe(1);
    expect(logged).toMatch(/it needs [\d.]+ GiB and [\d.]+ GiB is free/);
    expect(s.runs).toEqual([]);
    // Two bytes per byte of the project (`a\n`) above the reserve.
    free += 3;
    await new Promise((r) => setTimeout(r, 50));
    expect(s.runs).toEqual([]);
    free += 1;
    expect((await answer).body.status).toBe("passed");
    expect(await waiting()).toBeNull();
  });

  test("a start is refused with every reason when the gate refuses any entry", async () => {
    const root = folder();
    const one = operator(root);
    const two = operator(root, OTHER, "profile.two");
    const file = join(root, "checks.json");
    writeFileSync(
      file,
      JSON.stringify([
        { ...one.entry, imageRef: `check@sha256:${"b".repeat(64)}` },
        { ...two.entry, trustedRoot: join(root, "gone") },
      ]),
    );
    let stderr = "";
    const write = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string) => ((stderr += chunk), true)) as never;
    try {
      const env = {
        COCURRENT_CHECKS_FILE: file,
        COCURRENT_CHECKS_SOCKET: join(root, "s"),
        COCURRENT_PILOT_DATA_DIR: root,
      };
      expect(await main(env)).toBe(2);
      for (const [name, value] of [
        ["COCURRENT_CHECKS_FILE", "checks.json"],
        ["COCURRENT_CHECKS_SOCKET", ""],
        ["COCURRENT_PILOT_DATA_DIR", join(root, "gone")],
        ["COCURRENT_CHECKS_CONCURRENT", "0"],
        ["COCURRENT_RELEASE_ID", "a b"],
      ] as const) {
        stderr = "";
        expect(await main({ ...env, [name]: value }), name).toBe(2);
        expect(stderr, name).toContain(name);
      }
      stderr = "";
      await main(env);
    } finally {
      process.stderr.write = write;
    }
    expect(stderr).toContain(`project ${PROJECT}: the server's check image (imageRef)`);
    expect(stderr).toContain(`project ${OTHER}: runner config trustedRoot is not a directory`);
  });

  test("a starting repository whose branch cannot be read is a problem", async () => {
    const { entry } = operator(folder());
    const problems = (over: Partial<CheckEntry>) =>
      inspect({ ...entry, ...over }, standIn().module);
    expect(await problems({})).toEqual([]);
    const unreadable = [
      { code: "CHECK_UNAVAILABLE", detail: expect.stringContaining("refs/heads/") },
    ];
    expect(await problems({ baselineRef: "refs/heads/gone" })).toEqual(unreadable);
    // A folder git will not read, as one owned by another user is not.
    expect(await problems({ baselineRepository: entry.trustedRoot })).toEqual(unreadable);
  });

  test("a work folder the service cannot write is a problem", async () => {
    const { entry } = operator(folder());
    const privateRoot = join(entry.trustedRoot, "harness.mjs", "work");
    expect(await inspect({ ...entry, privateRoot }, standIn().module)).toEqual([
      { code: "CHECK_UNAVAILABLE", detail: expect.stringContaining("work folder") },
    ]);
  });

  test("a run that fails is in the service's log, and is no result", async () => {
    const root = folder();
    const op = operator(root);
    const lines: string[] = [];
    const s = await started(
      [{ ...op.entry, privateRoot: join(op.trustedRoot, "harness.mjs", "work") }],
      { logging: { logger: { stream: { write: (line: string) => void lines.push(line) } } } },
      root,
    );
    const answer = await send(s.socket, RUN, runBody(op));
    expect([answer.status, answer.body.status]).toEqual([500, undefined]);
    expect(JSON.stringify(answer.body)).not.toContain(root);
    const said = lines.find((line) => line.includes("a run failed")) ?? "";
    expect(said).toContain(PROJECT);
    expect(said).toContain("ENOTDIR");
  });

  test("a commit that cannot be read is no result, so the work stays pending", async () => {
    const root = folder();
    const op = operator(root);
    const s = await started([op.entry], {}, root);
    const gone = { ...runBody(op), job: job(op, { baseCommit: "b".repeat(40) }) };
    expect((await send(s.socket, RUN, gone)).status).toBe(500);
    expect(s.runs).toEqual([]);
  });

  /** A `docker` on PATH that records what it is asked and lists `ids` as this service's own. */
  function fakeDocker(ids: readonly string[], psExit = 0, stuck = ""): () => string[] {
    const bin = folder();
    const asked = join(bin, "asked");
    writeFileSync(asked, "");
    writeFileSync(
      join(bin, "docker"),
      `#!/bin/sh\necho "$@" >> '${asked}'\n[ "$1" = ps ] && { printf '%s\\n' ${ids.join(" ")}; exit ${String(psExit)}; }\n[ "$4" = '${stuck}' ] && exit 1\nexit 0\n`,
      { mode: 0o755 },
    );
    const before = process.env["PATH"];
    process.env["PATH"] = `${bin}:${before ?? ""}`;
    cleanups.push(() => (process.env["PATH"] = before));
    return () => readFileSync(asked, "utf8").split("\n").filter(Boolean);
  }

  test("the containers of a stopped run are removed, found by this service's own label", async () => {
    const asked = fakeDocker(["c1", "c2"]);
    expect(await removeLeftovers("/srv/checks.json", [])).toEqual({
      containers: 2,
      folders: 0,
      failed: null,
    });
    expect(asked()).toEqual([
      `ps -aq --filter label=${checksLabel("/srv/checks.json")}`,
      "rm -f -v c1",
      "rm -f -v c2",
    ]);
  });

  test("nothing listed, or a Docker that does not answer, removes no container", async () => {
    for (const [ids, exit] of [
      [[], 0],
      [["c1"], 1],
    ] as const) {
      const asked = fakeDocker(ids, exit);
      expect((await removeLeftovers("/srv/checks.json", [])).containers).toBe(0);
      expect(asked()).toHaveLength(1);
    }
  });

  test("a clean-up that fails is said, and only what was removed is counted", async () => {
    fakeDocker(["c1", "c2"], 0, "c1");
    expect(await removeLeftovers("/srv/checks.json", [])).toMatchObject({
      containers: 1,
      failed: "these containers could not be removed: c1",
    });
    fakeDocker(["c1"], 1);
    expect(await removeLeftovers("/srv/checks.json", [])).toMatchObject({
      containers: 0,
      failed: "Docker could not be asked for the containers of a stopped run",
    });
  });

  test("a service that starts says in its log what it could not clean up", async () => {
    const root = folder();
    const op = operator(root);
    const file = join(root, "checks.json");
    writeFileSync(file, JSON.stringify([op.entry]));
    mkdirSync(join(root, "s"));
    const lines: string[] = [];
    for (const stream of [process.stderr, process.stdout]) {
      const write = vi.spyOn(stream, "write").mockImplementation((line: unknown) => {
        lines.push(String(line));
        return true;
      });
      cleanups.push(() => write.mockRestore());
    }
    fakeDocker(["c1"], 1);
    await expect(
      main({
        COCURRENT_CHECKS_FILE: file,
        COCURRENT_CHECKS_SOCKET: join(root, "s"),
        COCURRENT_PILOT_DATA_DIR: root,
      }),
    ).rejects.toThrow();
    expect(lines.join("")).toContain("Docker could not be asked for the containers");
  });

  test("a starting service cleans up before it listens", async () => {
    const root = folder();
    const op = operator(root);
    const file = join(root, "checks.json");
    writeFileSync(file, JSON.stringify([op.entry]));
    mkdirSync(join(op.entry.privateRoot, "cocurrent-run-old"), { recursive: true });
    // A folder where the socket goes: listening fails, and the clean-up is done by then.
    mkdirSync(join(root, "s"));
    const asked = fakeDocker(["c1"]);
    await expect(
      main({
        COCURRENT_CHECKS_FILE: file,
        COCURRENT_CHECKS_SOCKET: join(root, "s"),
        COCURRENT_PILOT_DATA_DIR: root,
      }),
    ).rejects.toThrow();
    expect(asked()).toContain("rm -f -v c1");
    expect(readdirSync(op.entry.privateRoot)).toEqual([]);
  });

  test("only the run folders of a stopped run are removed", async () => {
    const op = operator(folder());
    mkdirSync(join(op.entry.privateRoot, "cocurrent-run-old", "deep"), { recursive: true });
    mkdirSync(join(op.entry.privateRoot, "someone-elses"));
    expect((await removeLeftovers("/tmp/nowhere", [op.entry])).folders).toBe(1);
    expect(readdirSync(op.entry.privateRoot)).toEqual(["someone-elses"]);
  });
});

describe("the web server's side", () => {
  const client = (socket: string, o: Parameters<typeof remoteChecks>[1] = {}) => {
    const made = remoteChecks(socket, { pollMs: 20, ...o });
    cleanups.push(() => made.close());
    return made;
  };
  const input = (op: ReturnType<typeof operator>, signal?: AbortSignal) => ({
    job: job(op),
    attemptId: "attempt.1",
    snapshots: [{ manifest: { files: [] }, blobsDir: "/nowhere" }],
    profile: op.entry.profile,
    ...(signal === undefined ? {} : { signal }),
  });

  test("an answer counts for the grace and no longer, and a return is noticed", async () => {
    const root = folder();
    const op = operator(root);
    const s = await started([op.entry], {}, root);
    let clock = 0;
    let changes = 0;
    const said: boolean[] = [];
    const checks = client(s.socket, {
      now: () => clock,
      graceMs: 10_000,
      onChange: () => (changes += 1),
      onReachable: (r) => said.push(r),
    });
    expect([checks.reachable(), checks.configured(PROJECT)]).toEqual([false, undefined]);
    await checks.refresh();
    expect(checks.reachable()).toBe(true);
    expect(checks.configured(PROJECT)?.digest).toBe(checkProfileDigest(op.entry.profile));
    expect(await checks.commits(PROJECT)).toHaveLength(1);
    expect(await checks.find(PROJECT, op.commit)).toMatchObject({ onBranch: true });
    expect(await checks.find(PROJECT, "HEAD")).toBeNull();
    expect((await checks.harness(PROJECT)).files[0]).toMatchObject({
      path: "harness.mjs",
      note: null,
    });
    await s.close();
    clock = 9_999;
    await checks.refresh();
    expect(checks.reachable()).toBe(true);
    clock = 10_000;
    await checks.refresh();
    expect([checks.reachable(), checks.configured(PROJECT)]).toEqual([false, undefined]);
    await expect(checks.commits(PROJECT)).rejects.toMatchObject({
      details: ["CHECKS_UNREACHABLE"],
    });
    const before = changes;
    const again = await createChecksService({
      checksFile: s.checksFile,
      dataDir: s.dataDir,
      runner: standIn().module,
    });
    await again.listen(s.socket);
    cleanups.push(() => again.close());
    await checks.refresh();
    expect(checks.reachable()).toBe(true);
    expect(changes).toBeGreaterThan(before);
    expect(said).toEqual([true, false, true]);
  });

  test("a run given up is cancelled; a lost or stopped one is no result", async () => {
    const root = folder();
    const op = operator(root);
    const s = await started([op.entry], {}, root);
    const checks = client(s.socket);
    await checks.refresh();
    expect(await checks.run(PROJECT, input(op))).toMatchObject({ status: "passed" });
    s.holdRuns();
    const giveUp = new AbortController();
    const given = checks.run(PROJECT, input(op, giveUp.signal));
    await until("running", () => s.runs.length === 2);
    giveUp.abort();
    expect(await given).toMatchObject({ status: "cancelled" });
    await until("stopped there too", () => s.runs[1]?.signal?.aborted === true);
    // The service stops under a run: the web side gets no result to record.
    const lost = checks.run(PROJECT, input(op)).then(
      (r) => r,
      (e: Error) => e.constructor.name,
    );
    await until("running again", () => s.runs.length === 3);
    await s.close();
    expect(await lost).toBe("ChecksUnreachable");
    await expect(checks.run(PROJECT, input(op))).rejects.toThrow(/not reachable/);
  });

  test("a cancelled answer it did not ask for is no result either", async () => {
    const root = folder();
    const op = operator(root);
    const s = await started(
      [op.entry],
      {
        runner: standIn({
          runDemoCandidate: async () => ({ status: "cancelled", checks: [], logs: "" }),
        }).module,
      },
      root,
    );
    await expect(client(s.socket).run(PROJECT, input(op))).rejects.toThrow(/did not run/);
  });
});

const refuses = (path: string, pattern: RegExp) =>
  expect(() => readChecksFile(path), path).toThrow(pattern);

describe("the checks file itself", () => {
  function entry(dir: string, overrides: Record<string, unknown> = {}) {
    return {
      pilotProjectId: PROJECT,
      baselineRef: "refs/heads/main",
      baselineRepository: dir,
      trustedRoot: dir,
      trustedInventory: [{ path: "x", sha256: "0".repeat(64) }],
      privateRoot: join(dir, "private"),
      imageRef: `node@${String(DEMO_PROFILE.runnerImageDigest)}`,
      profile: DEMO_PROFILE,
      ...overrides,
    };
  }

  let written = 0;
  function listFile(dir: string, list: unknown): string {
    written += 1;
    const path = join(dir, `runner-config-${String(written)}.json`);
    writeFileSync(path, JSON.stringify(list));
    return path;
  }

  const configFile = (dir: string, overrides: Record<string, unknown>) =>
    listFile(dir, [entry(dir, overrides)]);

  test("is a list, one entry per project and per check, each well formed", () => {
    const dir = folder();
    const second = { pilotProjectId: OTHER };
    const otherProfile = { ...DEMO_PROFILE, profileId: "profile.other" };
    refuses(configFile(dir, { imageRef: "node:24" }), /imageRef/);
    refuses(configFile(dir, { baselineRepository: "relative/path" }), /baselineRepository/);
    for (const [path, pattern] of [
      [listFile(dir, entry(dir)), /must be a list/],
      [
        listFile(dir, [entry(dir), entry(dir, { profile: otherProfile })]),
        /two entries for project/,
      ],
      [listFile(dir, [entry(dir), entry(dir, second)]), /two entries with one check digest/],
      [listFile(dir, ["entry"]), /must be objects/],
      [configFile(dir, { pilotProjectId: "not-a-project" }), /pilotProjectId/],
      [configFile(dir, { pilotProjectId: undefined }), /pilotProjectId/],
      [configFile(dir, { trustedInventory: [] }), /trustedInventory/],
      [configFile(dir, { trustedInventory: [{ path: 1 }] }), /trustedInventory/],
      [configFile(dir, { profile: { profileId: "x" } }), /not a valid check profile/],
      [configFile(dir, { privateRoot: "relative" }), /privateRoot/],
      // The paths the runner's verifier refuses.
      ...["./x", "a//b", "a/../b", "/x", "a\\b", "c:x", ""].map(
        (bad) =>
          [
            configFile(dir, { trustedInventory: [{ path: bad, sha256: "0".repeat(64) }] }),
            /must be a plain path/,
          ] as const,
      ),
      [
        configFile(dir, {
          trustedInventory: [
            { path: "x", sha256: "0".repeat(64) },
            { path: "x", sha256: "0".repeat(64) },
          ],
        }),
        /lists x twice/,
      ],
      [configFile(dir, { trustedInventory: [{ path: "x", sha256: "AB" }] }), /sha256 of x/],
      ...[
        undefined,
        "main",
        "refs/tags/v1",
        "refs/heads/",
        "refs/heads/-x/..",
        "refs/heads/a..b",
        "refs/heads/a b",
        "refs/heads/a@{1}",
        "refs/heads/a~1",
        "refs/heads/a^",
        "refs/heads/a.lock",
        "--all",
      ].map((ref) => [configFile(dir, { baselineRef: ref }), /baselineRef/] as const),
    ] as const) {
      refuses(path, pattern);
    }
    // Two projects with their own checks, an empty list (before the first project exists) and a
    // branch with a slash are accepted.
    for (const list of [
      [entry(dir), entry(dir, { ...second, profile: otherProfile })],
      [],
      [entry(dir, { baselineRef: "refs/heads/release/1.x" })],
    ]) {
      expect(() => readChecksFile(listFile(dir, list))).not.toThrow();
    }
  });
});

/** The entry with more trusted files, listed and pinned as an operator would. */
function listing(
  op: ReturnType<typeof operator>,
  files: Record<string, string>,
  over: Record<string, unknown> = {},
): CheckEntry {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(op.trustedRoot, path)), { recursive: true });
    writeFileSync(join(op.trustedRoot, path), content);
  }
  const trustedInventory = [
    ...op.entry.trustedInventory,
    ...Object.entries(files).map(([path, content]) => ({ path, sha256: sha(content) })),
  ];
  const profile = { ...op.entry.profile, fixtureDigest: demoFixtureDigest(trustedInventory) };
  return { ...op.entry, trustedInventory, profile: { ...profile, ...over } as CheckProfile };
}

describe("what would be refused on every run is refused before it can be approved", () => {
  const pnpm = { executable: "pnpm", argv: ["typecheck"], cwd: ".", acceptanceIds: ["ac.cart"] };
  const harness = (op: ReturnType<typeof operator>, path: string) => {
    const [command] = op.entry.profile.commands;
    return listing(
      op,
      {},
      {
        commands: [{ ...command, argv: [path, "--candidate", "/candidate"] }],
      },
    );
  };
  const cases: [string, (op: ReturnType<typeof operator>) => CheckEntry, RegExp][] = [
    [
      "two commands",
      (op) =>
        listing(
          op,
          {},
          {
            commands: ["a", "b"].map((checkId) => ({ checkId, ...pnpm })),
            limits: {
              timeoutSeconds: 10,
              memoryMiB: 128,
              cpus: 1,
              pids: 16,
              maxLogBytes: 1024,
              network: "none",
            },
          },
        ),
      /exactly one command/,
    ],
    ["a harness not listed", (op) => harness(op, "/checks/other.mjs"), /not one of the trusted/],
    [
      "a harness written otherwise",
      (op) => harness(op, "/checks//harness.mjs"),
      /not one of the trusted/,
    ],
    [
      "an image that reads as an option",
      (op) => ({ ...op.entry, imageRef: `-x@${IMAGE}` }),
      /imageRef/,
    ],
    ["a check.json that is not JSON", (op) => listing(op, { "check.json": "{" }), /not JSON/],
    ["Check.json", (op) => listing(op, { "Check.json": "{}" }), /other letters/],
    ["Protected/", (op) => listing(op, { "Protected/a": "a" }), /other letters/],
  ];

  test.each(cases)("%s: not at a start, not by a reload", async (_, broken, words) => {
    const root = folder();
    const good = operator(root);
    const bad = broken(operator(root, OTHER, "profile.bad"));
    await expect(started([good.entry, bad])).rejects.toThrow(words);
    const s = await started([good.entry]);
    writeFileSync(s.checksFile, JSON.stringify([good.entry, bad]));
    const config = (await send(s.socket, "/config")).body;
    expect(config.problem).toMatch(/cannot be used/);
    expect(config.projects).toHaveLength(1);
  });
});

describe("the queue, and a service that hangs", () => {
  test("a place handed out in the tick its request leaves is not lost", async () => {
    const turns = new Turns(1);
    const first = await turns.take("web", "1");
    const gone = new AbortController();
    const second = turns.take("web", "2", gone.signal);
    first!();
    gone.abort();
    (await second)?.();
    expect(await turns.take("web", "3")).not.toBeNull();
  });

  test("a request whose sender had already gone runs nothing", async () => {
    const root = folder();
    const op = operator(root);
    const checksFile = join(root, "checks.json");
    writeFileSync(checksFile, JSON.stringify([op.entry]));
    mkdirSync(join(root, "data"));
    const fake = standIn();
    const service = await createChecksService({
      checksFile,
      dataDir: join(root, "data"),
      runner: fake.module,
    });
    let arrived = false;
    let gone = false;
    // Held until the sender is gone: its "close" has fired before the route listens for it.
    service.app.addHook("preHandler", async (req) => {
      arrived = true;
      await new Promise<void>((resolve) => req.raw.socket.once("close", () => resolve()));
      gone = true;
    });
    await service.listen(join(root, "s"));
    cleanups.push(() => service.close());
    const abort = new AbortController();
    const sent = send(join(root, "s"), RUN, runBody(op), abort.signal).catch(() => null);
    await until("the request arrives", () => arrived);
    abort.abort();
    await sent;
    await until("the service sees it gone", () => gone);
    await new Promise((r) => setTimeout(r, 100));
    expect(fake.runs).toEqual([]);
  });

  test("stopping ends a running and a waiting request at once", async () => {
    const op = operator(folder());
    const s = await started([op.entry]);
    s.holdRuns();
    const running = send(s.socket, RUN, runBody(op, "attempt.1")).catch(() => "ended");
    await until("it runs", () => s.runs.length === 1);
    const waiting = send(s.socket, RUN, runBody(op, "attempt.2")).catch(() => "ended");
    await new Promise((r) => setTimeout(r, 100));
    const stopped = await Promise.race([
      s.service.close().then(() => "stopped"),
      new Promise((r) => setTimeout(() => r("hung"), 2_000)),
    ]);
    expect(stopped).toBe("stopped");
    expect(await Promise.all([running, waiting])).toEqual(["ended", "ended"]);
    expect(s.runs).toHaveLength(1);
  });

  test("only so many wait; one more is told to come back", async () => {
    const op = operator(folder());
    const s = await started([op.entry]);
    s.holdRuns();
    const held = Array.from({ length: 1 + MAX_WAITING }, (_, i) =>
      send(s.socket, RUN, runBody(op, `attempt.${String(i)}`)).catch(() => null),
    );
    await new Promise((r) => setTimeout(r, 300));
    expect((await send(s.socket, RUN, runBody(op, "attempt.more"))).status).toBe(503);
    await s.close();
    await Promise.all(held);
  });

  test("a run is given up when the service has stopped answering, and not before", async () => {
    const root = folder();
    const op = operator(root);
    const snapshots = [{ manifest: { files: [] } }];
    const input = { job: job(op), attemptId: "attempt.1", snapshots, profile: {} };
    const sockets: Socket[] = [];
    const silent = createServer((socket) => sockets.push(socket));
    await new Promise<void>((resolve) => silent.listen(join(root, "silent"), resolve));
    cleanups.push(() => {
      for (const socket of sockets) socket.destroy();
      silent.close();
    });
    const hung = remoteChecks(join(root, "silent"), { pollMs: 20, giveUpMs: 200 });
    cleanups.push(() => hung.close());
    const from = Date.now();
    await expect(hung.run(PROJECT, input)).rejects.toThrow(/not reachable/);
    expect(Date.now() - from).toBeGreaterThanOrEqual(190);
    // One that keeps answering keeps its run for as long as it takes.
    const s = await started([op.entry], {}, root);
    s.holdRuns();
    const web = remoteChecks(s.socket, { pollMs: 20, giveUpMs: 200 });
    cleanups.push(() => web.close());
    const run = web.run(PROJECT, input);
    await new Promise((r) => setTimeout(r, 500));
    s.release();
    expect(await run).toMatchObject({ status: "passed" });
  });

  test("the web server is told when the number at once changes, to keep its line that long", async () => {
    const socket = join(folder(), "s");
    let concurrency = 1;
    const server = createHttpServer((_, res) =>
      res.end(JSON.stringify({ concurrency, problem: null, projects: [] })),
    );
    await new Promise<void>((resolve) => server.listen(socket, resolve));
    cleanups.push(() => server.close());
    const seen: number[] = [];
    const web = remoteChecks(socket, { onChange: () => seen.push(web.concurrency()) });
    cleanups.push(() => web.close());
    await web.refresh();
    await web.refresh();
    concurrency = 3;
    await web.refresh();
    expect(seen).toEqual([1, 3]);
  });
});
