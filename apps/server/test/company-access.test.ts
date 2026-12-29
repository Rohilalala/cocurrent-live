import { describe, expect, test } from "vitest";
import {
  can,
  type Access,
  type Action,
  type Actor,
  type CompanyRole,
  type ProjectRole,
} from "../src/company/access.js";
import { DEFAULT_PROJECT_SETTINGS, type ProjectSettings } from "../src/company/settings.js";

/**
 * The permission matrix of docs/company-dashboard/SPEC.md §5, asserted cell by cell. A browser
 * user, and a device acting for that same user, are checked separately: a device never gets an
 * authority change, a decision or a human-only write, whatever its owner's role.
 */

const human: Actor = { kind: "user", userId: "u", isOperator: false, sessionId: "s" };
const device: Actor = { kind: "device", userId: "u", deviceId: "d", projectId: "p" };

function access(
  actor: Actor,
  companyRole: CompanyRole | null,
  projectRole: ProjectRole | null,
  opts: { approver?: boolean; settings?: ProjectSettings } = {},
): Access {
  return {
    actor,
    organizationId: "o",
    projectId: "p",
    companyRole,
    projectRole,
    isApprover: opts.approver ?? false,
    settings: opts.settings ?? DEFAULT_PROJECT_SETTINGS,
  };
}

const ACTIONS: Action[] = [
  "project.read",
  "project.search",
  "draft.write.requirements",
  "draft.write.technical",
  "draft.submit",
  "approval.request",
  "approval.decide",
  "share.write",
  "thread.write",
  "room.create",
  "room.close",
  "room.release",
  "room.join",
  "check.output",
  "members.manage.engineers",
  "members.manage.pms",
  "approver.appoint",
  "settings.project.write",
];

function allowed(a: Access): Action[] {
  return ACTIONS.filter((action) => can(a, action));
}

describe("the permission matrix, for a signed-in person", () => {
  test("a PM reads, drafts everything, shares, talks, runs rooms, manages engineers and settings", () => {
    expect(allowed(access(human, "member", "pm"))).toEqual([
      "project.read",
      "project.search",
      "draft.write.requirements",
      "draft.write.technical",
      "draft.submit",
      "approval.request",
      "share.write",
      "thread.write",
      "room.create",
      "room.close",
      "room.release",
      "room.join",
      "check.output",
      "members.manage.engineers",
      "settings.project.write",
    ]);
  });

  test("an engineer drafts technical records but not requirements, and does not run rooms by default", () => {
    expect(allowed(access(human, "member", "engineer"))).toEqual([
      "project.read",
      "project.search",
      "draft.write.technical",
      "draft.submit",
      "approval.request",
      "share.write",
      "thread.write",
      "room.join",
      "check.output",
    ]);
  });

  test("a viewer only reads and searches", () => {
    expect(allowed(access(human, "member", "viewer"))).toEqual(["project.read", "project.search"]);
  });

  test("the approver decides; being the approver adds requirement drafting to an engineer", () => {
    const engineer = allowed(access(human, "member", "engineer", { approver: true }));
    expect(engineer).toContain("approval.decide");
    expect(engineer).toContain("draft.write.requirements");
    expect(allowed(access(human, "member", "pm", { approver: true }))).toContain("approval.decide");
  });

  test("an approver who is now a viewer or no longer a member decides nothing", () => {
    expect(can(access(human, "member", "viewer", { approver: true }), "approval.decide")).toBe(
      false,
    );
    expect(can(access(human, "admin", null, { approver: true }), "approval.decide")).toBe(false);
  });

  test("a company admin who is not a project member manages, but reads nothing", () => {
    expect(allowed(access(human, "admin", null))).toEqual([
      "members.manage.engineers",
      "members.manage.pms",
      "approver.appoint",
      "settings.project.write",
    ]);
  });

  test("a company admin who is also a project engineer adds the engineer's rights", () => {
    const both = allowed(access(human, "admin", "engineer"));
    expect(both).toContain("project.read");
    expect(both).toContain("members.manage.pms");
    expect(both).not.toContain("draft.write.requirements");
  });

  test("a company member with no project role can do nothing in the project", () => {
    expect(allowed(access(human, "member", null))).toEqual([]);
  });

  test("the operator, without company or project roles, can do nothing in a project", () => {
    const operator: Actor = { kind: "user", userId: "op", isOperator: true, sessionId: "s" };
    expect(allowed(access(operator, null, null))).toEqual([]);
  });
});

