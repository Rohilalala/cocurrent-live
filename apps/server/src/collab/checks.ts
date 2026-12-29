import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, realpath, rm, statfs } from "node:fs/promises";
import { isAbsolute, join, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  candidateDigest,
  checkProfileDigest,
  findCredentials,
  validateCheckProfile,
  type CheckProfile,
  type RunnerJob,
} from "@cocurrent/contracts";
import { DISK_RESERVE_BYTES } from "../pilot/storage.js";
import { cleanOutput } from "./check-output.js";

/**
 * The operator's checks: the checks file and everything it points at (the trusted harness files,
 * the baseline repository, the runner and its container). `RoomChecks` is the ONLY way the routes
 * and CollabVerification reach any of it. `createRoomChecks` here runs in the checks service
 * (checks-service.ts), a process of its own without a network or a database; the web server holds
 * the other implementation, which asks that service over a Unix socket (checks-client.ts).
 */

/** One project's entry in the checks file. */
export interface CheckEntry {
  readonly pilotProjectId: string;
  /** The branch rooms may start from, as a full name: `refs/heads/main`. */
  readonly baselineRef: string;
  readonly baselineRepository: string;
  readonly trustedRoot: string;
  readonly trustedInventory: readonly { readonly path: string; readonly sha256: string }[];
  readonly privateRoot: string;
  readonly imageRef: string;
  readonly profile: CheckProfile;
}

/** What is configured for one project, from memory. */
export interface ConfiguredCheck {
  readonly profile: CheckProfile;
  readonly digest: string;
  readonly imageRef: string;
  readonly baselineRef: string;
  readonly files: CheckEntry["trustedInventory"];
}

export interface HarnessFile {
  readonly path: string;
  readonly sha256: string;
  readonly size: number | null;
  /** Null when not shown; `note` says why. */
  readonly text: string | null;
  readonly note:
    "mismatch" | "missing" | "unreadable" | "credential" | "too_large" | "binary" | null;
}

export interface BranchCommit {
  readonly commit: string;
  readonly subject: string;
  /** Null when the commit's date is not one a calendar has. */
  readonly at: string | null;
}

/** The runner entry point (apps/runner `runDemoCandidate`). */
export type RoomRunner = (input: {
  readonly job: RunnerJob;
  readonly attemptId: string;
  readonly snapshots: readonly { readonly manifest: unknown; readonly blobsDir: string }[];
  readonly profile: Record<string, unknown>;
  readonly baselineRepository: string;
  readonly privateRoot: string;
  readonly trustedRoot: string;
  readonly trustedInventory: readonly { readonly path: string; readonly sha256: string }[];
  readonly imageRef: string;
  readonly containerLabel?: string;
  /** Return what a check that did not pass printed, to be cleaned here. */
  readonly keepPrinted?: boolean;
  readonly signal?: AbortSignal;
}) => Promise<unknown>;

/** Why a configured check cannot be approved or run as it stands. */
export interface CheckProblem {
  readonly code: "HARNESS_CHANGED" | "HARNESS_CREDENTIAL" | "IMAGE_MISMATCH" | "CHECK_UNAVAILABLE";
  readonly detail: string;
}

/** What a page says while the checks service does not answer (checks-client.ts). */
export const UNREACHABLE =
  "the checks service is not reachable, so nothing can be checked or confirmed now; " +
  "the person who runs the server starts it again";

export interface RunInput {
  readonly job: RunnerJob;
  readonly attemptId: string;
  readonly snapshots: readonly unknown[];
  readonly profile: unknown;
  readonly signal?: AbortSignal;
}

