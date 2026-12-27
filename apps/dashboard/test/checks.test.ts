import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, test, vi } from "vitest";
import { ApiError } from "../src/api.js";
import {
  CheckDetail,
  Checks,
  limitsInWords,
  StartingCommit,
  whyUnchecked,
} from "../src/pages/Checks.js";
import { Room } from "../src/pages/Room.js";
import { matchRoute, pathOf } from "../src/router.js";
import type { CheckState, CheckView, RoomChecksView } from "../src/types.js";
import { problem } from "../src/ui/States.js";
import { useApi } from "../src/useApi.js";

vi.mock("../src/useApi.js", async (original) => ({
  ...(await original<typeof import("../src/useApi.js")>()),
  useApi: vi.fn(),
}));
vi.mock("../src/session.js", async (original) => ({
  ...(await original<typeof import("../src/session.js")>()),
  useProject: () => ({ id: "p", role: "pm", isApprover: false }),
}));
afterEach(() => vi.mocked(useApi).mockReset());

const html = (el: ReactElement) => renderToStaticMarkup(el);
const ready = (data: unknown) =>
  ({ state: "ready", data, at: 0, current: true, reload: () => undefined }) as never;

const view = (over: Partial<CheckView> = {}): CheckView => ({
  state: "not_approved",
  approver: "Priya",
  youApprove: false,
  canApprove: false,
  note: null,
  approval: null,
  check: {
    digest: "d".repeat(64),
    profileId: "profile.a",
    image: "node@sha256:abc",
    baselineRef: "refs/heads/main",
    commands: [
      {
        checkId: "check.email",
        command: "/usr/local/bin/node /checks/run.mjs",
        covers: [
          { id: "ac.email", title: "Email is returned", requirements: ["Update email"] },
          { id: "ac.gone", title: null, requirements: [] },
        ],
      },
    ],
    limits: { timeoutMs: 10000 },
    files: [
      { path: "run.mjs", sha256: "a".repeat(64), size: 12, text: "<b>x</b>", note: null },
      { path: "key.mjs", sha256: "b".repeat(64), size: 40, text: null, note: "credential" },
    ],
    problems: [],
    waiting: null,
  },
  ...over,
});
const detail = (over: Partial<CheckView> = {}) =>
  html(createElement(CheckDetail, { view: view(over), onApprove: () => undefined }));

const say = (reason: string) => problem(new ApiError("CONFLICT", "m", 409, [reason]));

