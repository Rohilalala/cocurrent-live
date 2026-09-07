/**
 * Pilot dashboard logic tests.
 *
 * These run without a DOM on purpose: this workspace has no jsdom and adding
 * one is a root-manifest change that belongs to Aditya 1 (a request is filed in
 * coordination/reports/aditya-2/). Everything asserted here is the logic that
 * decides what the browser is told and what it sends — the envelope, the
 * session state machine, the permission predicates, the file gate and the
 * wording rules. Rendering is checked in a real browser smoke run.
 */
import { afterEach, describe, expect, test, vi } from "vitest";
import { api, ApiError } from "../src/lib/api.js";
import * as store from "../src/lib/store.js";
import { rememberReturnPath, takeReturnPath } from "../src/pilot/return-path.js";
import { layout } from "../src/lib/graph.js";
import { checkFile } from "../src/pilot/share.js";
import { RECENCY } from "../src/pilot/activity.js";
import { reasonText } from "../src/pilot/inspector.js";
import { templateDocument } from "../src/pilot/knowledge.js";

/** A fake session store so return-path and project selection are testable. */
function fakeStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => void map.set(k, String(v)),
    removeItem: (k) => void map.delete(k),
  };
}

/** @param {number} status @param {unknown} payload */
function reply(status, payload) {
  return {
    status,
    ok: status < 400,
    json: async () => payload,
  };
}

const OK = (data) => reply(200, { ok: true, data });
const FAIL = (status, code, message, extra = {}) =>
  reply(status, { ok: false, error: { code, message, requestId: "req-1", ...extra } });

const SESSION = /** @type {import("@cocurrent/contracts").PilotSessionInfo} */ ({
  user: { id: "u1", username: "pm", displayName: "Pat M", isProductAdmin: false, createdAt: "" },
  memberships: [
    {
      projectId: "p1",
      projectName: "Checkout",
      organizationId: "o1",
      organizationName: "Acme",
      authority: "pm",
      taskRole: "backend",
    },
  ],
  sessionExpiresAt: "2026-09-08T00:00:00.000Z",
});

afterEach(() => {
  store.resetForTest();
  vi.unstubAllGlobals();
});

describe("envelope", () => {
  test("a success envelope is unwrapped to its data", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => OK(SESSION)),
    );
    await expect(api.me()).resolves.toEqual(SESSION);
  });

  test("an error envelope becomes an ApiError carrying the server's own words", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        FAIL(403, "FORBIDDEN", "PM cannot set authority.", { details: ["authority"] }),
      ),
    );
    await expect(api.patchMember("p1", "m1", { authority: "pm" })).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "PM cannot set authority.",
      requestId: "req-1",
      details: ["authority"],
      status: 403,
    });
  });

  test("an unreachable service is an error, never an empty success", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("network");
      }),
    );
    await expect(api.projects()).rejects.toBeInstanceOf(ApiError);
  });

  test("browser calls send the session cookie and never an Authorization header", async () => {
    const fetchMock = vi.fn(async () => OK(SESSION));
    vi.stubGlobal("fetch", fetchMock);
    await api.me();
    const [url, init] = /** @type {any[]} */ (fetchMock.mock.calls[0]);
    expect(url).toBe("/pilot/v1/auth/me");
    expect(init.credentials).toBe("same-origin");
    const headerNames = Object.keys(init.headers).map((k) => k.toLowerCase());
    expect(headerNames).not.toContain("authorization");
  });
});

describe("file upload request shape", () => {
  test("uploads raw bytes with the filename header, not multipart", async () => {
    const fetchMock = vi.fn(async () => OK({ id: "f1" }));
    vi.stubGlobal("fetch", fetchMock);
    const bytes = new TextEncoder().encode("hello").buffer;
    await api.uploadFile(
      "p1",
      /** @type {any} */ ({
        name: "notes.md",
        type: "text/markdown",
        arrayBuffer: async () => bytes,
      }),
    );
    const [url, init] = /** @type {any[]} */ (fetchMock.mock.calls[0]);
    expect(url).toBe("/pilot/v1/projects/p1/files");
    expect(init.headers["content-type"]).toBe("text/markdown");
    expect(init.headers["x-cocurrent-filename"]).toBe("notes.md");
    expect(init.body).toBe(bytes);
    expect(String(init.headers["content-type"])).not.toContain("multipart");
  });
});

