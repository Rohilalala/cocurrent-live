import { request } from "node:http";
import { candidateDigest } from "@cocurrent/contracts";
import { PilotError } from "../pilot/errors.js";
import { UNREACHABLE, type ConfiguredCheck, type RoomChecks, type RunInput } from "./checks.js";

/**
 * The web server's side of RoomChecks: it asks the checks service (checks-service.ts) over a Unix
 * socket. It holds no checks file, harness, repository, work folder or way to Docker, and so cannot
 * run a check by itself.
 */

/** How often the configuration is asked for again. */
export const POLL_MS = 3_000;
/**
 * How long the last answer still counts. A restart of the service takes a few seconds (start,
 * reading and checking the file, listening); at three missed polls that is over, and a pass shown
 * as current was confirmed at most this long ago. Under the dashboard's own 30 s.
 */
export const GRACE_MS = 10_000;
/**
 * A run is given up when the service has not answered for this long: one that accepts and then
 * hangs would keep the run, and the lane's place, for ever. No result; the work stays pending.
 */
export const GIVE_UP_MS = 60_000;

/** A question or a run that got no answer. */
export class ChecksUnreachable extends PilotError {
  constructor() {
    super("CONFLICT", UNREACHABLE, ["CHECKS_UNREACHABLE"]);
  }
}

/**
 * The project's check is approved and there is no commit to start a room from: its branch or
 * repository cannot be read, or the checks file has no entry for it. A check is only approved while
 * its branch can be read, so something is wrong, whatever it is.
 */
export class NoStartingCommit extends PilotError {
  constructor() {
    super(
      "CONFLICT",
      "this project's check is approved but there is no starting commit for it now, so a room " +
        "would be left without its check; try again in a moment, and if it stays so the person who " +
        "runs the server looks at its checks file and the starting repository",
      ["NO_STARTING_COMMIT"],
    );
  }
}

const of = (project: string) => `/projects/${encodeURIComponent(project)}`;

/** Read through a call: the caller changes it at any time, which narrowing cannot know. */
const isAborted = (signal?: AbortSignal): boolean => signal?.aborted === true;

interface Answer {
  readonly status: number;
  readonly body: unknown;
}

function ask(
  socketPath: string,
  path: string,
  o: { body?: unknown; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const payload = o.body === undefined ? null : Buffer.from(JSON.stringify(o.body));
    const req = request(
      {
        socketPath,
        path,
        method: payload === null ? "GET" : "POST",
        // One connection per question: a run ends with its connection.
        agent: false,
        headers:
          payload === null
            ? {}
            : { "content-type": "application/json", "content-length": payload.byteLength },
        ...(o.signal === undefined ? {} : { signal: o.signal }),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.once("error", reject);
        res.once("end", () => {
          try {
            resolve({
              status: res.statusCode ?? 0,
              body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown,
            });
          } catch (error) {
            reject(error as Error);
          }
        });
      },
    );
    if (o.timeoutMs !== undefined) {
      req.setTimeout(o.timeoutMs, () => req.destroy(new Error("no answer in time")));
    }
    req.once("error", reject);
    req.end(payload ?? undefined);
  });
}

interface Config {
  readonly concurrency: number;
  readonly problem: string | null;
  readonly projects: readonly (ConfiguredCheck & {
    readonly pilotProjectId: string;
    readonly waiting: string | null;
  })[];
}

export interface RemoteChecks extends RoomChecks {
  /** Ask for the configuration now; resolves whether or not the service answered. */
  refresh(): Promise<void>;
  /** Whether the service, when it answers, says it can reach Docker. */
  dockerReady(): Promise<boolean>;
  /** How many projects' checks wait for free space; 0 while the service is silent. */
  waits(): number;
  close(): void;
}

