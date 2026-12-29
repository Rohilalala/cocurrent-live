import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import {
  isOperation,
  validateOperationInput,
  validateOperationResult,
  type DataStatus,
} from "@cocurrent/contracts";
import {
  errorEnvelope,
  invalidInput,
  safeRequestId,
  statusForErrorCode,
  type ErrorCode,
} from "../errors.js";
import { requireDevice, type DeviceActor } from "../pilot/auth.js";
import { holdsCredential } from "../pilot/credential-gate.js";
import { PilotError } from "../pilot/errors.js";
import { databaseBusy } from "../pool.js";
import {
  declareIntent,
  inspectTasks,
  listTasks,
  readContext,
  resumeIntent,
  roomStatus,
} from "./intents.js";
import { decideHandoff, offerHandoff } from "./handoff.js";
import { leaveRoom, pauseParticipant, withdrawContribution } from "./lifecycle.js";
import { RequestIdReused } from "./ledger.js";
import {
  CollabRefusal,
  inspectProject,
  joinRoom,
  type JoinPolicy,
  type OperationInput,
  type OperationOutcome,
} from "./participants.js";
import { finishParticipant, LEFT_OUT, type CollabVerification } from "./verification.js";
import { ackOperation, messageOperation, readMessages } from "./messages.js";
import { planOperation } from "./plan.js";

/**
 * POST /pilot/v1/operations/:op — the registry operations M3-M6 implement, in registry
 * `Input_<op>`/`Result_<op>` envelopes (docs/mcp-collaboration/PLAN.md §8.2).
 *
 * Every answer is a schema-valid registry envelope, including refusals and framework failures, and
 * a success is validated against its Result schema before it is sent. Identity comes from the
 * device credential only; request selectors are compared with it. Operations not served here answer
 * CAPABILITY_MISSING, so nothing later is advertised as implemented, and there is no approval
 * operation here at all.
 */

export const OPERATIONS_BODY_LIMIT = 65_536;
const BUSY = "the server is busy; retry shortly";

interface OperationDeps {
  readonly pool: Pool;
  readonly joinPolicy: JoinPolicy;
  /** Room verification (M4); absent means status reports setup_required. */
  readonly verification?: CollabVerification | undefined;
}

type Handler = (
  deps: OperationDeps,
  actor: DeviceActor,
  input: OperationInput,
) => Promise<OperationOutcome<unknown>>;

const HANDLERS: Readonly<Record<string, Handler>> = Object.freeze({
  "project.inspect": ({ pool }, actor, input) => inspectProject(pool, actor, input),
  "project.join": ({ pool, joinPolicy }, actor, input) => joinRoom(pool, joinPolicy, actor, input),
  "tasks.list": ({ pool }, actor, input) => listTasks(pool, actor, input),
  "tasks.inspect": ({ pool }, actor, input) => inspectTasks(pool, actor, input),
  define: ({ pool }, actor, input) => declareIntent(pool, actor, input, "define"),
  change: ({ pool }, actor, input) => declareIntent(pool, actor, input, "change"),
  context: ({ pool }, actor, input) => readContext(pool, actor, input),
  message: ({ pool }, actor, input) => messageOperation(pool, actor, input),
  messages: ({ pool }, actor, input) => readMessages(pool, actor, input),
  plan: ({ pool }, actor, input) => planOperation(pool, actor, input),
  ack: ({ pool }, actor, input) => ackOperation(pool, actor, input),
  status: ({ pool, verification }, actor, input) => roomStatus(pool, actor, input, verification),
  finish: async ({ pool, verification }, actor, input) => {
    const outcome = await finishParticipant(pool, actor, input);
    if (verification !== undefined && outcome.data.replayed !== true) {
      verification.poke(outcome.roomId, "finish");
    }
    return outcome;
  },
  // M7: each changes what a candidate requires or includes, so verification re-selects.
  pause: (deps, actor, input) =>
    poked(deps, actor, "pause", pauseParticipant(deps.pool, actor, input)),
  resume: (deps, actor, input) =>
    poked(deps, actor, "resume", resumeIntent(deps.pool, actor, input)),
  "project.leave": (deps, actor, input) =>
    poked(deps, actor, "leave", leaveRoom(deps.pool, actor, input)),
  handoff: ({ pool }, actor, input) => offerHandoff(pool, actor, input),
  "handoff.accept": (deps, actor, input) =>
    poked(deps, actor, "handoff", decideHandoff(deps.pool, actor, input)),
  "contribution.withdraw": (deps, actor, input) =>
    poked(deps, actor, "withdraw", withdrawContribution(deps.pool, actor, input)),
});

