/**
 * Typed client for the frozen `/pilot/v1` surface.
 *
 * Contract: docs/demo-platform/API-CONTRACT.md, types
 * packages/contracts/src/pilot.ts (frozen at a97ac74). This module restates no
 * semantics: it moves the envelope in and out and nothing else.
 *
 * Two credentials exist in the system and only ONE of them belongs here. The
 * browser uses the `cocurrent_pilot_session` cookie, which is HttpOnly and
 * therefore unreadable from this file by construction. Device bearer
 * credentials belong to the local connector; this module never sends, receives,
 * stores or renders one.
 */

/** Same-origin base. The dashboard is served by the service that owns /pilot. */
const BASE = "/pilot/v1";

/** An error the server actually returned, in its own vocabulary. */
export class ApiError extends Error {
  /**
   * @param {import("@cocurrent/contracts").PilotErrorCode|"NETWORK"|"ENDPOINT_UNAVAILABLE"} code
   * @param {string} message
   * @param {{requestId?:string, details?:readonly string[], status?:number}} [extra]
   */
  constructor(code, message, extra) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.requestId = extra?.requestId ?? null;
    this.details = extra?.details ?? [];
    this.status = extra?.status ?? 0;
  }
}

/** @param {Response} res */
async function unwrap(res) {
  /** @type {any} */
  let payload = null;
  try {
    payload = await res.json();
  } catch {
    throw new ApiError(
      "NETWORK",
      `The server sent a response this client could not read (HTTP ${res.status}).`,
      {
        status: res.status,
      },
    );
  }
  if (payload && payload.ok === true) return payload.data;
  if (payload && payload.ok === false && payload.error) {
    throw new ApiError(payload.error.code, payload.error.message, {
      requestId: payload.error.requestId,
      details: payload.error.details,
      status: res.status,
    });
  }
  // A 404 that is not a pilot envelope did not come from the pilot surface at
  // all: this route is not answering on this server. That is a different fact
  // from the contract's NOT_FOUND, which means "no such resource visible to
  // you", and conflating the two would tell a user they lack access when the
  // endpoint is simply not there.
  //
  // The response cannot say WHY. An unbuilt feature, a surface left disabled
  // and a path routed elsewhere are indistinguishable from here, so the code
  // and the message claim only what is observable.
  if (res.status === 404 && payload && typeof payload === "object" && "statusCode" in payload) {
    throw new ApiError("ENDPOINT_UNAVAILABLE", "This endpoint is unavailable on this server.", {
      status: 404,
    });
  }
  throw new ApiError(
    "NETWORK",
    `The server sent an envelope this client does not recognise (HTTP ${res.status}).`,
    {
      status: res.status,
    },
  );
}

/**
 * @param {string} method
 * @param {string} path
 * @param {{body?:unknown, bytes?:ArrayBuffer, headers?:Record<string,string>}} [opts]
 */
async function request(method, path, opts) {
  /** @type {RequestInit} */
  const init = {
    method,
    // The session cookie is the only browser credential. Never a bearer token.
    credentials: "same-origin",
    headers: { accept: "application/json", ...opts?.headers },
  };
  if (opts?.bytes !== undefined) init.body = opts.bytes;
  else if (opts?.body !== undefined) {
    init.body = JSON.stringify(opts.body);
    init.headers = { ...init.headers, "content-type": "application/json" };
  }
  let res;
  try {
    res = await fetch(BASE + path, init);
  } catch {
    throw new ApiError("NETWORK", "The dashboard could not reach the Cocurrent service.", {});
  }
  return unwrap(res);
}

const get = (path) => request("GET", path);
const post = (path, body) => request("POST", path, body === undefined ? {} : { body });
const patch = (path, body) => request("PATCH", path, { body });

/** @param {string} s */
const seg = (s) => encodeURIComponent(String(s));