export interface RoomChecks {
  /** False while nothing can be confirmed: the checks service is not answering. */
  reachable(): boolean;
  /** How many runs the service does at once. */
  concurrency(): number;
  /** Something the operator has to put right that blocks no approval and no run, or null. */
  note(): string | null;
  /** Why a run of this project is waiting instead of running, or null. */
  waiting(pilotProjectId: string): string | null;
  /** Looked at now: the files, the folders and the image. [] when the check can run. */
  problems(pilotProjectId: string): Promise<CheckProblem[]>;
  configured(pilotProjectId: string): ConfiguredCheck | undefined;
  /**
   * The harness files, each re-hashed against the inventory as it is read, and what is wrong with
   * the folder as a whole (it may hold only what is listed), or null.
   */
  harness(pilotProjectId: string): Promise<{ files: HarnessFile[]; folder: string | null }>;
  /**
   * The newest commits of the project's baseline branch, newest first; [] for a repository with no
   * commit at all, null when the branch cannot be read.
   */
  commits(pilotProjectId: string): Promise<BranchCommit[] | null>;
  /** A commit by full hash, from memory once seen: its hash, subject and time never change. */
  commit(pilotProjectId: string, commit: string): Promise<BranchCommit | null>;
  /** The same, and whether it is on the baseline branch now; asked when a room is pinned. */
  find(
    pilotProjectId: string,
    commit: string,
  ): Promise<(BranchCommit & { onBranch: boolean }) | null>;
  run(pilotProjectId: string, input: RunInput): Promise<unknown>;
}

export const COMMIT_PATTERN = /^[a-f0-9]{40}([a-f0-9]{24})?$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
/** A full branch name git accepts, and nothing that reads as an option or a revision expression. */
const BRANCH = /^refs\/heads\/(?!.*(\.\.|\/\/|\/\.|\.lock(\/|$)))[A-Za-z0-9._/-]*[A-Za-z0-9_-]$/;
export const COMMITS_LISTED = 20;
const SHOWN_FILE_BYTES = 64 * 1024;
const SHOWN_TOTAL_BYTES = 512 * 1024;
export const COMMITS_REMEMBERED = 1_000;
/** Harness files known by hash to be clean: as many as a trusted folder may well hold. */
const CLEAN_REMEMBERED = 50_000;

/**
 * Other people's text (commit subjects, harness files, titles) with every control and direction
 * character written out, so none of it acts on a page or a terminal. Newline and tab stay.
 */
export const visible = (text: string): string =>
  text.replace(/\r\n/g, "\n").replace(/(?![\n\t])[\p{Cc}\p{Cf}\u2028\u2029]/gu, writtenOut);

/**
 * The same for prose (commit subjects, requirement titles), which keeps the two joiners
 * (U+200C, U+200D): Persian and Indic words and joined emoji are written with them.
 */
export const readable = (text: string): string =>
  text.replace(/(?![\n\t\u200C\u200D])[\p{Cc}\p{Cf}\u2028\u2029]/gu, writtenOut);

const writtenOut = (c: string) => `\\u{${(c.codePointAt(0) ?? 0).toString(16).toUpperCase()}}`;

/** Parse the checks file. Throws TypeError with a plain reason. */
export function readChecksFile(path: string): CheckEntry[] {
  const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
  if (!Array.isArray(raw)) {
    throw new TypeError("runner config must be a list, one entry per project");
  }
  const entries = raw.map((value) => readEntry(value));
  const projects = new Set<string>();
  const digests = new Set<string>();
  for (const e of entries) {
    if (projects.has(e.pilotProjectId)) {
      throw new TypeError(`runner config has two entries for project ${e.pilotProjectId}`);
    }
    projects.add(e.pilotProjectId);
    const digest = checkProfileDigest(e.profile);
    if (digests.has(digest)) {
      throw new TypeError(
        `runner config has two entries with one check digest ${digest}; give each its own profileId`,
      );
    }
    digests.add(digest);
  }
  return entries;
}

export function readEntry(value: unknown): CheckEntry {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("runner config entries must be objects");
  }
  const raw = value as Record<string, unknown>;
  const project = raw["pilotProjectId"];
  if (typeof project !== "string" || !UUID.test(project.toLowerCase())) {
    throw new TypeError("runner config pilotProjectId must be the project's id");
  }
  const ref = raw["baselineRef"];
  if (typeof ref !== "string" || !BRANCH.test(ref)) {
    throw new TypeError("runner config baselineRef must be a full branch name (refs/heads/…)");
  }
  for (const key of ["baselineRepository", "trustedRoot", "privateRoot"]) {
    const dir = raw[key];
    if (typeof dir !== "string" || !isAbsolute(dir)) {
      throw new TypeError(`runner config ${key} must be an absolute path`);
    }
  }
  if (
    typeof raw["imageRef"] !== "string" ||
    !/^[^@\s]+@sha256:[a-f0-9]{64}$/.test(raw["imageRef"])
  ) {
    throw new TypeError("runner config imageRef must be pinned by digest (name@sha256:…)");
  }
  const inventory = raw["trustedInventory"];
  if (!Array.isArray(inventory) || inventory.length === 0) {
    throw new TypeError("runner config trustedInventory must list the trusted files");
  }
  checkInventory(inventory);
  if (!validateCheckProfile(raw["profile"]).ok) {
    throw new TypeError("runner config profile is not a valid check profile");
  }
  return { ...(raw as unknown as CheckEntry), pilotProjectId: project.toLowerCase() };
}