/** After a lifecycle change, ask the room's verification (if any) to re-select. */
async function poked<T>(
  deps: OperationDeps,
  actor: DeviceActor,
  reason: string,
  pending: Promise<OperationOutcome<T>>,
): Promise<OperationOutcome<T>> {
  const outcome = await pending;
  if (deps.verification !== undefined) {
    const room = await deps.pool.query<{ room_id: string }>(
      `SELECT p.room_id FROM collab_participants p JOIN collab_rooms r ON r.id = p.room_id
        WHERE p.device_id = $1 AND r.pilot_project_id = $2 ORDER BY p.joined_at DESC LIMIT 1`,
      [actor.deviceId, actor.projectId],
    );
    const roomId = room.rows[0]?.room_id;
    if (roomId !== undefined) deps.verification.poke(roomId, reason);
  }
  return outcome;
}

export const SERVED_OPERATIONS: readonly string[] = Object.freeze(Object.keys(HANDLERS).toSorted());

/** The operation named by the trusted route, even when the body could not be read. */
function routeOperation(req: FastifyRequest): string {
  const params = req.params as { operation?: unknown } | undefined;
  const candidate =
    typeof params?.operation === "string"
      ? params.operation
      : decodeURIComponent((req.url.split("?")[0] ?? "").split("/").at(-1) ?? "");
  return isOperation(candidate) ? candidate : "doctor";
}

function send(
  reply: FastifyReply,
  operation: string,
  requestId: unknown,
  code: ErrorCode,
  message: string,
  details: readonly string[] = [],
) {
  return reply
    .code(statusForErrorCode(code))
    .send(errorEnvelope(operation, requestId, code, message, details));
}

/** Only the SQLSTATE of a database failure is logged: never a message, body, header or path. */
function sqlState(cause: unknown): string | undefined {
  const code = (cause as { code?: unknown }).code;
  return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : undefined;
}

