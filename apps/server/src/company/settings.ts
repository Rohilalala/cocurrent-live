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
