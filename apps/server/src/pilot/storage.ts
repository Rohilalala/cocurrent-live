import { lstat, opendir, statfs } from "node:fs/promises";
import { join } from "node:path";
import type { Pool, QueryConfig } from "pg";
import { PilotError, notFound } from "./errors.js";

/**
 * CR-06 (CC-025/CC-027): how much one company stores, and how full the disk is.
 *
 * A company's stored bytes are its room blobs, its uploaded files, its reference documents and its
 * snapshot manifests, all on the one disk. The disk and the rows are the truth: nothing is persisted. Each company is
 * counted when first needed, the count is moved by each write here, and it is counted again before
 * anything is refused, because expiry and deletion run in other processes.
 *
 * ponytail: the count and the bytes in flight are in this process's memory (one server process
 * today). A second process needs a shared counter.
 */

export const DEFAULT_COMPANY_STORAGE_BYTES = 5 * 1024 ** 3;
/** Below this much free on the data volume nothing new is stored (docs/OPERATIONS.md). */
export const DISK_RESERVE_BYTES = 2 * 1024 ** 3;
export const STORAGE_RETRY_AFTER_SECONDS = 30;
const BLOCK = 4096;
/** A full company is counted again at most this often, or ten times what a count takes. */
const RECOUNT_MS = 5_000;
/** How old a count the gauge accepts: expiry and deletion only ever lower the real number. */
const GAUGE_AGE_MS = 600_000;

/** What `bytes` in one file or row take: whole disk blocks, at least one. */
export const onDisk = (bytes: number): number => Math.max(1, Math.ceil(bytes / BLOCK)) * BLOCK;

/** "1.2 GB": 1024-based, one decimal. */
export function size(bytes: number): string {
  const units = ["KB", "MB", "GB", "TB"];
  let n = bytes / 1024;
  let unit = 0;
  while (n >= 1024 && unit < units.length - 1) {
    n /= 1024;
    unit += 1;
  }
  return `${String(Math.round(n * 10) / 10)} ${units[unit] as string}`;
}

/** 507: a companion of any age sends a 500-or-above again; the reason is stable. */
export class StorageFull extends PilotError {
  constructor(reason: "COMPANY_STORAGE_FULL" | "SERVER_STORAGE_FULL", message: string) {
    super("CONFLICT", message, [reason], 507);
  }
}

export const serverFull = (): StorageFull =>
  new StorageFull(
    "SERVER_STORAGE_FULL",
    "the server's disk is nearly full, so nothing new is being stored; tell whoever runs the server",
  );

/** Ends one reservation: `true` when the bytes are now stored, `false` when they are not. */
export type Settle = (stored: boolean) => void;

export interface Storage {
  readonly limitBytes: number;
  /**
   * Reads what a write of `bytes` for this project's company needs, and returns the taker. The
   * taker is synchronous, so two writes can never both take the last bytes: it reserves them or
   * throws StorageFull. Call it only when bytes are about to be stored.
   */
  admit(projectId: string, bytes: number): Promise<() => Settle>;
  /** Whether the data volume has less than the reserve free; a reading serves for a second. */
  belowFloor(): Promise<boolean>;
  /** The company's stored bytes, counted again when the count is older than `maxAgeMs`. */
  used(organizationId: string, maxAgeMs: number): Promise<number>;
  /** For /metrics: never waits for a count. `fullest` is null until every company has one. */
  gauges(): Promise<{ freeBytes: number; fullest: number | null }>;
}

export interface StorageOptions {
  readonly pool: Pool;
  readonly dataDir: string;
  readonly limitBytes?: number | undefined;
  readonly reserveBytes?: number;
  /** For tests: the free bytes of the data volume, and the clock. */
  readonly freeBytes?: () => Promise<number>;
  readonly now?: () => number;
}

interface Count {
  used: number;
  /** Reserved by writes under way. */
  held: number;
  /** Stored since the running count started: it may have walked past them already. */
  added: number;
  at: number | undefined;
  tookMs: number;
  counting?: Promise<void> | undefined;
}

