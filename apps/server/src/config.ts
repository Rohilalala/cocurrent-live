/**
 * Configuration comes from the environment only. Values are never logged and no
 * default database URL is invented: a missing prerequisite must surface through
 * readiness rather than silently connect somewhere unintended.
 */
export interface ServerConfig {
  readonly host: string;
  readonly port: number;
  readonly databaseUrl: string | null;
  readonly maxBodyBytes: number;
  readonly requestTimeoutMs: number;
  /** False with COCURRENT_DB_STATEMENT_NAMES=off: statements run unnamed (pool.ts). */
  readonly statementNames: boolean;
}

export interface ConfigProblem {
  readonly variable: string;
  readonly detail: string;
}

export interface LoadedConfig {
  readonly config: ServerConfig;
  /** Non-empty when a required prerequisite is absent; readiness must fail. */
  readonly problems: readonly ConfigProblem[];
}

function intFromEnv(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  problems: ConfigProblem[],
): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    problems.push({ variable: name, detail: "must be a positive integer" });
    return fallback;
  }
  return parsed;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): LoadedConfig {
  const problems: ConfigProblem[] = [];

  const databaseUrl = env.COCURRENT_DATABASE_URL ?? null;
  if (databaseUrl === null || databaseUrl === "") {
    problems.push({
      variable: "COCURRENT_DATABASE_URL",
      detail: "not set; the coordination store is required before the API is ready",
    });
  }

  // docs/SECURITY.md: the API listens on the private interface only.
  const host = env.COCURRENT_HOST ?? "127.0.0.1";
  const port = intFromEnv(env, "COCURRENT_PORT", 4310, problems);
  const maxBodyBytes = intFromEnv(env, "COCURRENT_MAX_BODY_BYTES", 1_048_576, problems);
  const requestTimeoutMs = intFromEnv(env, "COCURRENT_REQUEST_TIMEOUT_MS", 15_000, problems);
  const statementNames = env.COCURRENT_DB_STATEMENT_NAMES ?? "";
  if (!["", "on", "off"].includes(statementNames)) {
    problems.push({ variable: "COCURRENT_DB_STATEMENT_NAMES", detail: "must be on or off" });
  }

  return {
    config: {
      host,
      port,
      databaseUrl: databaseUrl === "" ? null : databaseUrl,
      maxBodyBytes,
      requestTimeoutMs,
      statementNames: statementNames !== "off",
    },
    problems,
  };
}