/** The path rules the runner's verifier applies (apps/runner `isSafeInventoryPath`). */
function checkInventory(inventory: readonly unknown[]): void {
  const seen = new Set<string>();
  for (const value of inventory) {
    const file = value as { path?: unknown; sha256?: unknown } | null;
    if (typeof file?.path !== "string" || typeof file.sha256 !== "string") {
      throw new TypeError("runner config trustedInventory must list the trusted files");
    }
    const { path, sha256 } = file;
    if (
      /^[a-zA-Z]:|^\/|[\0\\]/.test(path) ||
      path.split("/").some((part) => part === "" || part === "." || part === "..")
    ) {
      throw new TypeError(
        `runner config trustedInventory path ${visible(path)} must be a plain path under trustedRoot`,
      );
    }
    if (seen.has(path)) {
      throw new TypeError(`runner config trustedInventory lists ${visible(path)} twice`);
    }
    seen.add(path);
    if (!/^[a-f0-9]{64}$/.test(sha256)) {
      throw new TypeError(`runner config trustedInventory sha256 of ${visible(path)} is not one`);
    }
  }
}

interface GitAnswer {
  readonly code: number | null;
  readonly stdout: string;
}

/** Read-only git, argv only, no user or system configuration, bounded output and time. */
function git(repository: string, args: readonly string[], maxBuffer = 1 << 20): Promise<GitAnswer> {
  return new Promise((resolve) => {
    execFile(
      "git",
      // Replacement refs could fake an ancestry; showSignature would start gpg.
      ["--no-replace-objects", "-c", "log.showSignature=false", "-C", repository, ...args],
      {
        env: {
          PATH: process.env["PATH"] ?? "",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_TERMINAL_PROMPT: "0",
          // A partial clone would start the repository's own `uploadpack` program to fetch a
          // missing object, and a grafts file can give a commit parents it does not have.
          GIT_NO_LAZY_FETCH: "1",
          GIT_GRAFT_FILE: "/dev/null",
        },
        timeout: 10_000,
        maxBuffer,
      },
      (error, stdout) =>
        resolve({
          code: error === null ? 0 : typeof error.code === "number" ? error.code : null,
          stdout,
        }),
    );
  });
}

/** `%<(200,trunc)` bounds a subject before it reaches this process. */
const FORMAT = "--format=%H%x00%ct%x00%<(200,trunc)%s";

async function log(repository: string, rev: string, count: number): Promise<BranchCommit[]> {
  const out = await git(repository, [
    "log",
    "-n",
    String(count),
    FORMAT,
    "--end-of-options",
    rev,
    "--",
  ]);
  if (out.code !== 0) return [];
  return out.stdout
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const [commit = "", seconds = "", subject = ""] = line.split("\0");
      // Anyone who can push writes the date: an impossible one is no date, never a failure.
      const date = new Date(seconds === "" ? Number.NaN : Number(seconds) * 1000);
      return {
        commit,
        subject: readable(subject.trimEnd()),
        at: Number.isNaN(date.getTime()) ? null : date.toISOString(),
      };
    });
}

/** True when `commit` is the full name of a commit object itself (not a tag that leads to one). */
async function isCommit(repository: string, commit: string): Promise<boolean> {
  if (!COMMIT_PATTERN.test(commit)) return false;
  const out = await git(repository, ["rev-parse", "--verify", "--quiet", `${commit}^{commit}`]);
  return out.code === 0 && out.stdout.trim() === commit;
}