describe("pairing", () => {
  test("preview and approve both POST only the user code", async () => {
    const fetchMock = vi.fn(async () => OK({ pairingId: "pp1" }));
    vi.stubGlobal("fetch", fetchMock);
    await api.previewPairing("ABCD-EFGH");
    await api.approvePairing("ABCD-EFGH");
    for (const [url, init] of /** @type {any[][]} */ (fetchMock.mock.calls)) {
      expect(init.method).toBe("POST");
      expect(url).not.toContain("ABCD"); // never in a URL, log or history
      expect(JSON.parse(init.body)).toEqual({ userCode: "ABCD-EFGH" });
      expect(init.body).not.toContain("pollSecret");
    }
  });

  test("an expired code surfaces the server's refusal rather than approving", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => FAIL(409, "CONFLICT", "This pairing has expired.")),
    );
    await expect(api.approvePairing("ABCD-EFGH")).rejects.toMatchObject({ code: "CONFLICT" });
  });

  test("revocation refusal is an error, not a silent success", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => FAIL(403, "FORBIDDEN", "Not your device.")),
    );
    await expect(api.revokeDevice("d9")).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

describe("session state", () => {
  test("401 from auth/me means signed out, not an error screen", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => FAIL(401, "UNAUTHENTICATED", "No session.")),
    );
    await store.refreshSession();
    expect(store.status()).toBe("anonymous");
    expect(store.user()).toBeNull();
  });

  test("a signed-in session exposes the server's memberships and selects a project", async () => {
    vi.stubGlobal("sessionStorage", fakeStorage());
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => OK(SESSION)),
    );
    await store.refreshSession();
    expect(store.status()).toBe("signed-in");
    expect(store.projectId()).toBe("p1");
    expect(store.membership()?.authority).toBe("pm");
  });

  test("a PM may publish; a plain member may not; an admin always may", async () => {
    vi.stubGlobal("sessionStorage", fakeStorage());
    store.adoptSession(SESSION);
    expect(store.canPublish()).toBe(true);

    store.resetForTest();
    store.adoptSession(
      /** @type {any} */ ({
        ...SESSION,
        memberships: [{ ...SESSION.memberships[0], authority: "member" }],
      }),
    );
    expect(store.canPublish()).toBe(false);
    expect(store.isAdmin()).toBe(false);

    store.resetForTest();
    store.adoptSession(
      /** @type {any} */ ({
        ...SESSION,
        user: { ...SESSION.user, isProductAdmin: true },
        memberships: [{ ...SESSION.memberships[0], authority: "member" }],
      }),
    );
    expect(store.canPublish()).toBe(true);
  });

  test("a server fault at auth/me is reported, never treated as signed in", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => FAIL(500, "INTERNAL", "boom")),
    );
    await expect(store.refreshSession()).rejects.toMatchObject({ code: "INTERNAL" });
    expect(store.status()).toBe("anonymous");
  });
});

describe("return path", () => {
  test("a pairing route survives the login", () => {
    vi.stubGlobal("sessionStorage", fakeStorage());
    rememberReturnPath("#/devices/pair");
    expect(takeReturnPath()).toBe("#/devices/pair");
  });

  test("it is consumed exactly once", () => {
    vi.stubGlobal("sessionStorage", fakeStorage());
    rememberReturnPath("#/activity/audit");
    takeReturnPath();
    expect(takeReturnPath()).toBeNull();
  });

  test("an off-site destination is never stored, so login cannot be an open redirect", () => {
    vi.stubGlobal("sessionStorage", fakeStorage());
    for (const hostile of [
      "#//evil.example",
      "#/https://evil.example",
      "https://evil.example",
      "#/devices/pair?x=1",
      "javascript:alert(1)",
    ]) {
      rememberReturnPath(hostile);
      expect(takeReturnPath()).toBeNull();
    }
  });
});

