/**
 * Project settings (docs/company-dashboard/SPEC.md D9-D11). Only the cells the matrix calls
 * configurable live here; the fixed rules are enforced by `can()` whatever a setting says.
 */

export type ConfigurableRole = "pm" | "engineer" | "viewer";

export interface ProjectSettings {
  readonly rooms: {
    readonly create: readonly ConfigurableRole[];
    readonly close: readonly ConfigurableRole[];
    readonly join: readonly ConfigurableRole[];
    /** Whether a native session (a device) may create a room for a role allowed to create. */
    readonly sessionsMayCreate: boolean;
  };
  readonly sharing: {
    readonly roles: readonly ConfigurableRole[];
    /** Whether teammate shares reach native sessions or stay in the dashboard. */
    readonly deliverToSessions: boolean;
  };
}

export const DEFAULT_PROJECT_SETTINGS: ProjectSettings = Object.freeze({
  rooms: Object.freeze({
    create: Object.freeze(["pm"] as ConfigurableRole[]),
    close: Object.freeze(["pm"] as ConfigurableRole[]),
    join: Object.freeze(["pm", "engineer"] as ConfigurableRole[]),
    sessionsMayCreate: true,
  }),
  sharing: Object.freeze({
    roles: Object.freeze(["pm", "engineer"] as ConfigurableRole[]),
    deliverToSessions: true,
  }),
});

const ROLES = new Set<ConfigurableRole>(["pm", "engineer", "viewer"]);

function roles(value: unknown, fallback: readonly ConfigurableRole[]): readonly ConfigurableRole[] {
  if (!Array.isArray(value) || !value.every((r) => ROLES.has(r as ConfigurableRole)))
    return fallback;
  return [...new Set(value as ConfigurableRole[])];
}

function flag(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

/**
 * The effective project settings: the stored object over the defaults, one key at a time. A
 * stored value of the wrong shape falls back to its default rather than to "allow".
 */
export function projectSettings(stored: unknown): ProjectSettings {
  const s = (typeof stored === "object" && stored !== null ? stored : {}) as Record<string, any>;
  const rooms = (s["rooms"] ?? {}) as Record<string, unknown>;
  const sharing = (s["sharing"] ?? {}) as Record<string, unknown>;
  const d = DEFAULT_PROJECT_SETTINGS;
  return {
    rooms: {
      create: roles(rooms["create"], d.rooms.create),
      close: roles(rooms["close"], d.rooms.close),
      join: roles(rooms["join"], d.rooms.join),
      sessionsMayCreate: flag(rooms["sessionsMayCreate"], d.rooms.sessionsMayCreate),
    },
    sharing: {
      roles: roles(sharing["roles"], d.sharing.roles),
      deliverToSessions: flag(sharing["deliverToSessions"], d.sharing.deliverToSessions),
    },
  };
}

/* --------------------------------------------- the four scopes (D10) */

export type SettingsScope = "company" | "project" | "team" | "user";

type Check = (value: unknown, path: string, problems: string[]) => void;

const roleList: Check = (v, path, problems) => {
  if (
    !Array.isArray(v) ||
    !v.every((r) => r === "pm" || r === "engineer") ||
    new Set(v).size !== v.length
  ) {
    // Viewers are read only (a fixed rule), so no list may name them.
    problems.push(`${path} must list "pm" and/or "engineer", each once`);
  }
};
const bool: Check = (v, path, problems) => {
  if (typeof v !== "boolean") problems.push(`${path} must be true or false`);
};
const oneOf =
  (...allowed: string[]): Check =>
  (v, path, problems) => {
    if (typeof v !== "string" || !allowed.includes(v))
      problems.push(`${path} must be one of ${allowed.join(", ")}`);
  };
const shape =
  (fields: Record<string, Check>): Check =>
  (v, path, problems) => {
    if (typeof v !== "object" || v === null || Array.isArray(v)) {
      problems.push(`${path} must be an object`);
      return;
    }
    for (const [key, value] of Object.entries(v)) {
      const check = fields[key];
      if (check === undefined) problems.push(`${path}.${key} is not a setting`);
      else check(value, `${path}.${key}`, problems);
    }
  };

const PROJECT_SCHEMA = shape({
  rooms: shape({ create: roleList, close: roleList, join: roleList, sessionsMayCreate: bool }),
  sharing: shape({ roles: roleList, deliverToSessions: bool }),
});

/** Closed schemas: every key optional, no other key accepted. */
const SCHEMAS: Record<SettingsScope, Check> = {
  project: PROJECT_SCHEMA,
  company: shape({ projectDefaults: PROJECT_SCHEMA }),
  team: shape({ sharing: shape({ defaultAudience: oneOf("project", "team") }) }),
  user: shape({ theme: oneOf("system", "light", "dark") }),
};

export function settingsProblems(scope: SettingsScope, value: unknown): string[] {
  const problems: string[] = [];
  SCHEMAS[scope](value, "settings", problems);
  return problems;
}

type Json = Record<string, unknown>;
const asObject = (v: unknown): Json =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : {};

function merge(base: Json, over: Json): Json {
  const out: Json = { ...base };
  for (const [key, value] of Object.entries(over)) {
    const inner = asObject(value);
    out[key] =
      Object.keys(inner).length > 0 && !Array.isArray(value)
        ? merge(asObject(base[key]), inner)
        : value;
  }
  return out;
}

/** A project's settings: its own over its company's `projectDefaults` over the fixed defaults. */
export function effectiveProjectSettings(
  companyStored: unknown,
  projectStored: unknown,
): ProjectSettings {
  return projectSettings(
    merge(asObject(asObject(companyStored).projectDefaults), asObject(projectStored)),
  );
}

/** What a scope's settings amount to after its defaults. */
export function effectiveSettings(
  scope: SettingsScope,
  stored: unknown,
  companyStored?: unknown,
): unknown {
  const s = asObject(stored);
  switch (scope) {
    case "project":
      return effectiveProjectSettings(companyStored, s);
    case "company":
      return { projectDefaults: projectSettings(asObject(s.projectDefaults)) };
    case "team":
      return { sharing: { defaultAudience: asObject(s.sharing).defaultAudience ?? "project" } };
    case "user":
      return { theme: s.theme ?? "system" };
  }
}
