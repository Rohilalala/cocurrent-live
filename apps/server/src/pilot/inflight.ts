import type { FastifyInstance, FastifyRequest } from "fastify";
import { callerUserId, type Db } from "./auth.js";
import { PilotError } from "./errors.js";

/**
 * CC-024: how many heavy requests one member has in flight. A snapshot admission holds a pool
 * connection while it waits for its room's lock, so one member sending many at once took all ten
 * connections and every other request failed (500, measured; docs/OPERATIONS.md).
 *
 * Heavy: a body over HEAVY_BODY_BYTES (or of no declared length) on a route that accepts one, and
 * every snapshot post, whose cost is the lock it waits for and not its size. Counted per account,
 * so more paired devices do not raise the cap. A companion uploads one file at a time, so it holds
 * at most one slot.
 */
export const HEAVY_BODY_BYTES = 65_536;
export const MAX_HEAVY_IN_FLIGHT = 6;
export const RETRY_AFTER_SECONDS = 1;
const SNAPSHOTS = "/pilot/v1/rooms/:roomId/snapshots";
/**
 * What a companion calls. Over the cap these answer 503, never 429: a companion built before
 * 2026-12-23 settles anything answered below 500 as a refused save (it comes back only with its
 * 30 s capture sweep), but re-sends what got a 503 with its next poll. Measured with 94ae486:
 * admitted 1.7 s after the cap freed, against 27 s behind a 429.
 */
const COMPANION = new Set([
  "/pilot/v1/rooms/:roomId/blobs/:sha256",
  "/pilot/v1/rooms/:roomId/originals/:sha256",
  SNAPSHOTS,
  "/pilot/v1/participants/heartbeat",
  "/pilot/v1/rooms/:roomId/receipts",
]);

export function capHeavyRequests(
  scope: FastifyInstance,
  db: Db,
  held: Map<string, number> = new Map<string, number>(),
): void {
  // ponytail: held in this process's memory, so the cap is per server process (there is one today).
  // A second process needs a shared counter.
  const releases = new WeakMap<FastifyRequest, () => void>();

  scope.addHook("onRequest", async (req, reply) => {
    if ((req.routeOptions.bodyLimit ?? 0) <= HEAVY_BODY_BYTES) return;
    const snapshot = req.method === "POST" && req.routeOptions.url === SNAPSHOTS;
    const length = req.headers["content-length"];
    const heavy =
      req.headers["transfer-encoding"] !== undefined ||
      (length !== undefined && Number(length) > HEAVY_BODY_BYTES);
    if (!snapshot && !heavy) return;
    // Headers only: nothing of the body has been read. An unsigned request is left to its refusal.
    const userId = await callerUserId(db, req);
    // A client that left meanwhile reaches no handler, its whole body already here or not: Node
    // destroys the request and the body is never delivered. Counted, it would keep its slot.
    if (userId === null || reply.raw.destroyed) return;
    const count = held.get(userId) ?? 0;
    if (count >= MAX_HEAVY_IN_FLIGHT) {
      void reply.header("retry-after", String(RETRY_AFTER_SECONDS));
      throw new PilotError(
        "RATE_LIMITED",
        "too many large requests are in flight for this account; retry shortly",
        ["TOO_MANY_IN_FLIGHT"],
        COMPANION.has(req.routeOptions.url ?? "") ? 503 : undefined,
      );
    }
    held.set(userId, count + 1);
    let released = false;
    releases.set(req, () => {
      if (released) return;
      released = true;
      const left = (held.get(userId) ?? 1) - 1;
      if (left === 0) held.delete(userId);
      else held.set(userId, left);
    });
  });
  // Every ending sends an answer, to a client that is still there or not: the handler's, a refusal
  // before it (credential gate, bad body), a thrown error, or the body breaking off (client gone,
  // socket timeout). Not onResponse or the socket's close: those come while the handler still
  // works, and leaving after sending the body would then free a slot.
  scope.addHook("onSend", async (req, _reply, payload) => {
    releases.get(req)?.();
    return payload;
  });
}
