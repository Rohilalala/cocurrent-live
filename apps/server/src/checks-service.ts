import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, statSync } from "node:fs";
import {
  readdir,
  realpath,
  rm,
  rmdir,
  unlink,
  lstat,
  chmod,
  mkdir,
  mkdtemp,
} from "node:fs/promises";
import { join } from "node:path";
import Fastify, {
  type FastifyReply,
  type FastifyRequest,
  type FastifyServerOptions,
} from "fastify";
import type { RunnerJob } from "@cocurrent/contracts";
import { cleanOutput } from "./collab/check-output.js";
import { Turns } from "./collab/turns.js";
import {
  COMMIT_PATTERN,
  RUN_FOLDER,
  branchProblem,
  createRoomChecks,
  readChecksFile,
  type CheckEntry,
  type CheckProblem,
  type RoomChecks,
  type RoomChecksOptions,
  type RoomRunner,
} from "./collab/checks.js";

/**
 * The checks service (D07): the one process that reads the operator's checks file, harness folders
 * and starting repositories, and the one that talks to Docker. It has no database and no network;
 * the web server asks it over a Unix socket (collab/checks-client.ts).
 *
 * The web server is NOT trusted with anything here. It names a project and a job; everything a run
 * is made of (profile, harness, image, repository, saved-file folder, work folder) is this
 * process's own. Someone who has broken into the web server can at most have an approved check run
 * on files that are already there.
 */

/** What this service takes from apps/runner. */
export interface RunnerModule {
  readonly runDemoCandidate: RoomRunner;
  readonly checkProfileViolation: (
    profile: unknown,
    imageRef: string,
    inventory: CheckEntry["trustedInventory"],
    checkFile?: Buffer,
  ) => string | null;
  readonly imageViolation: (
    platform: string,
    imageRef: string,
  ) => Promise<{ reason: string } | null>;
}

export interface ChecksServiceOptions {
  readonly checksFile: string;
  /** The web server's data directory: saved files are read from `collab/<room>/blobs` in it. */
  readonly dataDir: string;
  readonly runner: RunnerModule;
  readonly concurrency?: number;
  /** The web server's log format (operability.ts); without it nothing is logged. */
  readonly logging?: Pick<FastifyServerOptions, "logger" | "logController" | "genReqId">;
  /** Test seams of RoomChecks. */
  readonly freeBytes?: RoomChecksOptions["freeBytes"];
  readonly retryMs?: number;
}

/** Runs that may wait for a place; one more is told to come back. */
export const MAX_WAITING = 16;

/** The label every container of this installation carries. Its checks file's path names it. */
export const checksLabel = (checksFile: string): string =>
  `io.cocurrent.checks=${createHash("sha256").update(checksFile).digest("hex").slice(0, 16)}`;

/** The runner's gate on one entry: null, or what to change. The only place it is called. */
const gate = (entry: CheckEntry, runner: RunnerModule): string | null =>
  runner.checkProfileViolation(
    entry.profile,
    entry.imageRef,
    entry.trustedInventory,
    checkJson(entry.trustedRoot),
  );

/** The trusted folder's `check.json`; nothing for what is not an ordinary file (the gate says so). */
function checkJson(trustedRoot: string): Buffer | undefined {
  const at = join(trustedRoot, "check.json");
  try {
    return lstatSync(at).isFile() ? readFileSync(at) : undefined;
  } catch {
    return undefined;
  }
}

/** Every entry the gate refuses, one line each; [] for a file that can be run. */
export function refusals(entries: readonly CheckEntry[], runner: RunnerModule): string[] {
  return entries.flatMap((e) => {
    const why = gate(e, runner);
    const lost = (["baselineRepository", "trustedRoot"] as const)
      .filter((key) => !(statSync(e[key], { throwIfNoEntry: false })?.isDirectory() ?? false))
      .map((key) => `runner config ${key} is not a directory`);
    return [...(why === null ? [] : [why]), ...lost].map(
      (r) => `project ${e.pilotProjectId}: ${r}`,
    );
  });
}

/** Read the checks file and put every entry through the gate. Throws with all the reasons. */
export function loadChecks(checksFile: string, runner: RunnerModule): CheckEntry[] {
  const entries = readChecksFile(checksFile);
  const refused = refusals(entries, runner);
  if (refused.length > 0) throw new TypeError(refused.join("\n"));
  return entries;
}

