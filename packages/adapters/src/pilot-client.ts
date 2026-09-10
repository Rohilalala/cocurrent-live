/**
 * Local connector for the `/pilot/v1` demo platform surface.
 *
 * This is a SEPARATE authentication world from `demo-client.ts`. That client speaks to
 * `/demo/*` with the single server-local bearer token shared by the whole demo box. This one
 * never sees that token. It carries an individual **device credential**, issued once to one
 * device, bound server-side to one user, one membership and one project.
 *
 * Consequences that the rest of this file exists to enforce:
 *
 *  - The client cannot choose whose context it reads. It sends a credential; the server resolves
 *    identity, membership, taskRole and audience. There is deliberately no memberId parameter.
 *  - The credential is a bearer secret. It is written to an owner-only file outside any Git
 *    worktree, is never printed, never logged, never returned from a tool, and never placed
 *    anywhere a model can read it.
 *  - The origin is pinned to an explicit loopback address. Name resolution must not be able to
 *    move the target, so the `localhost` hostname is refused along with every non-loopback host:
 *    the demo reaches a private server through an SSH/Tailscale forward, and a credential must
 *    never be offered to whatever else might answer on a resolvable name.
 */

import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/* ------------------------------------------------------------------ origins */

/** Refusal raised by this module. Never carries a credential or a secret. */
export class PilotRefusal extends Error {
  readonly code: string;
  readonly details: readonly string[];
  constructor(code: string, message: string, details: readonly string[] = []) {
    super(message);
    this.name = "PilotRefusal";
    this.code = code;
    this.details = details;
  }
}

const LOOPBACK_V4 = /^127(?:\.\d{1,3}){3}$/;

/**
 * Validate and canonicalise a base origin.
 *
 * Accepts only `http(s)://` on a literal loopback address. The `localhost` hostname is refused
 * on purpose even though it usually resolves to a loopback address: "usually" is not a security
 * property, and DNS or an `/etc/hosts` entry could point it elsewhere after the binding was
 * written. Embedded credentials (`http://user:pass@host`) are refused so a credential can never
 * be smuggled through the origin. A path, query or fragment is refused so a stored binding
 * cannot silently redirect requests to a different prefix.
 */
export function canonicalLoopbackOrigin(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new PilotRefusal("INVALID_ORIGIN", "the server origin is not a valid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new PilotRefusal("INVALID_ORIGIN", "the server origin must be http or https");
  }
  if (url.username !== "" || url.password !== "") {
    throw new PilotRefusal("INVALID_ORIGIN", "the server origin must not embed credentials");
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const isLoopback = LOOPBACK_V4.test(host) || host === "::1";
  if (!isLoopback) {
    throw new PilotRefusal(
      "INVALID_ORIGIN",
      "the server origin must be a literal loopback address (127.0.0.1 or ::1); " +
        "the localhost hostname is refused so name resolution cannot move the target",
    );
  }
  if ((url.pathname !== "" && url.pathname !== "/") || url.search !== "" || url.hash !== "") {
    throw new PilotRefusal("INVALID_ORIGIN", "the server origin must not carry a path or query");
  }
  return url.port === "" ? `${url.protocol}//${url.host}` : `${url.protocol}//${url.host}`;
}

/* ------------------------------------------------------------------ storage */

/**
 * Private state root, outside any Git worktree.
 *
 * `COCURRENT_PILOT_HOME` exists so tests and a second participant can relocate the whole store;
 * it is not a way to point at a repository. Everything below is created 0700.
 */
export function pilotHome(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.COCURRENT_PILOT_HOME;
  if (override !== undefined && override !== "") return path.resolve(override);
  return path.join(os.homedir(), ".config", "cocurrent", "pilot");
}

function ensurePrivateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") fs.chmodSync(dir, 0o700);
}