describe("the permission matrix, for a device acting for its owner", () => {
  test("a PM's device reads, drafts, requests approval, shares, creates and joins rooms", () => {
    expect(allowed(access(device, "admin", "pm", { approver: true }))).toEqual([
      "project.read",
      "project.search",
      "draft.write.requirements",
      "draft.write.technical",
      "draft.submit",
      "approval.request",
      "share.write",
      "room.create",
      "room.join",
    ]);
  });

  test("a device never decides, manages, appoints, changes settings, closes rooms or posts to threads", () => {
    const owner = access(device, "admin", "pm", { approver: true });
    for (const action of [
      "approval.decide",
      "members.manage.engineers",
      "members.manage.pms",
      "approver.appoint",
      "settings.project.write",
      "room.close",
      "room.release",
      "thread.write",
      "check.output",
    ] as Action[]) {
      expect([action, can(owner, action)]).toEqual([action, false]);
    }
  });

  test("a viewer's device only reads and searches", () => {
    expect(allowed(access(device, "member", "viewer"))).toEqual(["project.read", "project.search"]);
  });
});

describe("project settings move only the configurable cells", () => {
  test("engineers may be allowed to create rooms, and sessions may be kept from creating them", () => {
    const settings: ProjectSettings = {
      ...DEFAULT_PROJECT_SETTINGS,
      rooms: {
        ...DEFAULT_PROJECT_SETTINGS.rooms,
        create: ["pm", "engineer"],
        sessionsMayCreate: false,
      },
    };
    expect(can(access(human, "member", "engineer", { settings }), "room.create")).toBe(true);
    expect(can(access(device, "member", "pm", { settings }), "room.create")).toBe(false);
  });

  test("releasing an absent participant stays with PMs, whoever may close rooms (HD-C)", () => {
    const settings: ProjectSettings = {
      ...DEFAULT_PROJECT_SETTINGS,
      rooms: { ...DEFAULT_PROJECT_SETTINGS.rooms, close: ["pm", "engineer"] },
    };
    expect(can(access(human, "member", "engineer", { settings }), "room.close")).toBe(true);
    expect(can(access(human, "member", "engineer", { settings }), "room.release")).toBe(false);
    expect(can(access(human, "member", "pm", { settings }), "room.release")).toBe(true);
  });

  test("sharing can be limited to PMs", () => {
    const settings: ProjectSettings = {
      ...DEFAULT_PROJECT_SETTINGS,
      sharing: { ...DEFAULT_PROJECT_SETTINGS.sharing, roles: ["pm"] },
    };
    expect(can(access(human, "member", "engineer", { settings }), "share.write")).toBe(false);
    expect(can(access(human, "member", "pm", { settings }), "share.write")).toBe(true);
  });

  test("no setting lets a viewer join, create a room or share", () => {
    const settings: ProjectSettings = {
      rooms: {
        create: ["pm", "engineer", "viewer"],
        close: ["pm", "engineer", "viewer"],
        join: ["pm", "engineer", "viewer"],
        sessionsMayCreate: true,
      },
      sharing: { roles: ["pm", "engineer", "viewer"], deliverToSessions: true },
    };
    const viewer = access(human, "member", "viewer", { settings });
    for (const action of ["room.create", "room.close", "room.join", "share.write"] as Action[]) {
      expect([action, can(viewer, action)]).toEqual([action, false]);
    }
  });
});