/** Whether a run could make its folder: tried, since permissions, a full disk and a read-only one all count. */
async function writable(folder: string): Promise<boolean> {
  try {
    await mkdir(folder, { recursive: true });
    await rmdir(await mkdtemp(join(folder, "probe-")));
    return true;
  } catch {
    return false;
  }
}

/** What only this process can look at, asked when a page or an approval asks. */
export async function inspect(entry: CheckEntry, runner: RunnerModule): Promise<CheckProblem[]> {
  const problems: CheckProblem[] = [];
  const why = gate(entry, runner);
  if (why !== null) {
    problems.push({
      code: why.includes("imageRef") ? "IMAGE_MISMATCH" : "HARNESS_CHANGED",
      detail: why,
    });
  }
  if (!(statSync(entry.baselineRepository, { throwIfNoEntry: false })?.isDirectory() ?? false)) {
    problems.push({ code: "CHECK_UNAVAILABLE", detail: "the starting repository is not there" });
  } else {
    const branch = await branchProblem(entry);
    if (branch !== null) problems.push({ code: "CHECK_UNAVAILABLE", detail: branch });
  }
  if (!(await writable(entry.privateRoot))) {
    problems.push({
      code: "CHECK_UNAVAILABLE",
      detail:
        "the service cannot write in its work folder; the operator needs to give it to uid 1000 and check the disk",
    });
  }
  const image = await runner.imageViolation(
    String(entry.profile.limits["platform"]),
    entry.imageRef,
  );
  if (image !== null) problems.push({ code: "IMAGE_MISMATCH", detail: image.reason });
  return problems;
}

const docker = (args: string[]): Promise<string | null> =>
  new Promise((resolve) => {
    execFile("docker", args, { timeout: 20_000 }, (error, stdout) =>
      resolve(error === null ? stdout : null),
    );
  });

/**
 * Remove what a crashed predecessor left: its containers, by label, and its run folders. Only what
 * was removed is counted; `failed` says for the log what could not be, or null.
 */
export async function removeLeftovers(
  checksFile: string,
  entries: readonly CheckEntry[],
): Promise<{ containers: number; folders: number; failed: string | null }> {
  const listed = await docker(["ps", "-aq", "--filter", `label=${checksLabel(checksFile)}`]);
  const stuck: string[] = [];
  let containers = 0;
  for (const id of (listed ?? "").split("\n").filter((line) => line !== "")) {
    if ((await docker(["rm", "-f", "-v", id])) === null) stuck.push(id);
    else containers += 1;
  }
  const failed =
    listed === null
      ? "Docker could not be asked for the containers of a stopped run"
      : stuck.length > 0
        ? `these containers could not be removed: ${stuck.join(" ")}`
        : null;
  let folders = 0;
  for (const root of new Set(entries.map((e) => e.privateRoot))) {
    const names = await readdir(root).catch(() => [] as string[]);
    for (const name of names.filter((n) => n.startsWith(RUN_FOLDER))) {
      await rm(join(root, name), { recursive: true, force: true });
      folders += 1;
    }
  }
  return { containers, folders, failed };
}

/* -------------------------------------------------------------------------- */
/* What a run request may hold                                                 */
/* -------------------------------------------------------------------------- */

const NAME = /^(?!.*\.\.)[a-zA-Z][a-zA-Z0-9._-]{0,95}$/;
const HEX64 = /^[a-f0-9]{64}$/;
const MAX_PARTICIPANTS = 256;
const MAX_BODY_BYTES = 64 * 1024 * 1024;

type Shape = Readonly<Record<string, (value: unknown) => boolean>>;

const text = (pattern: RegExp) => (v: unknown) => typeof v === "string" && pattern.test(v);
const whole = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const object = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** An object with exactly these keys, each as it should be. */
const exactly =
  (shape: Shape) =>
  (v: unknown): boolean =>
    object(v) &&
    Object.keys(v).length === Object.keys(shape).length &&
    Object.entries(shape).every(([key, is]) => Object.hasOwn(v, key) && is(v[key]));

const list = (of: (v: unknown) => boolean) => (v: unknown) =>
  Array.isArray(v) && v.length > 0 && v.length <= MAX_PARTICIPANTS && v.every(of);

