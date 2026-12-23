// The companion's private transport state (PLAN §6 "transport.sqlite"): snapshot sequence
// reservations with their exact manifests, the event inbox and the transport cursor.
// One file per binding, in the binding's private state directory, WAL mode.
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = FULL;
  CREATE TABLE IF NOT EXISTS binding (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS reservations (
    sequence      INTEGER PRIMARY KEY CHECK (sequence >= 1),
    state         TEXT    NOT NULL CHECK (state IN ('reserved', 'prepared', 'accepted', 'refused', 'abandoned')),
    manifest_hash TEXT,
    manifest      TEXT,
    outcome       TEXT,
    updated_at    TEXT    NOT NULL
  );
  CREATE TABLE IF NOT EXISTS inbox (
    seq   INTEGER PRIMARY KEY,
    event TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS cursor (
    id          INTEGER PRIMARY KEY CHECK (id = 1),
    through_seq INTEGER NOT NULL CHECK (through_seq >= 0),
    reported    INTEGER NOT NULL DEFAULT 0
  );
  INSERT OR IGNORE INTO cursor (id, through_seq) VALUES (1, 0);
`;

const now = () => new Date().toISOString();

export class StoreError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'StoreError';
    this.code = code;
  }
}

/**
 * A store belongs to ONE participant. A member who rejoins the room is a new participant in the
 * same state directory: it gets its own file beside `file`, and the old one is left as it is.
 *
 * @param {string} file
 * @param {{roomId: string, sessionId: string}} identity  roomId is checked first
 */
export function openTransportStore(file, identity) {
  const db = new DatabaseSync(file);
  db.exec(SCHEMA);

  for (const [key, value] of Object.entries(identity)) {
    const stored = db.prepare('SELECT value FROM binding WHERE key = ?').get(key);
    if (stored === undefined) db.prepare('INSERT INTO binding (key, value) VALUES (?, ?)').run(key, value);
    else if (stored.value !== value) {
      db.close();
      const own = `.${identity.sessionId}`;
      if (key === 'sessionId' && !file.endsWith(own)) return openTransportStore(`${file}${own}`, identity);
      throw new StoreError('STORE_BINDING_MISMATCH',
        `${file} holds the state of another ${key}; move it aside (do not delete it) and start the companion again`);
    }
  }

  const inTransaction = (fn) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };

  const highWater = () => {
    const row = db.prepare("SELECT value FROM binding WHERE key = 'high_water'").get();
    return row === undefined ? 0 : Number(row.value);
  };

  return {
    /** Reserve the next number above everything used here AND the server's admitted floor. */
    reserve(serverFloor) {
      return inTransaction(() => {
        const max = db.prepare('SELECT COALESCE(MAX(sequence), 0) AS n FROM reservations').get().n;
        const next = Math.max(Number(max), highWater(), Number(serverFloor)) + 1;
        db.prepare("INSERT INTO reservations (sequence, state, updated_at) VALUES (?, 'reserved', ?)")
          .run(next, now());
        db.prepare("INSERT INTO binding (key, value) VALUES ('high_water', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
          .run(String(next));
        return next;
      });
    },
    /** The next heartbeat's captureOrder: above every one used here, and above `floor` (the
     * number the server holds, when it ignored ours because this state is newer than its). */
    nextBeat(floor = 0) {
      return inTransaction(() => {
        const row = db.prepare("SELECT value FROM binding WHERE key = 'beat_order'").get();
        const next = Math.max(Number(row?.value ?? 0), floor) + 1;
        db.prepare("INSERT INTO binding (key, value) VALUES ('beat_order', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
          .run(String(next));
        return next;
      });
    },
    /** Durably record the exact manifest BEFORE anything is sent. */
    prepare(sequence, manifest) {
      const changed = db.prepare(
        "UPDATE reservations SET state = 'prepared', manifest_hash = ?, manifest = ?, updated_at = ? WHERE sequence = ? AND state = 'reserved'",
      ).run(manifest.manifestHash, JSON.stringify(manifest), now(), sequence);
      if (Number(changed.changes) !== 1) {
        throw new StoreError('NOT_RESERVED', `sequence ${sequence} is not an open reservation`);
      }
    },
    settle(sequence, state, outcome) {
      db.prepare('UPDATE reservations SET state = ?, outcome = ?, updated_at = ? WHERE sequence = ?')
        .run(state, outcome === undefined ? null : JSON.stringify(outcome), now(), sequence);
    },
    /** Drop a reservation that was never sent; the high-water mark keeps its number used. */
    abandon(sequence) {
      db.prepare("DELETE FROM reservations WHERE sequence = ? AND state IN ('reserved', 'abandoned')").run(sequence);
    },
    /** After a restart: reservations that never got a manifest are abandoned, never reused. */
    abandonUnprepared() {
      db.prepare("UPDATE reservations SET state = 'abandoned', updated_at = ? WHERE state = 'reserved'").run(now());
    },
    /** A newer capture exists: prepared manifests below `sequence` are never sent again. */
    supersede(sequence) {
      return Number(db.prepare("UPDATE reservations SET state = 'abandoned', updated_at = ? WHERE state = 'prepared' AND sequence < ?")
        .run(now(), sequence).changes);
    },
    /** Prepared manifests the server has not answered, oldest first. */
    pending() {
      return db.prepare("SELECT sequence, manifest FROM reservations WHERE state = 'prepared' ORDER BY sequence")
        .all()
        .map((row) => ({ sequence: Number(row.sequence), manifest: JSON.parse(row.manifest) }));
    },
    /** The last manifest the server accepted, or null. */
    lastAccepted() {
      const row = db.prepare("SELECT manifest FROM reservations WHERE state = 'accepted' ORDER BY sequence DESC LIMIT 1").get();
      return row === undefined ? null : JSON.parse(row.manifest);
    },
    rows() {
      return db.prepare('SELECT sequence, state, manifest_hash AS manifestHash, outcome FROM reservations ORDER BY sequence')
        .all()
        .map((row) => ({ ...row, sequence: Number(row.sequence) }));
    },
    /** Commit one event page and advance the local cursor, in ONE transaction. */
    persistPage(items, nextCursor) {
      inTransaction(() => {
        const insert = db.prepare('INSERT OR IGNORE INTO inbox (seq, event) VALUES (?, ?)');
        for (const item of items) insert.run(item.sequence, JSON.stringify(item));
        db.prepare('UPDATE cursor SET through_seq = MAX(through_seq, ?) WHERE id = 1').run(nextCursor);
      });
    },
    /** A retention gap: restart the local cursor at the room head (events below it are gone). */
    resetCursor(head) {
      db.prepare('UPDATE cursor SET through_seq = ?, reported = MIN(reported, ?) WHERE id = 1').run(head, head);
    },
    cursor() {
      const row = db.prepare('SELECT through_seq, reported FROM cursor WHERE id = 1').get();
      return { throughSeq: Number(row.through_seq), reported: Number(row.reported) };
    },
    markReported(throughSeq) {
      db.prepare('UPDATE cursor SET reported = MAX(reported, ?) WHERE id = 1').run(throughSeq);
    },
    inboxCount() {
      return Number(db.prepare('SELECT count(*) AS n FROM inbox').get().n);
    },
    close() {
      db.close();
    },
  };
}