describe("upload gate", () => {
  test("only .txt, .md and .json are offered to the server", () => {
    expect(checkFile({ name: "a.pdf", type: "application/pdf", size: 10 }).ok).toBe(false);
    expect(checkFile({ name: "a.png", type: "image/png", size: 10 }).ok).toBe(false);
    expect(checkFile({ name: "a.md", type: "text/markdown", size: 10 }).ok).toBe(true);
    expect(checkFile({ name: "a.json", type: "application/json", size: 10 }).ok).toBe(true);
    expect(checkFile({ name: "a.txt", type: "", size: 10 }).ok).toBe(true);
  });

  test("an over-size file is refused before any byte is sent", () => {
    const check = checkFile({ name: "big.txt", type: "text/plain", size: 262_145 });
    expect(check.ok).toBe(false);
    expect(check.reason).toContain("256 KiB");
  });
});

describe("wording rules", () => {
  test("session recency never claims a process state", () => {
    const words = Object.values(RECENCY).map((r) => r.label.toLowerCase());
    for (const forbidden of ["online", "offline", "idle", "running", "alive", "exited"]) {
      for (const label of words) expect(label).not.toContain(forbidden);
    }
    expect(RECENCY.none.label).toContain("unknown");
    expect(RECENCY.ended.label).toContain("reported");
  });

  test("every frozen inclusion rule has an explanation, and no removed rule survives", () => {
    for (const rule of [
      "project_wide",
      "relationship_endpoints_included",
      "note_audience_project",
      "file_shared_project",
    ]) {
      expect(reasonText(/** @type {any} */ ({ rule }))).not.toBe(rule);
    }
    expect(reasonText(/** @type {any} */ ({ rule: "role_match", roleKey: "backend" }))).toContain(
      "backend",
    );
    // uploader_own_file was removed from the contract at 8d178be: a private
    // upload is in nobody's bundle, so the dashboard must not explain one.
    expect(reasonText(/** @type {any} */ ({ rule: "uploader_own_file" }))).toBe(
      "uploader_own_file",
    );
  });
});

describe("import template", () => {
  test("the downloadable template matches the frozen import schema", () => {
    const doc = templateDocument();
    expect(doc.schemaVersion).toBe("1");
    const ids = new Set(doc.nodes.map((n) => n.id));
    expect(ids.size).toBe(doc.nodes.length);
    for (const edge of doc.edges) {
      expect(ids.has(edge.source)).toBe(true);
      expect(ids.has(edge.target)).toBe(true);
    }
    for (const node of doc.nodes) {
      expect(["requirement", "component", "contract", "task", "decision", "document"]).toContain(
        node.kind,
      );
    }
    expect(doc.title.toLowerCase()).toContain("synthetic");
  });
});

describe("graph layout", () => {
  test("the same input always draws the same picture", () => {
    const nodes = [
      { id: "a", label: "A", level: 0 },
      { id: "b", label: "B", level: 1 },
      { id: "c", label: "C", level: 1 },
    ];
    expect([...layout(nodes)]).toEqual([...layout(nodes)]);
  });

  test("levels are laid out top to bottom and never overlap", () => {
    const boxes = layout([
      { id: "a", label: "A", level: 0 },
      { id: "b", label: "B", level: 1 },
    ]);
    const a = /** @type {{y:number,h:number}} */ (boxes.get("a"));
    const b = /** @type {{y:number,h:number}} */ (boxes.get("b"));
    expect(a.y).toBeLessThan(b.y);
    expect(a.y + a.h).toBeLessThan(b.y);
  });
});