/**
 * Reject a credential path that is a symlink, or that is reached through a symlinked directory
 * INSIDE our own private store.
 *
 * The walk deliberately stops at the store root rather than continuing to the filesystem root.
 * Legitimate system paths routinely contain symlinked ancestors — on macOS `/var` is a symlink to
 * `/private/var`, and `os.tmpdir()` lives under it — so rejecting any symlinked ancestor would
 * refuse correct installations while proving nothing. The property that actually matters is that
 * nobody has redirected a component of the store we created, so that is what is checked.
 */
function assertNotSymlinked(target: string, boundary: string): void {
  const stop = (() => {
    try {
      return fs.realpathSync(boundary);
    } catch {
      return path.resolve(boundary);
    }
  })();

  const check = (candidate: string): void => {
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(candidate);
    } catch {
      return; /* does not exist yet: nothing to redirect */
    }
    if (stat.isSymbolicLink()) {
      throw new PilotRefusal(
        "INSECURE_CREDENTIAL_PATH",
        "refusing a credential path that passes through a symbolic link",
      );
    }
  };

  check(target);
  /*
   * Walk resolved paths on both sides. Comparing a realpath boundary against unresolved
   * ancestors never matches, and the walk would run past the store into system directories.
   */
  let current = (() => {
    try {
      return fs.realpathSync(path.dirname(path.resolve(target)));
    } catch {
      return path.dirname(path.resolve(target));
    }
  })();
  const root = path.parse(current).root;
  while (current !== stop && current !== root) {
    check(current);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

/** Write a secret 0600, refusing an insecure path. The value is never logged. */
export function writeSecretFile(
  target: string,
  value: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  ensurePrivateDir(path.dirname(target));
  assertNotSymlinked(target, pilotHome(env));
  if (fs.existsSync(target)) fs.rmSync(target);
  const handle = fs.openSync(
    target,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
    0o600,
  );
  try {
    fs.writeFileSync(handle, value, { encoding: "utf8" });
  } finally {
    fs.closeSync(handle);
  }
}

/**
 * Read a secret, refusing a symlink or a group/world-readable file.
 *
 * On Windows the POSIX mode bits are not meaningful, so the permission check is reported as
 * SKIPPED rather than silently treated as a pass.
 */
export function readSecretFile(
  target: string,
  env: NodeJS.ProcessEnv = process.env,
): { value: string; permissionCheck: "enforced" | "skipped" } {
  assertNotSymlinked(target, pilotHome(env));
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(target);
  } catch {
    throw new PilotRefusal("NOT_PAIRED", "no device credential is stored for this workspace");
  }
  if (!stat.isFile()) {
    throw new PilotRefusal("INSECURE_CREDENTIAL_PATH", "the credential path is not a regular file");
  }
  if (process.platform !== "win32") {
    if ((stat.mode & 0o077) !== 0) {
      throw new PilotRefusal(
        "INSECURE_CREDENTIAL_PATH",
        "refusing a group- or world-readable credential file; run `chmod 600` on it",
      );
    }
  }
  const value = fs.readFileSync(target, "utf8").trim();
  if (value === "") throw new PilotRefusal("NOT_PAIRED", "the stored device credential is empty");
  return { value, permissionCheck: process.platform === "win32" ? "skipped" : "enforced" };
}

/* ----------------------------------------------------------------- bindings */

/**
 * An explicit association between one canonical workspace root and one paired device.
 *
 * Membership is NEVER inferred from a folder name. The projectId recorded here is the one the
 * human approved during pairing; the server still re-resolves authority on every request, so a
 * tampered binding cannot grant access — it can only fail.
 */
export interface PilotBinding {
  readonly workspaceRoot: string;
  readonly origin: string;
  readonly projectId: string;
  readonly deviceId: string;
  readonly deviceName: string;
  readonly credentialFile: string;
  readonly pairedAt: string;
}

function bindingsFile(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(pilotHome(env), "bindings.json");
}