/** Why no room can start from the entry's branch, or null: it is not there, or git will not read it. */
export async function branchProblem(entry: CheckEntry): Promise<string | null> {
  const out = await git(entry.baselineRepository, [
    "rev-parse",
    "--verify",
    "--quiet",
    "--end-of-options",
    `${entry.baselineRef}^{commit}`,
  ]);
  return out.code === 0
    ? null
    : `the starting repository cannot be read at ${entry.baselineRef}; the operator needs to check that ` +
        "it has that branch and that uid 1000 owns it";
}

async function sha256Of(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/**
 * A regular file inside the trusted root reached through no link, or why not. Every component is
 * checked, as the runner's verifier does.
 */
async function trustedFile(
  root: string,
  path: string,
): Promise<{ at: string; size: number } | "missing" | "unreadable"> {
  try {
    let at = root;
    let stat = await lstat(at);
    for (const part of path.split("/")) {
      at = join(at, part);
      stat = await lstat(at);
      if (stat.isSymbolicLink()) return "missing";
    }
    if (!stat.isFile()) return "missing";
    if (!(await realpath(at)).startsWith((await realpath(root)) + sep)) return "missing";
    return { at, size: stat.size };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? "missing" : "unreadable";
  }
}

const SCAN_PIECE_BYTES = 1 << 20;
/** Longer than any credential the rules know, so one cut by a piece's end is whole in the next. */
const SCAN_OVERLAP_BYTES = 64 * 1024;

const holdsBlocking = (bytes: Buffer) => findCredentials(bytes).some((f) => f.block);

/** Hash a file of any size and look for a credential in it, a piece at a time. */
async function scan(path: string): Promise<{ sha256: string; credential: boolean }> {
  const hash = createHash("sha256");
  let tail = Buffer.alloc(0);
  let credential = false;
  for await (const chunk of createReadStream(path, { highWaterMark: SCAN_PIECE_BYTES })) {
    hash.update(chunk as Buffer);
    if (credential) continue;
    const piece = Buffer.concat([tail, chunk as Buffer]);
    credential = holdsBlocking(piece);
    tail = piece.subarray(-SCAN_OVERLAP_BYTES);
  }
  return { sha256: hash.digest("hex"), credential };
}

/** What is wrong with a listed file, when it keeps the check from being approved or run. */
const FILE_PROBLEMS = {
  mismatch: ["HARNESS_CHANGED", "no longer matches its recorded hash"],
  missing: ["HARNESS_CHANGED", "is not a file in the harness folder"],
  unreadable: ["HARNESS_CHANGED", "cannot be read by the server"],
  credential: [
    "HARNESS_CREDENTIAL",
    "holds what looks like a credential; the operator needs to take it out",
  ],
} as const;

const UNLISTED_NAMED = 5;

/**
 * The whole folder is mounted into the check, so it may hold only what is listed: a file, a link or
 * anything else that is not would run without having been approved (the runner's
 * `unlistedEntries` refuses the run by the same rule).
 */
async function folderProblem(
  root: string,
  inventory: CheckEntry["trustedInventory"],
): Promise<string | null> {
  const listed = new Set(inventory.map((file) => file.path));
  const named: string[] = [];
  let count = 0;
  const walk = async (folder: string): Promise<void> => {
    for (const entry of await readdir(join(root, folder), { withFileTypes: true })) {
      const path = folder === "" ? entry.name : `${folder}/${entry.name}`;
      if (entry.isDirectory()) await walk(path);
      else if (!listed.has(path)) {
        count += 1;
        if (named.length < UNLISTED_NAMED) named.push(visible(path));
      }
    }
  };
  try {
    await walk("");
  } catch {
    return "the trusted check folder on the server cannot be read in full; the operator needs to look at it";
  }
  if (count === 0) return null;
  const all = count > named.length ? ` (${String(count)} in all)` : "";
  return `the trusted check folder on the server holds what is not on the approved list: ${named.join(", ")}${all}; the operator needs to remove it, or add it to the list and have the check approved again`;
}

/** The bytes of a commit's files; 0 when git cannot say. */
async function sizeOf(repository: string, commit: string): Promise<number> {
  const out = await git(
    repository,
    ["ls-tree", "-r", "-l", "--full-tree", "--end-of-options", commit],
    64 << 20,
  );
  let total = 0;
  // `<mode> <type> <object> <size>\t<path>`; a submodule's size is "-".
  for (const line of out.stdout.split("\n"))
    total += Number(line.split("\t")[0]?.split(/ +/)[3]) || 0;
  return total;
}

/** What of the runner's answer is looked at here; the rest is passed on as it is. */
interface RunnerAnswer {
  readonly status?: string;
  readonly logs?: unknown;
  readonly printed?: { readonly start: Buffer; readonly end: Buffer | null };
  readonly cleanupFailed?: boolean;
  readonly containerId?: string;
}

/** The most of the runner's words for the operator that one log line holds. */
const DETAIL_CHARS = 2_000;
export const CLEANUP_FAILED =
  "a check container could not be removed; the person who runs the server removes it";

/** What people read while a run waits for space. */
const WAITING_FOR_SPACE =
  "the check is waiting for free space on the server; the person who runs the server frees space";

const gib = (bytes: number): string => `${(bytes / 1024 ** 3).toFixed(1)} GiB`;

const freeBytesOf = async (folder: string): Promise<number> => {
  const volume = await statfs(folder);
  return volume.bavail * volume.bsize;
};

export interface RoomChecksOptions {
  /** What only the service can look at: the gate, the folders and the image. */
  readonly inspect?: (entry: CheckEntry) => Promise<CheckProblem[]>;
  readonly concurrency?: number;
  /** `key=value` for every container of a run, so a restarted service finds what a crash left. */
  readonly containerLabel?: string;
  /** Test seams: the free bytes of the work folder's volume, and how often a short one is re-read. */
  readonly freeBytes?: (folder: string) => Promise<number>;
  readonly retryMs?: number;
  /** A run starts to wait; `detail` holds the server's own numbers, for its log only. */
  readonly onWait?: (pilotProjectId: string, detail: string) => void;
  /**
   * What a run left for the operator alone, for the service's log: cleaned and short, but it can
   * name folders of this server.
   */
  readonly onDetail?: (pilotProjectId: string, detail: string, containerId?: string) => void;
  /** Where the waits are kept, so that they outlive a re-read of the checks file. */
  readonly waits?: Map<string, string>;
}

/** Every run's folder starts with this, so that a restarted service knows its own. */
export const RUN_FOLDER = "cocurrent-run-";

export function createRoomChecks(
  entries: readonly CheckEntry[],
  runner: RoomRunner,
  options: RoomChecksOptions = {},
): RoomChecks {
  const byProject = new Map(
    entries.map((e) => [e.pilotProjectId, { entry: e, digest: checkProfileDigest(e.profile) }]),
  );
  const waiting = options.waits ?? new Map<string, string>();

  /** Wait while the work folder has less than two copies of the project and the reserve free. */
  async function spaceFor(
    pilotProjectId: string,
    entry: CheckEntry,
    input: RunInput,
  ): Promise<void> {
    const saved = (input.snapshots as { manifest?: { files?: { size?: unknown }[] } }[])
      .flatMap((s) => s.manifest?.files ?? [])
      .reduce((sum, f) => sum + (Number(f.size) || 0), 0);
    const project = (await sizeOf(entry.baselineRepository, input.job.baseCommit)) + saved;
    const needed = 2 * project + DISK_RESERVE_BYTES;
    await mkdir(entry.privateRoot, { recursive: true });
    try {
      for (;;) {
        const free = await (options.freeBytes ?? freeBytesOf)(entry.privateRoot);
        if (free >= needed) return;
        if (!waiting.has(pilotProjectId)) {
          options.onWait?.(pilotProjectId, `it needs ${gib(needed)} and ${gib(free)} is free`);
          waiting.set(pilotProjectId, WAITING_FOR_SPACE);
        }
        await delay(options.retryMs ?? 5_000, undefined, { signal: input.signal });
      }
    } finally {
      waiting.delete(pilotProjectId);
    }
  }

  const clean = new Set<string>();
  const remember = (sha256: string) => {
    // ponytail: forgets everything at once; only past the files of every configured folder.
    if (clean.size >= CLEAN_REMEMBERED) clean.clear();
    clean.add(sha256);
  };
  // Commits already read, oldest first out. A commit's hash, subject and time never change, and a
  // room page asks for its own every few seconds. One that was not found is asked again.
  const readCommits = new Map<string, BranchCommit>();
  const commitIn = async (repository: string, commit: string): Promise<BranchCommit | null> => {
    const key = `${repository}\0${commit}`;
    const known = readCommits.get(key);
    if (known !== undefined) return known;
    if (!(await isCommit(repository, commit))) return null;
    const [found] = await log(repository, commit, 1);
    if (found === undefined) return null;
    if (readCommits.size >= COMMITS_REMEMBERED) {
      readCommits.delete(readCommits.keys().next().value as string);
    }
    readCommits.set(key, found);
    return found;
  };
  /**
   * What leaves this process of a runner's result. Its `logs` go no further: those of a run that
   * could not be set up are the runner's words for the operator, any other's are what the project's
   * code printed, which is never logged. What the check printed is cleaned before it is returned.
   */
  const forOthers = (pilotProjectId: string, raw: unknown): unknown => {
    const { logs, printed, cleanupFailed, containerId, ...result } = raw as RunnerAnswer;
    if (result.status === "setup_required" && typeof logs === "string" && logs !== "") {
      // Docker's or Git's words: they can carry the project's names, so they are cleaned too.
      const detail = cleanOutput(Buffer.from(logs), null).slice(0, DETAIL_CHARS);
      options.onDetail?.(pilotProjectId, detail);
    }
    if (cleanupFailed === true) options.onDetail?.(pilotProjectId, CLEANUP_FAILED, containerId);
    if (printed === undefined || result.status === "passed") return result;
    const output = cleanOutput(printed.start, printed.end);
    return output === "" ? result : { ...result, output };
  };

  return {
    reachable: () => true,
    concurrency: () => options.concurrency ?? 1,
    note: () => null,
    waiting: (pilotProjectId) => waiting.get(pilotProjectId) ?? null,

    async problems(pilotProjectId) {
      const entry = byProject.get(pilotProjectId)?.entry;
      if (entry === undefined) return [];
      const { files, folder } = await this.harness(pilotProjectId);
      const changed: CheckProblem[] = [];
      for (const f of files) {
        if (f.note === null || f.note === "binary" || f.note === "too_large") continue;
        const [code, words] = FILE_PROBLEMS[f.note];
        changed.push({ code, detail: `${visible(f.path)} ${words}` });
      }
      if (folder !== null) changed.push({ code: "HARNESS_CHANGED", detail: folder });
      return [...changed, ...((await options.inspect?.(entry)) ?? [])];
    },

    configured(pilotProjectId) {
      const found = byProject.get(pilotProjectId);
      if (found === undefined) return undefined;
      const { entry, digest } = found;
      return {
        profile: entry.profile,
        digest,
        imageRef: entry.imageRef,
        baselineRef: entry.baselineRef,
        files: entry.trustedInventory,
      };
    },

    async harness(pilotProjectId) {
      const entry = byProject.get(pilotProjectId)?.entry;
      if (entry === undefined) return { files: [], folder: null };
      const files: HarnessFile[] = [];
      let shown = 0;
      for (const { path, sha256 } of entry.trustedInventory) {
        const base = { path, sha256 };
        const file = await trustedFile(entry.trustedRoot, path);
        if (typeof file === "string") {
          files.push({ ...base, size: null, text: null, note: file });
          continue;
        }
        const { size } = file;
        const withheld = (note: HarnessFile["note"]) =>
          files.push({ ...base, size, text: null, note });
        try {
          // A small file is shown from the very bytes that are hashed and scanned.
          const bytes = size <= SHOWN_FILE_BYTES ? await readFile(file.at) : null;
          let actual =
            bytes === null
              ? await sha256Of(file.at)
              : createHash("sha256").update(bytes).digest("hex");
          // What was read through once and found clean is known by its hash: no second scan.
          let credential = false;
          if (!clean.has(actual)) {
            if (bytes === null) ({ sha256: actual, credential } = await scan(file.at));
            else credential = holdsBlocking(bytes);
            if (!credential) remember(actual);
          }
          if (actual !== sha256) withheld("mismatch");
          else if (credential) withheld("credential");
          else if (bytes === null || shown + size > SHOWN_TOTAL_BYTES) withheld("too_large");
          else {
            let text: string | null = null;
            try {
              text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
            } catch {
              text = null;
            }
            if (text === null || text.includes("\0")) withheld("binary");
            else {
              shown += size;
              files.push({ ...base, size, text: visible(text), note: null });
            }
          }
        } catch {
          withheld("unreadable");
        }
      }
      return { files, folder: await folderProblem(entry.trustedRoot, entry.trustedInventory) };
    },

    async commits(pilotProjectId) {
      const entry = byProject.get(pilotProjectId)?.entry;
      if (entry === undefined) return [];
      const found = await log(entry.baselineRepository, entry.baselineRef, COMMITS_LISTED);
      if (found.length > 0) return found;
      // Empty only for a repository with no commit at all; else the branch cannot be read just now.
      const any = await git(entry.baselineRepository, ["rev-list", "--max-count=1", "--all"]);
      return any.code === 0 && any.stdout === "" ? [] : null;
    },

    async commit(pilotProjectId, commit) {
      const entry = byProject.get(pilotProjectId)?.entry;
      return entry === undefined ? null : commitIn(entry.baselineRepository, commit);
    },

    async find(pilotProjectId, commit) {
      const entry = byProject.get(pilotProjectId)?.entry;
      if (entry === undefined) return null;
      // Asked of the repository each time: a commit seen before may have been pruned since.
      if (!(await isCommit(entry.baselineRepository, commit))) return null;
      const found = await commitIn(entry.baselineRepository, commit);
      if (found === null) return null;
      const ancestry = await git(entry.baselineRepository, [
        "merge-base",
        "--is-ancestor",
        "--end-of-options",
        commit,
        entry.baselineRef,
      ]);
      return { ...found, onBranch: ancestry.code === 0 };
    },

    async run(pilotProjectId, input) {
      const found = byProject.get(pilotProjectId);
      const setup = (setupReason: string) => ({
        candidateDigest: candidateDigest(input.job),
        attemptId: input.attemptId,
        status: "setup_required",
        checks: [],
        setupReason,
      });
      // This project's entry and no other, and only while it still is the check the room pinned.
      if (found === undefined || found.digest !== input.job.checkProfileDigest) {
        return setup(
          "the operator runner profile does not hash to the room's approved profile digest",
        );
      }
      const { entry } = found;
      // Thrown, not `setup_required`: git can time out, the disk can be full and a fetch can be
      // behind. A thrown run records nothing, so the work stays pending and is tried again.
      if (!(await isCommit(entry.baselineRepository, input.job.baseCommit))) {
        throw new Error(
          `the room's starting commit ${input.job.baseCommit} could not be read from ${entry.baselineRepository}`,
        );
      }
      // Every run gets its own private directory, removed when the run ends however it ends: a
      // cancelled run leaves an exclusive candidate directory behind, and the attempt's next run
      // must not find it (CC-016).
      const privateRoot = join(
        entry.privateRoot,
        `${RUN_FOLDER}${input.attemptId}-${randomUUID()}`,
      );
      try {
        await spaceFor(pilotProjectId, entry, input);
        const answer = await runner({
          job: input.job,
          attemptId: input.attemptId,
          snapshots: input.snapshots as never,
          profile: input.profile as Record<string, unknown>,
          baselineRepository: entry.baselineRepository,
          privateRoot,
          trustedRoot: entry.trustedRoot,
          trustedInventory: entry.trustedInventory,
          imageRef: entry.imageRef,
          ...(options.containerLabel === undefined
            ? {}
            : { containerLabel: options.containerLabel }),
          keepPrinted: true,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        });
        return forOthers(pilotProjectId, answer);
      } catch (error) {
        // Cancelled while it waited for space: a cancelled attempt, as one cancelled while running.
        if (input.signal?.aborted !== true) throw error;
        return { ...setup(""), status: "cancelled", setupReason: undefined };
      } finally {
        // Best effort: a directory that cannot be removed never collides (unique) and never
        // decides the result.
        await rm(privateRoot, { recursive: true, force: true }).catch(() => undefined);
      }
    },
  };
}
