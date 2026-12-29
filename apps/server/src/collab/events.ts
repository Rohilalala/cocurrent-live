import type { Pool } from "pg";
import { toSeq } from "./rooms.js";

type Queryable = { query: Pool["query"] };

export type EventAudience =
  | { readonly kind: "all" }
  | { readonly kind: "lead" }
  | { readonly kind: "participants"; readonly participantIds: readonly string[] };

export interface NewEvent {
  readonly type: string;
  readonly audience: EventAudience;
  readonly subjectRef: string;
  readonly revision: number;
  /**
   * A bounded change notice (≤ 240 chars): never a body, source or credential. Never a path either,
   * except a `finding.updated` notice to the two people whose files clash (conflicts.ts), quoted.
   */
  readonly summary: string;
  /** Ids and revisions only. */
  readonly payload?: Record<string, unknown>;
}

export interface RoomEvent {
  readonly seq: number;
  /** True when the event's audience names the reader explicitly. */
  readonly addressed: boolean;
  readonly type: string;
  readonly subjectRef: string;
  readonly revision: number;
  readonly summary: string;
  readonly payload: Record<string, unknown>;
  readonly createdAt: string;
}

export interface EventReader {
  readonly participantId: string | null;
  readonly isLead: boolean;
}

export interface EventPage {
  readonly items: readonly RoomEvent[];
  readonly afterSeq: number;
  /** Everything ≤ nextCursor was returned or examined and filtered out. The only safe cursor. */
  readonly nextCursor: number;
  /** The room head in the same snapshot. Display only; never a consumer's cursor after a page. */
  readonly headSequence: number;
  readonly hasMore: boolean;
  readonly resetRequired: boolean;
}

/**
 * Number and store one event. Must run inside `withRoomLock`: the counter update and the insert
 * commit together while the room row is held, so every snapshot sees a gap-free prefix 1..head.
 */
export async function appendEvent(db: Queryable, roomId: string, event: NewEvent): Promise<number> {
  const counter = await db.query<{ last_event_seq: string }>(
    "UPDATE collab_rooms SET last_event_seq = last_event_seq + 1 WHERE id = $1 RETURNING last_event_seq",
    [roomId],
  );
  if (counter.rowCount === 0) throw new Error("no such room");
  const seq = toSeq(counter.rows[0]?.last_event_seq);
  await db.query(
    `INSERT INTO collab_events
       (room_id, seq, type, audience, audience_participant_ids, subject_ref, revision, summary, payload)
     VALUES ($1, $2, $3, $4, $5::uuid[], $6, $7, $8, $9::jsonb)`,
    [
      roomId,
      seq,
      event.type,
      event.audience.kind,
      event.audience.kind === "participants" ? event.audience.participantIds : [],
      event.subjectRef,
      event.revision,
      event.summary,
      JSON.stringify(event.payload ?? {}),
    ],
  );
  return seq;
}

/**
 * One page of the events `reader` may see after `after` (PLAN §7.5 page algorithm).
 *
 * ONE statement, so the head and the page come from one snapshot. When the page fills, the cursor
 * stops at the last returned event: later events, visible or not, are left for the next page.
 */