describe("the Checks page", () => {
  test("says where the check stands, in words, and who can move it on", () => {
    expect(detail({ state: "not_configured", check: null })).toContain(
      "The person who runs the server adds one",
    );
    expect(detail()).toContain("Configured, not approved");
    expect(detail()).toContain("The approver, \u2068Priya\u2069, approves it");
    expect(detail({ approver: null })).toContain("A company admin appoints an approver");
    const by = { by: "Priya", at: "2026-12-01T00:00:00Z" };
    expect(detail({ state: "approved", approval: by })).toContain("Approved by <bdi>Priya</bdi>");
    const changed = detail({ state: "changed", approval: by });
    expect(changed).toContain("Changed since it was approved");
    expect(changed).toContain("The last approval was by");
  });

  test("tells the approver to read it and approve it, not who approves it elsewhere", () => {
    const mine = detail({ youApprove: true, canApprove: true });
    expect(mine).toContain("Read the check below, then approve it.");
    expect(mine).not.toContain("approves it on the Checks page");
    const by = { by: "Priya", at: "2026-12-01T00:00:00Z" };
    expect(detail({ youApprove: true, state: "changed", approval: by })).toContain(
      "Read the check below, then approve it again.",
    );
    const check = { ...view().check!, problems: ["x"] };
    expect(detail({ youApprove: true, check })).toContain("until what is listed below");
  });

  test("a note is shown and changes neither the state nor what it says", () => {
    const approval = { by: "Priya", at: "2026-12-01T00:00:00Z" };
    const page = detail({ state: "approved", approval, note: "the checks file was not taken" });
    expect(page).toContain("the checks file was not taken.");
    expect(page).toContain("Rooms opened from now on are checked with it.");
    expect(page).not.toContain("can't run");
  });

  test("says the limits in words, and leaves none out", () => {
    const demo = {
      platform: "linux/arm64",
      timeoutMs: 10000,
      maxOutputBytes: 65536,
      memoryBytes: 268435456,
      cpus: 1,
      pids: 64,
      tmpfsBytes: 16777216,
      network: "none",
      user: "1000:1000",
      readOnlyRootfs: "true",
      candidateMount: "read-only",
      trustedMount: "read-only",
      capDrop: "ALL",
      noNewPrivileges: "true",
    };
    expect(limitsInWords(demo)).toBe(
      "10 seconds; 256 MB memory; 1 processor; 64 processes; 16 MB scratch space; 64 KB of output; no network; everything else read-only, as an unprivileged user; Linux on ARM",
    );
    expect(limitsInWords({ ...demo, timeoutMs: 1500, memoryBytes: 10_000_000 })).toMatch(
      /^1500 milliseconds; 10000000 bytes memory;/,
    );
    // A restriction the profile does not state is not claimed; what is written is shown.
    const open = limitsInWords({ ...demo, readOnlyRootfs: "false", network: "host", more: 3 });
    expect(open).not.toContain("everything else read-only");
    expect(open).not.toContain("no network");
    for (const part of ["readOnlyRootfs false", "network host", "more 3"]) {
      expect(open).toContain(part);
    }
  });

  test("only an approved check is green, and only someone who may approve gets the button", () => {
    const states: CheckState[] = ["not_configured", "not_approved", "approved", "changed"];
    expect(states.filter((state) => detail({ state }).includes('fill="#9fdb52"'))).toEqual([
      "approved",
    ]);
    expect(detail()).not.toContain("Approve this check");
    expect(detail({ canApprove: true })).toContain("Approve this check");
  });

  test("shows what is covered, marks an unknown id, and shows file text as text", () => {
    const page = detail();
    expect(page).toContain("<bdi>Update email</bdi>");
    expect(page).toContain("Not in the approved context");
    expect(page).toContain("ac.gone");
    expect(page).toContain("&lt;b&gt;x&lt;/b&gt;");
    expect(page).not.toContain("<b>x</b>");
    // A scrolling region the keyboard reaches, with a name a screen reader says.
    expect(page).toContain(
      'role="region" tabindex="0" aria-label="Contents of \u2068run.mjs\u2069"',
    );
    expect(page).toContain("Not shown: it holds what looks like a credential.");
  });

  test("a silent checks service is its own state, never a missing check", () => {
    const page = detail({ state: "unreachable", check: null });
    expect(page).toContain("Checks service not reachable");
    expect(page).toContain("The person who runs the server starts it again");
    expect(page).not.toContain("No check is configured");
    expect(page).not.toContain("is configured with a check");
    expect(say("CHECKS_UNREACHABLE")).toContain("isn't reachable");
  });

  test("says why a run waits", () => {
    const check = { ...view().check!, waiting: "the check is waiting for free space" };
    expect(detail({ check })).toContain("the check is waiting for free space.");
  });

  test("says why a check cannot be approved", () => {
    const check = { ...view().check!, problems: ["run.mjs no longer matches its recorded hash"] };
    expect(detail({ check })).toContain("<li>run.mjs no longer matches its recorded hash</li>");
    expect(detail({ check })).toContain("It can&#x27;t be approved as it is");
    const approved = detail({ check, state: "approved", approval: { by: "P", at: "2026-12-01" } });
    expect(approved).toContain("nothing can be checked until");
  });

  test("an approved check whose files moved is never green, and unshown files are said first", () => {
    const check = { ...view().check!, problems: ["run.mjs no longer matches its recorded hash"] };
    const stuck = detail({ check, state: "approved", approval: { by: "P", at: "2026-12-01" } });
    expect(stuck).toContain("Approved, but it can&#x27;t run");
    expect(stuck).not.toContain('fill="#9fdb52"');
    expect(stuck).not.toContain("are checked with it");
    const unseen = {
      ...view().check!,
      files: [
        {
          path: "big.mjs",
          sha256: "a".repeat(64),
          size: 9,
          text: null,
          note: "too_large" as const,
        },
        { path: "blob.bin", sha256: "b".repeat(64), size: 9, text: null, note: "binary" as const },
      ],
    };
    const page = detail({ check: unseen, youApprove: true, canApprove: true });
    const said = "2 files can&#x27;t be shown here: <bdi>big.mjs, blob.bin</bdi>.";
    expect(page).toContain(`${said} You approve them by name and hash.`);
    expect(page.indexOf("by name and hash")).toBeLessThan(
      page.indexOf("Approve this check</button>"),
    );
    // Once approved, run or not, it says what happened and asks nothing.
    for (const problems of [[], ["a file changed"]]) {
      const after = detail({ state: "approved", check: { ...unseen, problems } });
      expect(after).toContain(`${said} They were approved by name and hash.`);
    }
    const one = { ...unseen, files: unseen.files.slice(1) };
    expect(detail({ check: one })).toContain("You approve it by name and hash.");
    expect(detail({ state: "approved", check: one })).toContain(
      "It was approved by name and hash.",
    );
  });

  test("loading and failing are states of their own", () => {
    vi.mocked(useApi).mockReturnValue({ state: "loading", reload: () => undefined } as never);
    expect(html(createElement(Checks, { projectId: "p" }))).toContain('role="status"');
    vi.mocked(useApi).mockReturnValue({
      state: "error",
      error: new ApiError("NETWORK", "", 0),
      reload: () => undefined,
    } as never);
    expect(html(createElement(Checks, { projectId: "p" }))).toContain('role="alert"');
  });

  test("has its own address", () => {
    expect(matchRoute("/p/1/checks")).toEqual({ name: "checks", projectId: "1" });
    expect(pathOf({ name: "checks", projectId: "1" })).toBe("/p/1/checks");
  });

  test("its refusals are not told as a proposal's", () => {
    for (const reason of [
      "CHECKS_NOT_CONFIGURED",
      "CHECK_NOT_APPROVED",
      "COMMIT_NOT_ON_BRANCH",
      "ROOM_PINNED",
      "ROOM_CLOSED",
    ]) {
      expect(say(reason), reason).not.toContain("m.");
      expect(say(reason), reason).not.toContain("proposal");
    }
  });
});