export function registerCollabOperations(scope: FastifyInstance, deps: OperationDeps): void {
  void scope.register(async (ops: FastifyInstance) => {
    ops.setErrorHandler(async (err: FastifyError, req, reply) => {
      const operation = routeOperation(req);
      // The pilot scope's credential check (pilot/credential-gate.ts) throws past this handler.
      if (err instanceof PilotError && err.code === "INVALID_INPUT") {
        const id = (req.body as { requestId?: unknown } | null)?.requestId;
        // Echoed for correlation, unless the id itself holds a credential.
        const echo = holdsCredential(id) ? "unknown" : id;
        return send(reply, operation, echo, err.code, err.message, err.details);
      }
      // Any other pilot refusal (account changed, too busy) is the pilot scope's to answer.
      if (err instanceof PilotError) throw err;
      const status = typeof err.statusCode === "number" ? err.statusCode : 500;
      if (status >= 400 && status < 500) {
        const message = status === 413 ? "request body too large" : "malformed request";
        return reply
          .code(status)
          .send(errorEnvelope(operation, "unknown", "INVALID_INPUT", message));
      }
      req.log.error({ err: err.name, sqlstate: sqlState(err) }, "collaboration operation failed");
      if (databaseBusy(err)) return send(reply, operation, "unknown", "OFFLINE", BUSY);
      return send(reply, operation, "unknown", "INTERNAL", "internal error");
    });

    ops.post<{ Params: { operation: string }; Body: unknown }>(
      "/operations/:operation",
      { bodyLimit: OPERATIONS_BODY_LIMIT },
      async (req, reply) => {
        const { operation } = req.params;
        const body = req.body;
        const requestId =
          typeof body === "object" && body !== null
            ? (body as Record<string, unknown>).requestId
            : undefined;
        if (!isOperation(operation)) {
          return send(reply, "doctor", requestId, "NOT_FOUND", "unknown operation");
        }
        const handler = HANDLERS[operation];
        if (handler === undefined) {
          return send(
            reply,
            operation,
            requestId,
            "CAPABILITY_MISSING",
            `${operation} is not implemented here`,
            [`the collaboration surface implements ${SERVED_OPERATIONS.join(", ")}`],
          );
        }

        let actor: DeviceActor;
        try {
          actor = await requireDevice(deps.pool, req);
        } catch (cause) {
          if (cause instanceof PilotError && cause.code === "UNAUTHENTICATED") {
            return send(reply, operation, requestId, "UNAUTHENTICATED", cause.message);
          }
          throw cause;
        }
        const validation = validateOperationInput(operation, body);
        if (!validation.ok) {
          return reply
            .code(statusForErrorCode("INVALID_INPUT"))
            .send(invalidInput(operation, requestId, validation.issues));
        }

        // Older connectors validate against the schema they shipped with (no captureBlocked, no
        // capture_blocked reason). Until a client sends `cocurrent-features: capture-blocked`, its
        // answers keep that shape: the field is left out and the exclusion reads no_snapshot. The
        // selection itself never depends on this.
        const features = String(req.headers["cocurrent-features"] ?? "")
          .split(",")
          .map((f) => f.trim());
        const announced = features.includes("capture-blocked");
        let outcome: OperationOutcome<unknown>;
        try {
          outcome = await handler(deps, actor, body as OperationInput);
        } catch (cause) {
          if (cause instanceof CollabRefusal) {
            // File names of the last check go only to who gets its report.
            const known = features.includes("check-output")
              ? cause.details
              : cause.details.filter((d) => !d.startsWith(LEFT_OUT));
            const details = announced
              ? known
              : known.map((d) => d.replaceAll("capture_blocked", "no_snapshot"));
            return send(reply, operation, requestId, cause.code, cause.message, details);
          }
          if (cause instanceof RequestIdReused) {
            return send(reply, operation, requestId, "REQUEST_ID_REUSED", cause.message);
          }
          req.log.error(
            { err: (cause as Error).name, sqlstate: sqlState(cause) },
            "collaboration operation failed",
          );
          if (databaseBusy(cause)) return send(reply, operation, requestId, "OFFLINE", BUSY);
          return send(reply, operation, requestId, "INTERNAL", "internal error");
        }
        const envelope = {
          operation,
          requestId: safeRequestId(requestId),
          ok: true,
          revision: outcome.revision,
          data: outcome.data,
          error: null,
        };
        const checked = validateOperationResult(operation, envelope);
        if (!checked.ok) {
          // Our own answer broke the contract: refuse rather than send it.
          req.log.error(
            { issues: checked.issues.map((i) => i.path).slice(0, 8) },
            "result failed validation",
          );
          return send(reply, operation, requestId, "INTERNAL", "internal error");
        }
        // Likewise the fields about the line and the last finished check.
        if (operation === "status" && !features.includes("check-turns")) {
          const v = (outcome.data as DataStatus).verification;
          delete v?.check;
          delete v?.lastCompleted;
          delete v?.finishCandidateId;
        }
        // And why that check did not pass, with what it printed.
        if (operation === "status" && !features.includes("check-output")) {
          const data = outcome.data as DataStatus;
          delete data.verification?.lastCompleted?.report;
          delete data.checkOutputNotice;
        }
        if (operation === "status" && !announced) {
          const data = outcome.data as DataStatus;
          for (const p of data.room?.participants ?? []) delete p.companion?.captureBlocked;
          for (const x of data.verification?.candidate?.excluded ?? []) {
            if (x.reason === "capture_blocked") x.reason = "no_snapshot";
          }
          // The same wording where the exclusion is restated as text.
          for (const p of data.participants) {
            if (p.reason === "capture_blocked") p.reason = "no_snapshot";
            p.reason = p.reason.replace("retained while capture-blocked, superseded", "superseded");
          }
          for (const r of data.verification?.reasons ?? []) {
            r.detail = r.detail.replace(/: capture_blocked$/, ": no_snapshot");
          }
        }
        return reply.code(200).send(envelope);
      },
    );
  });
}