export async function readEventPage(
  db: Queryable,
  input: {
    roomId: string;
    reader: EventReader;
    after: number;
    limit: number;
    /**
     * Session relevance (M5): when given, an `all`-audience event is returned only when its type is
     * listed. Events addressed to the reader, or to the lead when the reader is the lead, always
     * are. Applied inside the same statement, so a filtered event never becomes a skipped one.
     * Of the check's events a session is shown only a result that is not a pass: a check that is
     * prepared, running or passed is not news to it (product owner: nothing is said while all is
     * well).
     */
    allTypes?: readonly string[] | null;
    /**
     * Full-state delivery (M6): when given, the page carries only the `message.posted` notices of
     * these message ids — the open messages addressed to the reader that its stable state does NOT
     * list. A listed message's notice is subsumed by that state. Resolution notices are always kept:
     * no stable state shows a resolution (M6 correction).
     */
    unlistedMessageIds?: readonly string[] | null;
  },
): Promise<EventPage> {
  const { roomId, reader, after, limit } = input;
  if (!Number.isSafeInteger(after) || after < 0)
    throw new Error("after must be a non-negative integer");
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000)
    throw new Error("limit must be 1..1000");
  const res = await db.query<{
    head: string;
    floor: string;
    seq: string | null;
    type: string | null;
    subject_ref: string | null;
    revision: string | null;
    summary: string | null;
    payload: Record<string, unknown> | null;
    created_at: Date | null;
    addressed: boolean | null;
  }>(
    `WITH room AS (
       SELECT last_event_seq AS head, retained_from_seq AS floor FROM collab_rooms WHERE id = $1
     ), page AS (
       SELECT e.seq, e.type, e.subject_ref, e.revision, e.summary, e.payload, e.created_at,
              (e.audience = 'participants' AND $3::uuid = ANY (e.audience_participant_ids))
                AS addressed
         FROM collab_events e, room
        WHERE e.room_id = $1 AND e.seq > $2 AND e.seq <= room.head AND room.floor <= $2 + 1
          AND ((e.audience = 'all' AND ($6::text[] IS NULL OR (e.type = ANY ($6::text[])
                 AND (e.type <> 'candidate.updated'
                      OR coalesce(e.payload->>'status', 'passed') <> 'passed'))))
               OR (e.audience = 'participants' AND $3::uuid = ANY (e.audience_participant_ids))
               OR (e.audience = 'lead' AND $4::boolean))
          AND ($7::text[] IS NULL
               OR e.type <> 'message.posted' OR e.payload->>'messageId' = ANY ($7::text[]))
        ORDER BY e.seq
        LIMIT $5
     )
     SELECT room.head, room.floor, page.* FROM room LEFT JOIN page ON true ORDER BY page.seq`,
    [
      roomId,
      after,
      reader.participantId,
      reader.isLead,
      limit,
      input.allTypes ?? null,
      input.unlistedMessageIds ?? null,
    ],
  );
  const first = res.rows[0];
  if (first === undefined) throw new Error("no such room");
  const head = toSeq(first.head);
  const floor = toSeq(first.floor);
  // Below the retained floor, or ahead of the head (the log regressed, e.g. a restore): no partial
  // page. The reader resynchronizes from state and restarts at headSequence.
  if (after + 1 < floor || after > head) {
    return {
      items: [],
      afterSeq: after,
      nextCursor: after,
      headSequence: head,
      hasMore: false,
      resetRequired: true,
    };
  }
  const items: RoomEvent[] = res.rows
    .filter((r) => r.seq !== null)
    .map((r) => ({
      seq: toSeq(r.seq),
      addressed: r.addressed === true,
      type: r.type ?? "",
      // Approval events stored before 9a95acc read "spec:rev:<n>", whose wire id breaks the Event
      // id pattern; they are history, so they are read in the current form instead.
      subjectRef: (r.subject_ref ?? "").replace(/^spec:rev:/, "spec:rev."),
      revision: toSeq(r.revision),
      summary: r.summary ?? "",
      payload: r.payload ?? {},
      createdAt: (r.created_at ?? new Date(0)).toISOString(),
    }));
  const full = items.length === limit;
  const nextCursor = full ? (items.at(-1)?.seq ?? after) : head;
  return {
    items,
    afterSeq: after,
    nextCursor,
    headSequence: head,
    hasMore: full && nextCursor < head,
    resetRequired: false,
  };
}

/** Drop events below `keepFrom` and raise the retained floor. Must run inside `withRoomLock`. */
export async function pruneEvents(db: Queryable, roomId: string, keepFrom: number): Promise<void> {
  await db.query("DELETE FROM collab_events WHERE room_id = $1 AND seq < $2", [roomId, keepFrom]);
  await db.query(
    "UPDATE collab_rooms SET retained_from_seq = GREATEST(retained_from_seq, $2) WHERE id = $1",
    [roomId, keepFrom],
  );
}