/** Canonical, symlink-resolved absolute path. Two spellings of one directory must not bind twice. */
export function canonicalRoot(dir: string): string {
  try {
    return fs.realpathSync(path.resolve(dir));
  } catch {
    return path.resolve(dir);
  }
}

export function readBindings(env: NodeJS.ProcessEnv = process.env): PilotBinding[] {
  const file = bindingsFile(env);
  if (!fs.existsSync(file)) return [];
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is PilotBinding => {
      const candidate = entry as Partial<PilotBinding> | null;
      return (
        typeof candidate === "object" &&
        candidate !== null &&
        typeof candidate.workspaceRoot === "string" &&
        typeof candidate.origin === "string" &&
        typeof candidate.projectId === "string" &&
        typeof candidate.credentialFile === "string"
      );
    });
  } catch {
    return [];
  }
}

export function writeBindings(
  bindings: readonly PilotBinding[],
  env: NodeJS.ProcessEnv = process.env,
): void {
  const file = bindingsFile(env);
  ensurePrivateDir(path.dirname(file));
  fs.writeFileSync(file, `${JSON.stringify(bindings, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
}

/**
 * Find the binding governing `dir`, matching the directory itself or any ancestor, so a session
 * started in a subdirectory of the bound project still resolves. The LONGEST matching root wins,
 * so a nested bound project is not captured by its parent. An unbound workspace returns null and
 * must not be treated as an error by anything that is allowed to stay quiet.
 */
export function bindingForWorkspace(
  dir: string,
  env: NodeJS.ProcessEnv = process.env,
): PilotBinding | null {
  const root = canonicalRoot(dir);
  const matches = readBindings(env).filter((binding) => {
    const bound = binding.workspaceRoot;
    return root === bound || root.startsWith(`${bound}${path.sep}`);
  });
  if (matches.length === 0) return null;
  return matches.reduce((best, candidate) =>
    candidate.workspaceRoot.length > best.workspaceRoot.length ? candidate : best,
  );
}

/* -------------------------------------------------------- session-local state */

/**
 * Per-Claude-session delivery state.
 *
 * Keyed by the session id the hook receives, NOT by workspace: two fresh sessions in the same
 * directory must each receive a full initial bundle, and one session's `knownBundleHash` must
 * never suppress another session's first delivery. The session id is hashed into the filename so
 * an id is not itself written into a path.
 */
/**
 * A bounded fingerprint of one delivered bundle.
 *
 * Deliberately identity and digest ONLY. No body and no title is retained, so a later `changes`
 * call can say that an item disappeared without re-emitting content the member may no longer be
 * authorized to see. `key` is the item's stable logical identity (`kind:id`) rather than its
 * `sourceRef`, because a new knowledge revision changes provenance even for an unchanged node.
 */
export interface PilotItemFingerprint {
  readonly key: string;
  readonly kind: string;
  readonly digest: string;
}

export interface PilotSnapshot {
  readonly bundleHash: string;
  readonly contextRevision: number;
  readonly taskRole: string;
  readonly items: readonly PilotItemFingerprint[];
  readonly capturedAt: string;
}

/**
 * Per-Claude-session delivery state.
 *
 * `previous` is captured before an automatic per-prompt refresh overwrites `current`, so an
 * explicit `changes` call in the same turn still has a baseline to compare against and is not
 * erased by the refresh that prompted it.
 */
/**
 * Which server, project and device a piece of cached session state belongs to.
 *
 * Session state is keyed by Claude's session id, and a session id outlives a re-pairing or a
 * change of bound workspace. Without this stamp, state captured under an old device credential
 * or a different project could be compared against a new one and reported as a delta. It is a
 * freshness identity, never an authorisation: the server still re-resolves everything.
 */
export interface PilotStateIdentity {
  readonly origin: string;
  readonly projectId: string;
  readonly deviceId: string;
}

export interface PilotSessionState {
  readonly sessionKey: string;
  identity: PilotStateIdentity | null;
  lastBundleHash: string | null;
  startedReported: boolean;
  current: PilotSnapshot | null;
  previous: PilotSnapshot | null;
  /**
   * The context revision of the response this state was applied from — the SERVER's current
   * revision at that moment, which is not the same as `current.contextRevision` when the answer
   * was `unchanged` and `current` was carried forward.
   *
   * This is the ordering key that makes a delayed answer harmless. It only ever moves forward
   * within one binding; 0 means nothing has been applied yet.
   */
  deliveredRevision: number;
  /**
   * Epoch milliseconds of this session's last checkpoint poll. A local rate limiter for the
   * during-a-turn checkpoint, never an ordering key and never evidence of anything.
   */
  lastCheckpointAt: number;
}

/** True when cached state was captured under exactly this binding. */
export function stateIdentityMatches(
  state: PilotSessionState,
  identity: PilotStateIdentity,
): boolean {
  const stamped = state.identity;
  if (stamped === null) return false;
  return (
    stamped.origin === identity.origin &&
    stamped.projectId === identity.projectId &&
    stamped.deviceId === identity.deviceId
  );
}

export function identityOf(binding: PilotBinding): PilotStateIdentity {
  return { origin: binding.origin, projectId: binding.projectId, deviceId: binding.deviceId };
}

function sessionStateFile(sessionId: string, env: NodeJS.ProcessEnv = process.env): string {
  const digest = createHash("sha256").update(sessionId, "utf8").digest("hex").slice(0, 32);
  return path.join(pilotHome(env), "sessions", `${digest}.json`);
}

/**
 * `sessionKey` is derived from the Claude session id rather than being the id itself, so the
 * value sent to the server is opaque and carries no local identifier.
 */
export function sessionKeyFor(sessionId: string): string {
  return createHash("sha256")
    .update(`cocurrent-pilot:${sessionId}`, "utf8")
    .digest("hex")
    .slice(0, 32);
}

export function readSessionState(
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env,
): PilotSessionState {
  const file = sessionStateFile(sessionId, env);
  const fallback: PilotSessionState = {
    sessionKey: sessionKeyFor(sessionId),
    identity: null,
    lastBundleHash: null,
    startedReported: false,
    current: null,
    previous: null,
    deliveredRevision: 0,
    lastCheckpointAt: 0,
  };
  if (!fs.existsSync(file)) return fallback;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<PilotSessionState>;
    return {
      sessionKey: fallback.sessionKey,
      identity: (parsed.identity as PilotStateIdentity | undefined) ?? null,
      lastBundleHash: typeof parsed.lastBundleHash === "string" ? parsed.lastBundleHash : null,
      startedReported: parsed.startedReported === true,
      current: (parsed.current as PilotSnapshot | undefined) ?? null,
      previous: (parsed.previous as PilotSnapshot | undefined) ?? null,
      /* A state file written before this field existed reads as 0, which simply lets the next
         response apply. Absent or corrupt state must degrade to a full refresh, never to a
         refusal. */
      deliveredRevision:
        typeof parsed.deliveredRevision === "number" &&
        Number.isSafeInteger(parsed.deliveredRevision)
          ? parsed.deliveredRevision
          : 0,
      lastCheckpointAt:
        typeof parsed.lastCheckpointAt === "number" && Number.isFinite(parsed.lastCheckpointAt)
          ? parsed.lastCheckpointAt
          : 0,
    };
  } catch {
    return fallback;
  }
}

/**
 * Persist session state atomically, and never backwards.
 *
 * Two hooks can run close together, and a torn state file would silently corrupt the delta a
 * later `changes` call depends on. Write a sibling temp file and rename it, which is atomic on
 * both supported platforms.
 *
 * Atomicity alone is not enough. Each hook reads state, waits on the network and writes at the
 * end, so two overlapping hooks for ONE session resolve last-writer-wins — and the last writer
 * can be the OLDER answer. That would move the session's delivered revision, its known bundle
 * hash and its delta baseline back in time, then report a fabricated delta on the next prompt.
 * So a write whose `deliveredRevision` is behind what is already stored UNDER THE SAME BINDING
 * is refused, and the stored delivery survives.
 *
 * The guard lives here rather than in each hook because every caller routes through this
 * function; a check per caller would leave the next caller unguarded.
 *
 * A different binding is not compared at all: revisions from another project or another device
 * are a different sequence entirely, and a re-pairing legitimately lowers the number.
 *
 * Returns what was actually persisted, which is not always what was passed.
 *
 * ponytail: last-writer-wins remains possible inside the read-to-rename window, and two answers
 * at the SAME revision (a task-role change moves the hash without moving the revision) still
 * resolve by arrival order. Neither loses authorized content — the next prompt reconciles
 * against the server. Take an O_EXCL lock file only if hooks are ever observed overlapping that
 * tightly.
 */
export function writeSessionState(
  sessionId: string,
  state: PilotSessionState,
  env: NodeJS.ProcessEnv = process.env,
): PilotSessionState {
  const file = sessionStateFile(sessionId, env);
  const stored = readSessionState(sessionId, env);
  const sameBinding =
    state.identity !== null &&
    stored.identity !== null &&
    stateIdentityMatches(stored, state.identity);
  const outOfOrder = sameBinding && stored.deliveredRevision > state.deliveredRevision;
  const next: PilotSessionState = outOfOrder
    ? {
        ...stored,
        /* An event this hook really did report stays reported, whichever answer won. */
        startedReported: stored.startedReported || state.startedReported,
        /*
         * The checkpoint stamp is a local rate limiter, not delivery state. Losing it here would
         * let a refused write turn into a poll storm, so it always takes the later value.
         */
        lastCheckpointAt: Math.max(stored.lastCheckpointAt, state.lastCheckpointAt),
      }
    : { ...state, lastCheckpointAt: Math.max(stored.lastCheckpointAt, state.lastCheckpointAt) };

  ensurePrivateDir(path.dirname(file));
  const temp = `${file}.${String(process.pid)}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(next)}\n`, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(temp, file);
  return next;
}

/** Fingerprint a delivered bundle: stable identity plus a body digest, never the body. */
export function fingerprintItems(
  items: readonly { id: string; kind: string; body: string }[],
): PilotItemFingerprint[] {
  return items.map((item) => ({
    key: `${item.kind}:${item.id}`,
    kind: item.kind,
    digest: createHash("sha256").update(item.body, "utf8").digest("hex").slice(0, 16),
  }));
}

export interface PilotDelta {
  readonly added: readonly PilotItemFingerprint[];
  readonly changed: readonly PilotItemFingerprint[];
  readonly removed: readonly PilotItemFingerprint[];
  readonly roleChanged: boolean;
  readonly fromRevision: number;
  readonly toRevision: number;
}

/** Compare two snapshots by logical identity, not provenance. */
export function diffSnapshots(previous: PilotSnapshot, current: PilotSnapshot): PilotDelta {
  const before = new Map(previous.items.map((item) => [item.key, item]));
  const after = new Map(current.items.map((item) => [item.key, item]));
  const added: PilotItemFingerprint[] = [];
  const changed: PilotItemFingerprint[] = [];
  const removed: PilotItemFingerprint[] = [];
  for (const [key, item] of after) {
    const original = before.get(key);
    if (original === undefined) added.push(item);
    else if (original.digest !== item.digest) changed.push(item);
  }
  for (const [key, item] of before) if (!after.has(key)) removed.push(item);
  return {
    added,
    changed,
    removed,
    roleChanged: previous.taskRole !== current.taskRole,
    fromRevision: previous.contextRevision,
    toRevision: current.contextRevision,
  };
}
