import type { Device, ProjectMember } from "./types.js";

/** A device last used longer ago than this is stale. */
export const STALE_AFTER_DAYS = 30;
/** An owner holding this many live devices in one project has many. */
export const MANY_DEVICES = 3;

export type DeviceLabel = "never_used" | "stale" | "owner_removed" | "many_devices";

const DAY_MS = 86_400_000;

/**
 * Hygiene labels for the live devices of `projectId`, given its current members. Revoked devices
 * and other projects' devices are left out; the rest keep their order. `now` is passed in so the
 * clock can be fixed.
 */
export function labelDevices(
  projectId: string,
  devices: readonly Device[],
  members: readonly ProjectMember[],
  now: Date,
): { device: Device; labels: DeviceLabel[] }[] {
  const live = devices.filter((d) => d.projectId === projectId && d.revokedAt === null);
  const current = new Set(members.map((m) => m.userId));
  const held = new Map<string, number>();
  for (const d of live) held.set(d.userId, (held.get(d.userId) ?? 0) + 1);
  const staleBefore = now.getTime() - STALE_AFTER_DAYS * DAY_MS;
  return live.map((device) => {
    const labels: DeviceLabel[] = [];
    if (device.lastSeenAt === null) labels.push("never_used");
    else if (Date.parse(device.lastSeenAt) < staleBefore) labels.push("stale");
    if (!current.has(device.userId)) labels.push("owner_removed");
    if ((held.get(device.userId) ?? 0) >= MANY_DEVICES) labels.push("many_devices");
    return { device, labels };
  });
}