describe("the starting commit", () => {
  const commits = [
    { commit: "1".repeat(40), subject: "newest", at: "2026-12-02T00:00:00Z" },
    { commit: "2".repeat(40), subject: "older", at: "2026-12-01T00:00:00Z" },
  ];
  const choice = (state: CheckState, list = commits) => {
    vi.mocked(useApi).mockImplementation((path) =>
      ready(path?.endsWith("/commits") === true ? { commits: list } : view({ state })),
    );
    return html(
      createElement(StartingCommit, { projectId: "p", chosen: undefined, onChange: () => {} }),
    );
  };

  test("an approved check offers the branch's commits, the newest chosen, under a label", () => {
    const page = choice("approved");
    expect(page).toContain('<label for="start-commit">Check the work against commit</label>');
    expect(page).toMatch(/<option value="1{40}" selected="">11111111 \u2068newest\u2069/);
    expect(page).toContain("\u2068older\u2069");
  });

  test("without one it says the room opens unchecked, why, and who can change that", () => {
    for (const state of ["not_configured", "not_approved", "changed"] as const) {
      const page = choice(state);
      expect(page, state).toContain("No checks:");
      expect(page, state).not.toContain("<select");
      expect(page, state).toContain(whyUnchecked(state, "Priya").replaceAll("'", "&#x27;"));
    }
    expect(choice("approved", [])).toContain("The baseline branch couldn&#x27;t be read");
  });
});

