import { isAbsolute } from "node:path";
import type { PilotConfig } from "./auth.js";

/**
 * Pilot configuration, from the environment only. The pilot surface is OFF
 * unless explicitly enabled, so an existing deployment gains no new routes by
 * upgrading the binary alone.
 */
export interface LoadedPilotConfig {
  readonly config: PilotConfig;
  readonly problems: readonly string[];
}

function intFromEnv(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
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

  return {
    config: {
      enabled,
      dataDir,
      webDir: webDirRaw === "" ? null : webDirRaw,
      secureCookies: env.COCURRENT_PILOT_SECURE_COOKIES === "1",
      allowedOrigins: origins,
      sessionTtlHours: intFromEnv(env, "COCURRENT_PILOT_SESSION_TTL_HOURS", 12),
    },
    problems,
  };
}