export const api = {
  /* auth ---------------------------------------------------------------- */
  /** @returns {Promise<import("@cocurrent/contracts").PilotSessionInfo>} */
  me: () => get("/auth/me"),
  /** @returns {Promise<import("@cocurrent/contracts").PilotSessionInfo>} */
  login: (username, password) => post("/auth/login", { username, password }),
  logout: () => post("/auth/logout"),

  /* administration ------------------------------------------------------ */
  /** @returns {Promise<readonly import("@cocurrent/contracts").PilotUser[]>} */
  users: () => get("/users"),
  /** @param {import("@cocurrent/contracts").PilotCreateUserRequest} body */
  createUser: (body) => post("/users", body),
  /** @returns {Promise<readonly import("@cocurrent/contracts").PilotOrganization[]>} */
  organizations: () => get("/organizations"),
  createOrganization: (name) => post("/organizations", { name }),
  /** @returns {Promise<readonly import("@cocurrent/contracts").PilotProject[]>} */
  projects: () => get("/projects"),
  createProject: (organizationId, name) => post("/projects", { organizationId, name }),

  /* project membership -------------------------------------------------- */
  /** @returns {Promise<readonly import("@cocurrent/contracts").PilotMember[]>} */
  members: (projectId) => get(`/projects/${seg(projectId)}/members`),
  /** @param {import("@cocurrent/contracts").PilotCreateMemberRequest} body */
  addMember: (projectId, body) => post(`/projects/${seg(projectId)}/members`, body),
  /** @param {import("@cocurrent/contracts").PilotPatchMemberRequest} body */
  patchMember: (projectId, memberId, body) =>
    patch(`/projects/${seg(projectId)}/members/${seg(memberId)}`, body),
  /** @returns {Promise<import("@cocurrent/contracts").PilotHierarchy>} */
  hierarchy: (projectId) => get(`/projects/${seg(projectId)}/hierarchy`),

  /* knowledge ----------------------------------------------------------- */
  /** @returns {Promise<import("@cocurrent/contracts").PilotKnowledgeView>} */
  knowledge: (projectId) => get(`/projects/${seg(projectId)}/knowledge`),
  /**
   * The unfiltered current document. A replacement must be authored against
   * this, never against the role-filtered read, which omits nodes the author
   * cannot see and would silently delete them.
   * @returns {Promise<import("@cocurrent/contracts").PilotKnowledgeFull>}
   */
  knowledgeFull: (projectId) => get(`/projects/${seg(projectId)}/knowledge/full`),
  /**
   * Side-effect-free validation and replacement impact, run by the server's
   * own validator so there is exactly one runtime rule set.
   * @param {import("@cocurrent/contracts").PilotKnowledgeImport} document
   * @returns {Promise<import("@cocurrent/contracts").PilotKnowledgeValidationResult>}
   */
  validateKnowledge: (projectId, document) =>
    post(`/projects/${seg(projectId)}/knowledge/validate`, { document }),
  /**
   * Replaces the project's knowledge document in full.
   * @param {number} expectedKnowledgeRevision 0 when none has ever been published
   * @param {import("@cocurrent/contracts").PilotKnowledgeImport} document
   * @returns {Promise<import("@cocurrent/contracts").PilotKnowledgeImportResult>}
   */
  importKnowledge: (projectId, expectedKnowledgeRevision, document) =>
    post(`/projects/${seg(projectId)}/knowledge/import`, { expectedKnowledgeRevision, document }),

  /* notes and files ----------------------------------------------------- */
  /** @returns {Promise<readonly import("@cocurrent/contracts").PilotNote[]>} */
  notes: (projectId) => get(`/projects/${seg(projectId)}/notes`),
  /**
   * @param {import("@cocurrent/contracts").PilotCreateNoteRequest} body
   * @returns {Promise<import("@cocurrent/contracts").PilotNoteResult>}
   */
  createNote: (projectId, body) => post(`/projects/${seg(projectId)}/notes`, body),
  /** @returns {Promise<readonly import("@cocurrent/contracts").PilotFile[]>} */
  files: (projectId) => get(`/projects/${seg(projectId)}/files`),
  /**
   * Raw bytes, not multipart — API-CONTRACT.md §7.1.
   * @param {string} projectId @param {File} file
   * @returns {Promise<import("@cocurrent/contracts").PilotFileUploadResult>}
   */
  uploadFile: async (projectId, file) =>
    request("POST", `/projects/${seg(projectId)}/files`, {
      bytes: await file.arrayBuffer(),
      headers: {
        "content-type": file.type || "text/plain",
        "x-cocurrent-filename": file.name,
      },
    }),
  /**
   * @param {import("@cocurrent/contracts").PilotAudience} audience
   * @returns {Promise<import("@cocurrent/contracts").PilotFileShareResult>}
   */
  shareFile: (projectId, fileId, audience) =>
    post(`/projects/${seg(projectId)}/files/${seg(fileId)}/share`, { audience }),
  /** Same-origin authenticated download; the cookie travels with the navigation. */
  downloadPath: (projectId, fileId) =>
    `${BASE}/projects/${seg(projectId)}/files/${seg(fileId)}/download`,

  /* context ------------------------------------------------------------- */
  /** @returns {Promise<import("@cocurrent/contracts").PilotContextPreview>} */
  contextPreview: (projectId, memberId) =>
    get(`/projects/${seg(projectId)}/context-preview?memberId=${seg(memberId)}`),

  /* proposals ----------------------------------------------------------- */
  /** @returns {Promise<readonly import("@cocurrent/contracts").PilotProposal[]>} */
  proposals: (projectId) => get(`/projects/${seg(projectId)}/proposals`),
  /** @returns {Promise<import("@cocurrent/contracts").PilotProposal>} */
  proposal: (projectId, proposalId) =>
    get(`/projects/${seg(projectId)}/proposals/${seg(proposalId)}`),
  /**
   * @param {import("@cocurrent/contracts").PilotCreateProposalRequest} body
   * @returns {Promise<import("@cocurrent/contracts").PilotProposalResult>}
   */
  createProposal: (projectId, body) => post(`/projects/${seg(projectId)}/proposals`, body),
  /**
   * Accept or reject. `reviewedAgainstContextRevision` is the revision the
   * reviewer actually read; the server checks it rather than trusting it.
   * @param {import("@cocurrent/contracts").PilotReviewProposalRequest} body
   * @returns {Promise<import("@cocurrent/contracts").PilotProposalResult>}
   */
  reviewProposal: (projectId, proposalId, body) =>
    post(`/projects/${seg(projectId)}/proposals/${seg(proposalId)}/review`, body),
  /**
   * Publish an accepted decision as a note, in one transaction with the state
   * change. A stale `expectedContextRevision` is CONFLICT and publishes nothing.
   * @param {import("@cocurrent/contracts").PilotPublishProposalRequest} body
   * @returns {Promise<import("@cocurrent/contracts").PilotProposalResult>}
   */
  publishProposal: (projectId, proposalId, body) =>
    post(`/projects/${seg(projectId)}/proposals/${seg(proposalId)}/publish`, body),

  /* devices ------------------------------------------------------------- */
  /**
   * Read-only look at what a pairing code refers to, so the user sees the
   * device and project before authorising anything. Records no audit event and
   * approves nothing. API-CONTRACT.md §4.1.
   * @returns {Promise<import("@cocurrent/contracts").PilotDevicePairingPreview>}
   */
  previewPairing: (userCode) => post("/device-pairings/preview", { userCode }),
  /**
   * Approve a pairing by its short user code. The response carries no device
   * credential — `deviceCredential` is a constant `null` — because the
   * connector claims the credential on its own next poll against its private
   * pollSecret. This client never sends, receives or renders a pollSecret.
   * @returns {Promise<import("@cocurrent/contracts").PilotDevicePairingApproved>}
   */
  approvePairing: (userCode) => post("/device-pairings/approve", { userCode }),
  /** @returns {Promise<readonly import("@cocurrent/contracts").PilotDevice[]>} */
  devices: () => get("/devices"),
  /** @returns {Promise<import("@cocurrent/contracts").PilotRevokeDeviceResult>} */
  revokeDevice: (deviceId) => post(`/devices/${seg(deviceId)}/revoke`),

  /**
   * Observed session activity. Recency of received events, never process state.
   * @returns {Promise<import("@cocurrent/contracts").PilotSessionActivityPage>}
   */
  sessions: (projectId) => get(`/projects/${seg(projectId)}/sessions`),

  /* audit --------------------------------------------------------------- */
  /** @returns {Promise<import("@cocurrent/contracts").PilotActivityPage>} */
  activity: (projectId, limit = 50) =>
    get(`/projects/${seg(projectId)}/activity?limit=${seg(String(limit))}`),
};