describe("what a room is checked against", () => {
  const room = (checks: RoomChecksView, state = "open", verdict = "setup_required", more = {}) => {
    vi.mocked(useApi).mockReturnValue(
      ready({
        room: {
          id: "r",
          title: "Checkout",
          state,
          specRevision: 1,
          createdAt: "2026-11-20",
          pinned: checks.pinned !== null,
        },
        participants: [],
        plan: [],
        handoffs: [],
        verification: { state: verdict, reasons: [], candidate: null, ...more },
        checks,
      }),
    );
    return html(createElement(Room, { projectId: "p", roomId: "r" }));
  };
  const unpinned: RoomChecksView = {
    state: "approved",
    approver: "Priya",
    canPin: true,
    pinned: null,
  };

  test("while the checks service is silent no verdict is confirmed, and a failure stays one", () => {
    const silent: RoomChecksView = { ...unpinned, state: "unreachable" };
    for (const verdict of ["pending", "setup_required", "stale", "awaiting_participants"]) {
      expect(room(silent, "open", verdict), verdict).toContain("Checks service not reachable");
    }
    expect(room(silent, "open", "complete_failed")).toContain("Checks failed");
    expect(room(unpinned, "open", "pending")).not.toContain("Checks service not reachable");
    const gone: NonNullable<RoomChecksView["pinned"]> = {
      baseCommit: "3".repeat(40),
      subject: null,
      committedAt: null,
      check: {
        digest: "d".repeat(64),
        commands: ["node run.mjs"],
        approvedBy: null,
        approvedAt: "2026-12-01T00:00:00Z",
        configured: false,
      },
    };
    expect(room({ ...silent, pinned: gone })).not.toContain("no longer configured");
    expect(room({ ...unpinned, pinned: gone })).toContain("no longer configured");
  });

  test("while the checks service is silent nothing is said to be running or current", () => {
    const at = "2026-12-01T00:00:00Z";
    const lines = {
      check: { state: "running", since: at },
      lastCheck: { status: "passed", at, current: true, covers: [], newer: [] },
    };
    expect(room(unpinned, "open", "pending", lines)).toContain("being checked now");
    const silent = room({ ...unpinned, state: "unreachable" }, "open", "pending", lines);
    expect(silent).not.toContain("being checked");
    expect(silent).not.toContain("as it is now");
  });

  test("a room without checks offers to set them up only to someone who may, once approved", () => {
    expect(room(unpinned)).toContain(">Set up checks</button>");
    expect(room({ ...unpinned, canPin: false })).not.toContain(">Set up checks</button>");
    const waiting = room({ ...unpinned, state: "not_approved" });
    expect(waiting).not.toContain(">Set up checks</button>");
    expect(waiting).toContain("isn&#x27;t approved yet");
    expect(room({ ...unpinned, canPin: false }, "closed")).toContain("closed without checks");
  });

  test("a room with checks names the commit, its subject as isolated text, and the approval", () => {
    const pinned: NonNullable<RoomChecksView["pinned"]> = {
      baseCommit: "3".repeat(40),
      subject: "<i>subject</i>",
      committedAt: "2026-12-01T00:00:00Z",
      check: {
        digest: "d".repeat(64),
        commands: ["node run.mjs"],
        approvedBy: "Priya",
        approvedAt: "2026-12-01T00:00:00Z",
        configured: true,
      },
    };
    const page = room({ ...unpinned, canPin: false, pinned });
    expect(page).toContain("3".repeat(40));
    expect(page).toContain("<bdi>&lt;i&gt;subject&lt;/i&gt;</bdi>");
    expect(page).toContain("node run.mjs");
    expect(page).toContain("by <bdi>Priya</bdi>");
    expect(page).not.toContain("no longer configured");
    const gone = { ...pinned, subject: null, check: { ...pinned.check!, configured: false } };
    expect(room({ ...unpinned, pinned: gone })).toContain("no longer configured");
  });
});