const runRequest = exactly({
  attemptId: text(NAME),
  job: exactly({
    projectId: text(NAME),
    epochId: text(NAME),
    baseCommit: text(COMMIT_PATTERN),
    specRevision: whole,
    participants: list(
      exactly({ sessionId: text(NAME), manifestHash: text(HEX64), sequence: whole }),
    ),
    checkProfileDigest: text(HEX64),
    runnerImageDigest: text(/^sha256:[a-f0-9]{64}$/),
    imageIdentityKind: text(/^[a-z-]{1,32}$/),
    policyVersion: text(/^[0-9.]{1,32}$/),
  }),
  snapshots: list(exactly({ manifest: object })),
});

interface RunBody {
  readonly attemptId: string;
  readonly job: RunnerJob;
  readonly snapshots: readonly { readonly manifest: unknown }[];
}

/**
 * Where a room's saved files are: `<data dir>/collab/<room>/blobs`, and nowhere a link from there
 * leads. A room that has saved no file has no folder yet.
 */
export async function blobsFolder(dataDir: string, roomProjectId: string): Promise<string | null> {
  const root = await realpath(dataDir);
  const expected = join(root, "collab", roomProjectId, "blobs");
  try {
    return (await realpath(expected)) === expected ? expected : null;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? expected : null;
  }
}

/* -------------------------------------------------------------------------- */
/* The service                                                                 */
/* -------------------------------------------------------------------------- */

