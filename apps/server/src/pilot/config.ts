import { isAbsolute } from "node:path";
import { isIP } from "node:net";
import type { PilotConfig } from "./auth.js";

/**
 * Pilot configuration, from the environment only. The pilot surface is OFF
 * unless explicitly enabled, so an existing deployment gains no new routes by
 * upgrading the binary alone.
 */
export interface LoadedPilotConfig {
  readonly config: PilotConfig;
  /**
   * Fastify's `trustProxy`, deliberately kept OUT of `PilotConfig`: it is a
   * server construction option, not a per-request rule, and no route handler
   * should be able to consult it.
   *
   * `false` means every `X-Forwarded-*` header is ignored, which is the only
   * safe default for a directly-reachable process. Otherwise it is the exact
   * set of proxy addresses or CIDR blocks whose forwarded headers are believed
   * — an address, never a hop count and never a name, so the trusted peer is
   * pinned rather than inferred from however many hops happen to be in front.
   */
  readonly trustProxy: string[] | false;
  readonly problems: readonly string[];
}

function intFromEnv(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * An allowed browser origin is a BARE origin: scheme, host, optional port, and
 * nothing else. The comparison in `assertBrowserOrigin` is a string equality
 * against the browser's `Origin` header, which is always canonical, so anything
 * that would not compare equal is rejected here with the exact spelling to use
 * rather than silently never matching.
 */
function originProblem(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return `${raw} is not a valid URL`;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return `${raw} is not http or https`;
  if (url.username !== "" || url.password !== "") return `${raw} embeds credentials`;
  const canonical = `${url.protocol}//${url.host}`;
  if (canonical !== raw) return `${raw} is not a bare origin; write it as ${canonical}`;
  return null;
}

/** A literal address or CIDR block. Never a name: a name is not an identity here. */
function trustEntryProblem(entry: string): string | null {
  const slash = entry.indexOf("/");
  if (slash === -1) {
    return isIP(entry) === 0 ? `${entry} is not an IP address` : null;
  }
  const address = entry.slice(0, slash);
  const prefix = entry.slice(slash + 1);
  const version = isIP(address);
  if (version === 0) return `${entry} does not start with an IP address`;
  if (!/^\d{1,3}$/.test(prefix)) return `${entry} has no numeric prefix length`;
  const bits = Number(prefix);
  const max = version === 4 ? 32 : 128;
  if (bits > max) return `${entry} has a prefix length above /${String(max)}`;
  return null;
}

/**
 * Parse `COCURRENT_PILOT_TRUST_PROXY`: a comma-separated list of proxy
 * addresses or CIDR blocks, and nothing else.
 *
 * `true` is deliberately not a spelling. It would make `X-Forwarded-For` — and
 * therefore `req.ip`, which is the rate-limit bucket key — settable by any
 * client that can reach the process, so a login throttle could be escaped by
 * changing one header. A hop count is not a spelling either: it says how far to
 * look, not who is allowed to speak, and it silently keeps trusting whatever
 * ends up in that position later.
 */
function loadTrustProxy(env: NodeJS.ProcessEnv, problems: string[]): string[] | false {
  const raw = (env.COCURRENT_PILOT_TRUST_PROXY ?? "").trim();
  if (raw === "") return false;

  const entries = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
  const bad = entries
    .map(trustEntryProblem)
    .filter((problem): problem is string => problem !== null);
  if (entries.length === 0 || bad.length > 0) {
    problems.push(
      "COCURRENT_PILOT_TRUST_PROXY must be a comma-separated list of proxy IP addresses or " +
        `CIDR blocks: ${bad.length > 0 ? bad.join("; ") : "the list is empty"}`,
    );
    return false;
  }
  return entries;
}

export function loadPilotConfig(env: NodeJS.ProcessEnv = process.env): LoadedPilotConfig {
  const problems: string[] = [];
  const enabled = env.COCURRENT_PILOT_ENABLED === "1";

  const dataDir = env.COCURRENT_PILOT_DATA_DIR ?? "";
  if (enabled && !isAbsolute(dataDir)) {
    // An explicit absolute private path, so uploaded bytes can never land in a
    // source worktree by accident.
    problems.push("COCURRENT_PILOT_DATA_DIR must be an absolute path when the pilot is enabled");
  }

  const webDirRaw = env.COCURRENT_PILOT_WEB_DIR ?? "";
  if (webDirRaw !== "" && !isAbsolute(webDirRaw)) {
    problems.push("COCURRENT_PILOT_WEB_DIR must be an absolute path");
  }

  const origins = (env.COCURRENT_PILOT_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((o) => o.trim())
    .filter((o) => o !== "");
  for (const origin of origins) {
    const problem = originProblem(origin);
    if (problem !== null) problems.push(`COCURRENT_PILOT_ALLOWED_ORIGINS: ${problem}`);
  }

  const trustProxy = loadTrustProxy(env, problems);
  /*
   * Behind a proxy the cookie must be marked Secure even though the hop the
   * process itself sees is plain HTTP. Requiring the flag explicitly means a
   * missing `X-Forwarded-Proto` cannot quietly issue a cookie that a browser
   * would then send over http.
   */
  if (trustProxy !== false && env.COCURRENT_PILOT_SECURE_COOKIES !== "1") {
    problems.push(
      "COCURRENT_PILOT_SECURE_COOKIES=1 is required when COCURRENT_PILOT_TRUST_PROXY is set: " +
        "a proxied deployment terminates TLS at the proxy",
    );
  }
  if (trustProxy !== false && origins.length === 0) {
    problems.push(
      "COCURRENT_PILOT_ALLOWED_ORIGINS is required when COCURRENT_PILOT_TRUST_PROXY is set: " +
        "behind a proxy the Host header is forwarded input, not the service's own identity",
    );
  }

  return {
    config: {
      enabled,
      dataDir,
      webDir: webDirRaw === "" ? null : webDirRaw,
      secureCookies: env.COCURRENT_PILOT_SECURE_COOKIES === "1",
      allowedOrigins: origins,
      sessionTtlHours: intFromEnv(env, "COCURRENT_PILOT_SESSION_TTL_HOURS", 12),
    },
    trustProxy,
    problems,
  };
}