export function remoteChecks(
  socketPath: string,
  o: {
    /** The service answers again, or the checks it offers changed: pending work can be run. */
    readonly onChange?: () => void;
    readonly onReachable?: (reachable: boolean) => void;
    readonly pollMs?: number;
    readonly graceMs?: number;
    readonly giveUpMs?: number;
    readonly now?: () => number;
  } = {},
): RemoteChecks {
  const now = o.now ?? (() => performance.now());
  let config: Config | null = null;
  let answered = -Infinity;
  let offered = "";
  let was: boolean | null = null;
  let closed = false;

  const reachable = () => now() - answered < (o.graceMs ?? GRACE_MS);
  const report = () => {
    const is = reachable();
    if (is !== was) o.onReachable?.(is);
    was = is;
  };

  async function refresh(): Promise<void> {
    try {
      const answer = await ask(socketPath, "/config", { timeoutMs: 5_000 });
      if (answer.status !== 200) throw new Error("refused");
      const down = !reachable();
      config = answer.body as Config;
      answered = now();
      const digests = config.projects.map((p) => `${p.pilotProjectId} ${p.digest}`).join();
      const offer = `${String(config.concurrency)} ${digests}`;
      const changed = down || offer !== offered;
      offered = offer;
      report();
      if (changed) o.onChange?.();
    } catch {
      report();
    }
  }

  // Never two at once, and none after close().
  let timer: NodeJS.Timeout | null = null;
  const poll = () => {
    timer = setTimeout(() => {
      void refresh().then(() => {
        if (!closed) poll();
      });
    }, o.pollMs ?? POLL_MS);
    timer.unref();
  };
  poll();

  const entry = (project: string) => config?.projects.find((p) => p.pilotProjectId === project);

  async function get<T>(path: string): Promise<T> {
    // A harness is re-hashed and an image inspected before the answer.
    const answer = await ask(socketPath, path, { timeoutMs: 30_000 }).catch(() => null);
    if (answer?.status !== 200) throw new ChecksUnreachable();
    return answer.body as T;
  }
  return {
    refresh,
    reachable,
    close() {
      closed = true;
      if (timer !== null) clearTimeout(timer);
    },
    concurrency: () => config?.concurrency ?? 1,
    note: () => (reachable() ? (config?.problem ?? null) : null),
    waiting: (project) => (reachable() ? (entry(project)?.waiting ?? null) : null),
    waits: () =>
      reachable() ? (config?.projects.filter((p) => p.waiting !== null).length ?? 0) : 0,
    configured: (project) => (reachable() ? entry(project) : undefined),
    dockerReady: async () => (await get<{ docker: boolean }>("/ready")).docker,
    harness: (project) => get(`${of(project)}/harness`),
    problems: (project) => get(`${of(project)}/problems`),
    commits: (project) => get(`${of(project)}/commits`),
    commit: async (project, commit) =>
      (
        await get<{ found: Awaited<ReturnType<RoomChecks["commit"]>> }>(
          `${of(project)}/commit/${encodeURIComponent(commit)}`,
        )
      ).found,
    find: async (project, commit) =>
      (
        await get<{ found: Awaited<ReturnType<RoomChecks["find"]>> }>(
          `${of(project)}/commits/${encodeURIComponent(commit)}`,
        )
      ).found,

    async run(project, input: RunInput) {
      const cancelled = {
        candidateDigest: candidateDigest(input.job),
        attemptId: input.attemptId,
        status: "cancelled",
        checks: [],
        logs: "",
      };
      if (isAborted(input.signal)) return cancelled;
      // Counted from the run's start or the service's last answer, whichever is later.
      const lost = new AbortController();
      const since = now();
      const watch = setInterval(() => {
        if (now() - Math.max(answered, since) >= (o.giveUpMs ?? GIVE_UP_MS)) lost.abort();
      }, o.pollMs ?? POLL_MS);
      let answer: Answer;
      try {
        answer = await ask(socketPath, `${of(project)}/run`, {
          // Nothing but the job and the saved work's own records: what runs, and where the saved
          // files are, is the service's to say.
          body: {
            job: input.job,
            attemptId: input.attemptId,
            snapshots: (input.snapshots as { manifest: unknown }[]).map((s) => ({
              manifest: s.manifest,
            })),
          },
          signal:
            input.signal === undefined ? lost.signal : AbortSignal.any([input.signal, lost.signal]),
        });
      } catch {
        // We gave it up: closing the connection stops the container.
        if (isAborted(input.signal)) return cancelled;
        throw new ChecksUnreachable();
      } finally {
        clearInterval(watch);
      }
      // A lost run, not a result: nothing is recorded and the work stays pending. So is a
      // "cancelled" that this side did not ask for.
      const status = (answer.body as { status?: unknown } | null)?.status;
      if (answer.status !== 200 || typeof status !== "string" || status === "cancelled") {
        throw new Error("the checks service did not run this attempt");
      }
      return answer.body;
    },
  };
}