const gone = (cause: unknown): null => {
  if ((cause as { code?: unknown }).code === "ENOENT") return null;
  throw cause;
};

/** The blocks of one blob directory, a few files at a time so the event loop keeps turning. */
async function directoryBytes(dir: string): Promise<number> {
  const handle = await opendir(dir, { bufferSize: 256 }).catch(gone);
  if (handle === null) return 0;
  let total = 0;
  let batch: Promise<number>[] = [];
  const drain = async () => {
    for (const n of await Promise.all(batch)) total += n;
    batch = [];
  };
  for await (const entry of handle) {
    batch.push(
      lstat(join(dir, entry.name)).then(
        (s) => onDisk(s.size),
        (cause: unknown) => gone(cause) ?? 0,
      ),
    );
    if (batch.length === 32) await drain();
  }
  await drain();
  return total;
}

export function createStorage(o: StorageOptions): Storage {
  const { pool, dataDir } = o;
  const limitBytes = o.limitBytes ?? DEFAULT_COMPANY_STORAGE_BYTES;
  const reserve = o.reserveBytes ?? DISK_RESERVE_BYTES;
  const now = o.now ?? (() => performance.now());
  const freeBytes =
    o.freeBytes ??
    (async () => {
      // The data directory is made by the first write.
      const fs = await statfs(dataDir).catch(async (cause: unknown) => {
        gone(cause);
        return statfs(join(dataDir, ".."));
      });
      return fs.bavail * fs.bsize;
    });
  const counts = new Map<string, Count>();
  /** A project never changes company. */
  const companies = new Map<string, string>();
  let heldByAll = 0;
  /** Stored since the process started: what a free-space reading taken earlier has not seen. */
  let storedByAll = 0;
  let gauging: Promise<void> | undefined;
  let fullest: number | null = null;

  const countOf = (org: string): Count => {
    let c = counts.get(org);
    if (c === undefined)
      counts.set(org, (c = { used: 0, held: 0, added: 0, at: undefined, tookMs: 0 }));
    return c;
  };

  /**
   * The disk and the rows of one company. The tables, not the views: what is marked deleted is
   * still stored until it is purged.
   */
  async function measure(org: string): Promise<number> {
    const rows = await pool.query<Record<"files" | "documents" | "manifests" | "changes" | "versions" | "findings", string>>(
      `WITH p AS (SELECT id FROM pilot_project_records WHERE organization_id = $1)
       SELECT (SELECT coalesce(sum(greatest(1, ceil(f.byte_size / 4096.0)) * 4096), 0)
                 FROM pilot_files f JOIN p ON p.id = f.project_id) AS files,
              (SELECT coalesce(sum(greatest(1, ceil(d.byte_size / 4096.0)) * 4096), 0)
                 FROM collab_spec_documents d JOIN p ON p.id = d.pilot_project_id) AS documents,
              (SELECT coalesce(sum(greatest(1, ceil(pg_column_size(s.manifest) / 4096.0)) * 4096), 0)
                 FROM session_snapshots s
                 JOIN collab_rooms r ON r.project_id = s.project_id
                 JOIN p ON p.id = r.pilot_project_id) AS manifests,
              (SELECT coalesce(sum(greatest(1, ceil(pg_column_size(c.*) / 4096.0)) * 4096), 0)
                 FROM collab_changes c JOIN collab_rooms r ON r.id = c.room_id
                 JOIN p ON p.id = r.pilot_project_id) AS changes,
              (SELECT coalesce(sum(pg_column_size(v.*)), 0) FROM collab_versions v
                 JOIN collab_rooms r ON r.id = v.room_id JOIN p ON p.id = r.pilot_project_id) AS versions,
              (SELECT coalesce(sum(pg_column_size(f.*)), 0) FROM collab_findings f
                 JOIN collab_rooms r ON r.id = f.room_id JOIN p ON p.id = r.pilot_project_id) AS findings`,
      [org],
    );
    const rooms = await pool.query<{ ws: string }>(
      `SELECT r.project_id AS ws FROM collab_rooms r
         JOIN pilot_project_records p ON p.id = r.pilot_project_id
        WHERE p.organization_id = $1`,
      [org],
    );
    const sums = rows.rows[0];
    let total = ["files", "documents", "manifests", "changes", "versions", "findings"].reduce((sum, k) => sum + Number(sums?.[k as keyof typeof sums]), 0);
    for (const { ws } of rooms.rows) {
      total += await directoryBytes(join(dataDir, "collab", ws, "blobs"));
    }
    return total;
  }

  /** One count of a company at a time, shared by everyone who asks. */
  function recount(org: string, c: Count): Promise<void> {
    return (c.counting ??= (async () => {
      const started = now();
      c.added = 0;
      try {
        c.used = (await measure(org)) + c.added;
        c.at = started;
        c.tookMs = now() - started;
      } finally {
        c.counting = undefined;
      }
    })());
  }

  async function used(org: string, maxAgeMs: number): Promise<number> {
    const c = countOf(org);
    if (c.at === undefined || now() - c.at >= maxAgeMs) await recount(org, c);
    return c.used;
  }

  async function companyOf(projectId: string): Promise<string> {
    let org = companies.get(projectId);
    if (org === undefined) {
      const res = await pool.query<{ organization_id: string }>(
        "SELECT organization_id FROM pilot_project_records WHERE id = $1",
        [projectId],
      );
      org = res.rows[0]?.organization_id;
      if (org === undefined) throw notFound("no such project");
      companies.set(projectId, org);
    }
    return org;
  }

  let reading: { at: number; free: Promise<number> } | undefined;

  return {
    limitBytes,
    used,
    async belowFloor() {
      if (reading === undefined || now() - reading.at >= 1_000) {
        reading = { at: now(), free: freeBytes() };
      }
      return (await reading.free) < reserve;
    },
    async admit(projectId, bytes) {
      const org = await companyOf(projectId);
      const before = storedByAll;
      const free = await freeBytes();
      const c = countOf(org);
      const full = () => c.used + c.held + bytes > limitBytes;
      if (c.at === undefined) await recount(org, c);
      else if (full() && now() - c.at >= Math.max(RECOUNT_MS, 10 * c.tookMs)) {
        await recount(org, c);
      }
      return () => {
        if (free - (storedByAll - before) - heldByAll - bytes < reserve) {
          throw serverFull();
        }
        if (full()) {
          throw new StorageFull(
            "COMPANY_STORAGE_FULL",
            `your company's storage is full (${size(c.used)} of ${size(limitBytes)} used), so nothing was stored; a company admin sees it in Company settings, and whoever runs the server can free space or raise the limit`,
          );
        }
        c.held += bytes;
        heldByAll += bytes;
        let open = true;
        return (stored) => {
          if (!open) return;
          open = false;
          c.held -= bytes;
          heldByAll -= bytes;
          if (stored) {
            c.used += bytes;
            c.added += bytes;
            storedByAll += bytes;
          }
        };
      };
    },
    async gauges() {
      gauging ??= (async () => {
        // A scrape must not leave a connection held by a database that stopped answering.
        const list: QueryConfig & { query_timeout: number } = {
          text: "SELECT id FROM pilot_organization_records",
          query_timeout: 2_000,
        };
        const all = await pool.query<{ id: string }>(list);
        let most = 0;
        for (const { id } of all.rows) {
          most = Math.max(most, (await used(id, GAUGE_AGE_MS)) / limitBytes);
        }
        fullest = most;
      })()
        // Asked again on the next scrape; the last complete answer stands.
        .catch(() => {})
        .finally(() => (gauging = undefined));
      return { freeBytes: await freeBytes(), fullest };
    },
  };
}
