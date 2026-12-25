import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test, vi } from "vitest";
import { STALE_AFTER_DAYS, labelDevices } from "../src/devices.js";
import { DeviceTable, finishRevoke } from "../src/pages/Devices.js";
import type { Device, ProjectMember } from "../src/types.js";

const NOW = new Date("2026-11-26T12:00:00.000Z");
const DAY = 86_400_000;
const P = "6f1c2a4e-2b1d-4c1e-9a0b-0d3c1e2f4a5b";

function device(id: string, userId: string, over: Partial<Device> = {}): Device {
  return {
    id,
    name: `${id}-laptop`,
    projectId: P,
    projectName: "Billing",
    userId,
    username: userId,
    createdAt: "2026-10-01T00:00:00.000Z",
    lastSeenAt: NOW.toISOString(),
    revokedAt: null,
    ...over,
  };
}

function member(userId: string): ProjectMember {
  return {
    memberId: `m-${userId}`,
    userId,
    username: userId,
    displayName: userId,
    authority: "member",
    taskRole: "backend",
    createdAt: "2026-10-01T00:00:00.000Z",
  };
}

const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const labelsOf = (devices: Device[], members = [member("ana")]) =>
  Object.fromEntries(labelDevices(P, devices, members, NOW).map((r) => [r.device.id, r.labels]));

describe("device hygiene labels", () => {
  test("a recently used device of a current member has none", () => {
    expect(labelsOf([device("d1", "ana")])).toEqual({ d1: [] });
  });

  test("never_used: the device never authenticated", () => {
    expect(labelsOf([device("d1", "ana", { lastSeenAt: null })])).toEqual({ d1: ["never_used"] });
  });

  test(`stale: last used more than ${String(STALE_AFTER_DAYS)} days ago, not at exactly that age`, () => {
    // A literal 30, not the constant: the threshold is the product decision this test pins.
    expect(
      labelsOf([
        device("exact", "ana", { lastSeenAt: ago(30 * DAY) }),
        device("over", "ana", { lastSeenAt: ago(30 * DAY + 1) }),
      ]),
    ).toEqual({ exact: [], over: ["stale"] });
  });

  test("owner_removed: the owner is not a current member of the project", () => {
    expect(labelsOf([device("d1", "ana"), device("d2", "bo")])).toEqual({
      d1: [],
      d2: ["owner_removed"],
    });
  });

  test("many_devices: three or more live devices of one owner, counted per owner", () => {
    const two = [device("a1", "ana"), device("a2", "ana")];
    expect(labelsOf(two)).toEqual({ a1: [], a2: [] });
    const three = [...two, device("a3", "ana"), device("b1", "bo")];
    expect(labelsOf(three, [member("ana"), member("bo")])).toEqual({
      a1: ["many_devices"],
      a2: ["many_devices"],
      a3: ["many_devices"],
      b1: [],
    });
  });

  test("revoked devices are excluded, and never count toward many_devices", () => {
    const rows = labelDevices(
      P,
      [
        device("a1", "ana"),
        device("a2", "ana"),
        device("a3", "ana", { revokedAt: ago(DAY), lastSeenAt: null }),
      ],
      [member("ana")],
      NOW,
    );
    expect(rows.map((r) => [r.device.id, r.labels])).toEqual([
      ["a1", []],
      ["a2", []],
    ]);
  });

  test("another project's devices are excluded, and never count toward many_devices", () => {
    const elsewhere = device("o1", "ana", { projectId: "0a1b2c3d-1111-4222-8333-444455556666" });
    expect(labelsOf([device("a1", "ana"), device("a2", "ana"), elsewhere])).toEqual({
      a1: [],
      a2: [],
    });
  });

  test("labels combine on one device", () => {
    const devices = ["x1", "x2", "x3"].map((id) => device(id, "gone", { lastSeenAt: null }));
    expect(labelsOf(devices).x1).toEqual(["never_used", "owner_removed", "many_devices"]);
  });
});

const render = (devices: Device[], members: ProjectMember[]) =>
  renderToStaticMarkup(
    createElement(DeviceTable, {
      rows: labelDevices(P, devices, members, NOW),
      members,
      onRevoke: () => undefined,
    }),
  );

describe("the devices table", () => {
  test("is a real table with column and row headers, labels in words and named buttons", () => {
    const html = render(
      [device("d1", "ana"), device("d2", "bo", { name: "old-mac", lastSeenAt: null })],
      [{ ...member("ana"), displayName: "Ana Lima" }],
    );
    for (const col of ["Device", "Owner", "Paired", "Last used", "Needs attention"]) {
      expect(html).toContain(`<th scope="col">${col}</th>`);
    }
    expect(html).toContain('<th scope="row"><bdi>old-mac</bdi></th>');
    expect(html).toContain("<td>Ana Lima</td>");
    expect(html).toContain("<td>bo</td>"); // a removed owner falls back to the username
    expect(html).toContain(">Never used</span>");
    expect(html).toContain('<span class="tag danger">Owner removed</span>');
    expect(html).toContain('<span class="muted">None</span>');
    // A device's name is isolated: it cannot reorder the words around it.
    expect(html).toContain('aria-label="Revoke \u2068d1-laptop\u2069, Ana Lima"');
    expect(html).toContain('aria-label="Revoke \u2068old-mac\u2069, bo"');
    expect(html).not.toContain("style=");
  });

  test("says so when no live device is left", () => {
    const html = render([device("d1", "ana", { revokedAt: NOW.toISOString() })], [member("ana")]);
    expect(html).not.toContain("<table");
    expect(html).toContain("No paired devices");
  });
});

describe("finishing a revoke", () => {
  test("a revoke the server accepted says so and reloads the list", async () => {
    const setDone = vi.fn();
    const onDone = vi.fn();
    await finishRevoke(Promise.resolve({ deviceId: "d1" }), setDone, onDone);
    expect(setDone).toHaveBeenCalledWith(true);
    expect(onDone).toHaveBeenCalledOnce();
  });

  test("a failed revoke (useAction answers undefined) changes nothing", async () => {
    const setDone = vi.fn();
    const onDone = vi.fn();
    await finishRevoke(Promise.resolve(undefined), setDone, onDone);
    expect(setDone).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();
  });
});
