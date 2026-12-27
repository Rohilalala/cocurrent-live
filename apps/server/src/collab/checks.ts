import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";
import { lstat, readFile, realpath, rm } from "node:fs/promises";
import { isAbsolute, join, sep } from "node:path";
import {
  candidateDigest,
  checkProfileDigest,
  validateCheckProfile,
  type CheckProfile,
  type RunnerJob,
} from "@cocurrent/contracts";
import { holdsCredential } from "../pilot/credential-gate.js";

/**
 * The operator's checks: `COCURRENT_COLLAB_RUNNER_CONFIG` and everything it points at (the trusted
 * harness files, the baseline repository, the runner and its container). `RoomChecks` is the ONLY
 * way the routes and CollabVerification reach any of it, so that the next step can move it into a
 * separate process without network access. Nothing else reads these paths.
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
  readonly note: "mismatch" | "missing" | "credential" | "too_large" | "binary" | null;
}

export interface BranchCommit {
  readonly commit: string;
  readonly subject: string;
  readonly at: string;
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
  readonly signal?: AbortSignal;
}) => Promise<unknown>;

export interface RunInput {
  readonly job: RunnerJob;
  readonly attemptId: string;
  readonly snapshots: readonly unknown[];
  readonly profile: unknown;
  readonly signal?: AbortSignal;
}

export interface RoomChecks {
  configured(pilotProjectId: string): ConfiguredCheck | undefined;
  /** The harness files, each re-hashed against the inventory as it is read. */
  harness(pilotProjectId: string): Promise<HarnessFile[]>;
  /** The newest commits of the project's baseline branch, newest first; [] when unreadable. */
  commits(pilotProjectId: string): Promise<BranchCommit[]>;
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

function readEntry(value: unknown): CheckEntry {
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
  if (
    !Array.isArray(inventory) ||
    inventory.length === 0 ||
    !inventory.every((f: unknown) => {
      const file = f as { path?: unknown; sha256?: unknown } | null;
      return typeof file?.path === "string" && typeof file.sha256 === "string";
    })
  ) {
    throw new TypeError("runner config trustedInventory must list the trusted files");
  }
  if (!validateCheckProfile(raw["profile"]).ok) {
    throw new TypeError("runner config profile is not a valid check profile");
  }
  return { ...(raw as unknown as CheckEntry), pilotProjectId: project.toLowerCase() };
}

interface GitAnswer {
  readonly code: number | null;
  readonly stdout: string;
}

/** Read-only git, argv only, no user or system configuration, bounded output and time. */
function git(repository: string, args: readonly string[]): Promise<GitAnswer> {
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
        },
        timeout: 10_000,
        maxBuffer: 1 << 20,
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
      return {
        commit,
        subject: readable(subject.trimEnd()),
        at: new Date(Number(seconds) * 1000).toISOString(),
      };
    });
}

/** True when `commit` is the full name of a commit object itself (not a tag that leads to one). */
async function isCommit(repository: string, commit: string): Promise<boolean> {
  if (!COMMIT_PATTERN.test(commit)) return false;
  const out = await git(repository, ["rev-parse", "--verify", "--quiet", `${commit}^{commit}`]);
  return out.code === 0 && out.stdout.trim() === commit;
}

async function sha256Of(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** A regular file inside the trusted root, or null: never a link, never anything outside. */
async function trustedFile(
  root: string,
  path: string,
): Promise<{ at: string; size: number } | null> {
  try {
    const at = join(root, path);
    const stat = await lstat(at);
    if (!stat.isFile()) return null;
    if (!(await realpath(at)).startsWith((await realpath(root)) + sep)) return null;
    return { at, size: stat.size };
  } catch {
    return null;
  }
}

export function createRoomChecks(entries: readonly CheckEntry[], runner: RoomRunner): RoomChecks {
  const byProject = new Map(
    entries.map((e) => [e.pilotProjectId, { entry: e, digest: checkProfileDigest(e.profile) }]),
  );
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
  return {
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
      if (entry === undefined) return [];
      const out: HarnessFile[] = [];
      let shown = 0;
      for (const { path, sha256 } of entry.trustedInventory) {
        const base = { path, sha256 };
        const file = await trustedFile(entry.trustedRoot, path);
        if (file === null) {
          out.push({ ...base, size: null, text: null, note: "missing" });
          continue;
        }
        const size = file.size;
        const fits = size <= SHOWN_FILE_BYTES && shown + size <= SHOWN_TOTAL_BYTES;
        // Hashed from the very bytes that are shown.
        const bytes = fits ? await readFile(file.at) : null;
        const actual =
          bytes === null
            ? await sha256Of(file.at)
            : createHash("sha256").update(bytes).digest("hex");
        if (actual !== sha256) {
          out.push({ ...base, size, text: null, note: "mismatch" });
          continue;
        }
        if (bytes === null) {
          out.push({ ...base, size, text: null, note: "too_large" });
          continue;
        }
        let text: string | null = null;
        try {
          text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        } catch {
          text = null;
        }
        if (text === null || text.includes("\0")) {
          out.push({ ...base, size, text: null, note: "binary" });
        } else if (holdsCredential(text)) {
          out.push({ ...base, size, text: null, note: "credential" });
        } else {
          shown += size;
          out.push({ ...base, size, text: visible(text), note: null });
        }
      }
      return out;
    },

    async commits(pilotProjectId) {
      const entry = byProject.get(pilotProjectId)?.entry;
      if (entry === undefined) return [];
      return log(entry.baselineRepository, entry.baselineRef, COMMITS_LISTED);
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
      if (!(await isCommit(entry.baselineRepository, input.job.baseCommit))) {
        return setup("the room's baseline commit is not in the operator baseline repository");
      }
      // Every run gets its own private directory, removed when the run ends however it ends: a
      // cancelled run leaves an exclusive candidate directory behind, and the attempt's next run
      // must not find it (CC-016).
      const privateRoot = join(entry.privateRoot, `${input.attemptId}-${randomUUID()}`);
      try {
        return await runner({
          job: input.job,
          attemptId: input.attemptId,
          snapshots: input.snapshots as never,
          profile: input.profile as Record<string, unknown>,
          baselineRepository: entry.baselineRepository,
          privateRoot,
          trustedRoot: entry.trustedRoot,
          trustedInventory: entry.trustedInventory,
          imageRef: entry.imageRef,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        });
      } finally {
        // Best effort: a directory that cannot be removed never collides (unique) and never
        // decides the result.
        await rm(privateRoot, { recursive: true, force: true }).catch(() => undefined);
      }
    },
  };
}
