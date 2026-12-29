import { BlockList, isIP } from "node:net";
import { isAbsolute } from "node:path";
import type { PilotConfig } from "./auth.js";

/**
 * Pilot configuration, from the environment only. The pilot surface is OFF
 * unless explicitly enabled, so an existing deployment gains no new routes by
 * upgrading the binary alone.
 */
export interface LoadedPilotConfig {
  readonly config: PilotConfig;
  /**
   * Fastify's `trustProxy`, kept out of `PilotConfig`: it is a server construction option,
   * not a per-request rule. `false` ignores every `X-Forwarded-*` header, the only safe
   * default for a directly reachable process. Otherwise the exact proxy addresses or CIDR
   * blocks whose forwarded headers are believed: never `true`, a hop count or a name.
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
 * Where a proxy in front of the pilot can be: a sibling container or this host. Private,
 * loopback and link-local IPv4; unique-local, link-local and loopback IPv6.
 */
const PROXY_RANGES: readonly (readonly [string, number])[] = [
  ["10.0.0.0", 8],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["fc00::", 7],
  ["fe80::", 10],
  ["::1", 128],
];

/**
 * A literal address or CIDR block, never a name (a name is not an identity here), at least /8
 * (IPv4) or /32 (IPv6) long and wholly inside PROXY_RANGES. Anything broader lets strangers
 * choose their own rate-limit bucket.
 */
function trustEntryProblem(entry: string): string | null {
  // isIP accepts zone ids that Fastify's proxy-addr refuses (`%eth0.100`); a proxy needs none.
  if (entry.includes("%")) return `${entry} has an IPv6 zone id`;
  const slash = entry.indexOf("/");
  const address = slash === -1 ? entry : entry.slice(0, slash);
  const version = isIP(address);
  if (version === 0) return `${entry} does not start with an IP address`;
  const max = version === 4 ? 32 : 128;
  const prefix = slash === -1 ? String(max) : entry.slice(slash + 1);
  if (!/^\d{1,3}$/.test(prefix)) return `${entry} has no numeric prefix length`;
  const bits = Number(prefix);
  if (bits > max) return `${entry} has a prefix length above /${String(max)}`;
  if (bits < (version === 4 ? 8 : 32)) return `${entry} is broader than /8 (IPv4) or /32 (IPv6)`;
  const family = version === 4 ? "ipv4" : "ipv6";
  const inside = PROXY_RANGES.some(([network, length]) => {
    if (isIP(network) !== version || bits < length) return false;
    const range = new BlockList();
    range.addSubnet(network, length, family);
    return range.check(address, family);
  });
  return inside ? null : `${entry} is not in a private, loopback or link-local range`;
}

/**
 * `COCURRENT_PILOT_TRUST_PROXY`: comma-separated proxy addresses or CIDR blocks (ported from
 * PR #4). `req.ip` is the rate-limit bucket key, so behind a proxy that is not trusted every
 * caller shares the proxy's bucket and one attacker locks everyone out; trusting `true` would
 * let any client choose its own bucket with one header. Neither spelling is accepted.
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

  // Refused rather than defaulted: a mistyped limit must not silently become 5 GiB.
  const rawStorage = (env.COCURRENT_COMPANY_STORAGE_BYTES ?? "").trim();
  if (rawStorage !== "" && !/^[1-9]\d{0,15}$/.test(rawStorage)) {
    problems.push("COCURRENT_COMPANY_STORAGE_BYTES must be a whole number of bytes above 0");
  }

  const origins = (env.COCURRENT_PILOT_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((o) => o.trim())
    .filter((o) => o !== "");

  return {
    config: {
      enabled,
      dataDir,
      webDir: webDirRaw === "" ? null : webDirRaw,
      secureCookies: env.COCURRENT_PILOT_SECURE_COOKIES === "1",
      allowedOrigins: origins,
      sessionTtlHours: intFromEnv(env, "COCURRENT_PILOT_SESSION_TTL_HOURS", 12),
      ...(rawStorage === "" ? {} : { companyStorageBytes: Number(rawStorage) }),
    },
    trustProxy: loadTrustProxy(env, problems),
    problems,
  };
}