export async function createChecksService(o: ChecksServiceOptions) {
  const app = Fastify({
    ...(o.logging ?? { logger: false }),
    bodyLimit: MAX_BODY_BYTES,
    // A run lasts as long as its connection, which can be as long as a check is allowed.
    requestTimeout: 0,
    connectionTimeout: 0,
  });
  const label = checksLabel(o.checksFile);
  const concurrency = o.concurrency ?? 1;

  const waits = new Map<string, string>();

  const build = (entries: readonly CheckEntry[]): RoomChecks =>
    createRoomChecks(entries, o.runner.runDemoCandidate, {
      concurrency,
      waits,
      containerLabel: label,
      inspect: (entry) => inspect(entry, o.runner),
      onWait: (pilotProjectId, detail) =>
        app.log.warn({ pilotProjectId }, `a check is waiting for free space: ${detail}`),
      // A field, not the message: the logger withholds a message that is not a plain phrase.
      onDetail: (pilotProjectId, detail, containerId) =>
        app.log.warn({ pilotProjectId, containerId, detail }, "a check needs the operator"),
      ...(o.freeBytes === undefined ? {} : { freeBytes: o.freeBytes }),
      ...(o.retryMs === undefined ? {} : { retryMs: o.retryMs }),
    });

  const stampOf = () => {
    const s = statSync(o.checksFile, { throwIfNoEntry: false });
    return s === undefined ? "gone" : `${String(s.ino)}:${String(s.size)}:${String(s.mtimeMs)}`;
  };

  let entries = loadChecks(o.checksFile, o.runner);
  let checks = build(entries);
  let stamp = stampOf();
  /** Why the file as it is now was not taken; the last one that was stays in use. */
  let fileProblem: string | null = null;

  /** Take a changed checks file, if it can be run. No restart. */
  const current = (): RoomChecks => {
    const now = stampOf();
    if (now === stamp) return checks;
    stamp = now;
    try {
      entries = loadChecks(o.checksFile, o.runner);
      checks = build(entries);
      fileProblem = null;
      app.log.info({ projects: entries.length }, "checks file read again");
    } catch (error) {
      fileProblem =
        "the checks file on the server was changed and cannot be used, so the one before it still is; " +
        "the person who runs the server fixes it";
      app.log.error(
        { err: (error as Error).name },
        "the changed checks file cannot be used, the one before it still is",
      );
      // The reasons name the file's own fields, for whoever reads the service's log.
      process.stderr.write(`${(error as Error).message}\n`);
    }
    return checks;
  };

  app.get("/healthz", async () => ({ status: "alive" }));
  app.get("/ready", async () => ({
    docker: (await docker(["info", "--format", "{{.OSType}}"])) !== null,
  }));
  app.get("/config", async () => {
    const now = current();
    return {
      concurrency,
      problem: fileProblem,
      projects: entries.map((e) => ({
        pilotProjectId: e.pilotProjectId,
        ...now.configured(e.pilotProjectId),
        waiting: now.waiting(e.pilotProjectId),
      })),
    };
  });
  type Of = { Params: { project: string; commit: string } };
  // Plain functions that return a promise: Fastify awaits it and answers 500 if it rejects.
  app.get<Of>("/projects/:project/harness", (req) => current().harness(req.params.project));
  // The entry's own. A changed file that was not taken stops no run, so it is told apart (/config).
  app.get<Of>("/projects/:project/problems", (req) => current().problems(req.params.project));
  app.get<Of>("/projects/:project/commits", (req) => current().commits(req.params.project));
  app.get<Of>("/projects/:project/commit/:commit", async (req, reply) =>
    reply.send({ found: await current().commit(req.params.project, req.params.commit) }),
  );
  app.get<Of>("/projects/:project/commits/:commit", async (req, reply) =>
    reply.send({ found: await current().find(req.params.project, req.params.commit) }),
  );

  /* ------------------------------ runs ----------------------------------- */

  /** Every run in hand: how to stop it, and when its container and folder are gone. */
  const running = new Map<AbortController, Promise<unknown>>();
  // One line for the web server's runs: it takes turns between companies itself (verification.ts).
  const turns = new Turns(concurrency);
  let asked = 0;
  let closing = false;

  app.post<{ Params: { project: string } }>(
    "/projects/:project/run",
    async (req: FastifyRequest<{ Params: { project: string } }>, reply: FastifyReply) => {
      if (!runRequest(req.body)) return reply.code(400).send({ error: "not a run request" });
      const controller = new AbortController();
      // The web server went away, or gave the run up: the container and its folder go.
      reply.raw.once("close", () => {
        if (!reply.raw.writableFinished) controller.abort();
      });
      // It may have gone while the request was still being read, before anyone listened.
      if (reply.raw.destroyed || closing) controller.abort();
      const run = handle(req.params.project, req.body as RunBody, controller.signal, reply);
      running.set(
        controller,
        run.catch(() => undefined),
      );
      try {
        return await run;
      } finally {
        running.delete(controller);
      }
    },
  );

  async function handle(
    project: string,
    { job, attemptId, snapshots }: RunBody,
    signal: AbortSignal,
    reply: FastifyReply,
  ) {
    if (turns.backlog().waiting >= MAX_WAITING)
      return reply.code(503).send({ error: "too many runs are waiting" });
    let release: (() => void) | null = null;
    // No answer is coming: the connection is ended, so that stopping does not wait for the
    // other side to hang up.
    const drop = () => {
      reply.hijack();
      reply.raw.destroy();
      return reply;
    };
    try {
      release = await turns.take("web", String((asked += 1)), signal);
      const dir = await blobsFolder(o.dataDir, job.projectId);
      if (dir === null) return reply.code(409).send({ error: "the room's folder leads elsewhere" });
      if (release === null || signal.aborted) return drop();
      const now = current();
      const configured = now.configured(project);
      const result = await now.run(project, {
        job,
        attemptId,
        snapshots: snapshots.map((s) => ({ manifest: s.manifest, blobsDir: dir })),
        // This process's own copy; the job may only name its digest.
        profile: configured?.profile,
        signal,
      });
      // A run stopped because this service stops is not the work's result: the web server must
      // see a lost connection and keep the work waiting.
      if (closing) return drop();
      return reply.send(result);
    } catch (error) {
      if (closing) return drop();
      // The only word of it: the web server records nothing and asks again. The error's words can
      // name folders of this host, so they go to this log and not into the answer.
      const detail = cleanOutput(Buffer.from(String(error)), null).slice(0, 2000);
      app.log.error(
        { pilotProjectId: project.slice(0, 64), detail },
        "a run failed",
      );
      return reply.code(500).send({ error: "the run failed" });
    } finally {
      release?.();
    }
  }

  return {
    app,
    entries: () => entries,
    /** Listen on a Unix socket that only this user and its group may open. */
    async listen(socket: string): Promise<void> {
      // A socket file left by a service that did not stop cleanly.
      if ((await lstat(socket).catch(() => null))?.isSocket() === true) await unlink(socket);
      await app.listen({ path: socket });
      await chmod(socket, 0o660);
    },
    async close(): Promise<void> {
      closing = true;
      turns.close();
      for (const controller of running.keys()) controller.abort();
      // Each container and folder is gone before this returns.
      await Promise.all(running.values());
      await app.close();
    },
  };
}
