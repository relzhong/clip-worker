import { bumpRoomRevision } from './db';
import type { Env } from './env';
import { notifyRoomChanged } from './room-hub';

const CLEANUP_BATCH_LIMIT = 100;
const TOMBSTONE_RETENTION_MS = 24 * 60 * 60 * 1000; // 24 hours

export interface CleanupReport {
  expired: number;
  deletedR2Keys: number;
  deletedItems: number;
  prunedTombstones: number;
  roomsNotified: number;
}

/**
 * Cron Trigger cleanup:
 * 1. Delete expired objects from R2 first (single batch call).
 *    If R2 delete fails, leave D1 rows intact so next cron retries without leaving orphan R2 bytes.
 * 2. Mark expired D1 rows soft-deleted with incremented per-room revision.
 * 3. Notify each affected room's Durable Object once.
 * 4. Prune old soft-delete tombstones (> 24h) to keep D1 compact.
 */
export async function sweepExpiredItems(env: Env, now = Date.now()): Promise<CleanupReport> {
  const report: CleanupReport = {
    expired: 0,
    deletedR2Keys: 0,
    deletedItems: 0,
    prunedTombstones: 0,
    roomsNotified: 0,
  };

  const expiredRes = await env.DB.prepare(
    `SELECT id, room, file_key, thumb_key FROM items
     WHERE deleted_at IS NULL
       AND expires_at IS NOT NULL
       AND expires_at <= ?
     ORDER BY expires_at ASC
     LIMIT ?`,
  )
    .bind(now, CLEANUP_BATCH_LIMIT)
    .all<{
      id: number;
      room: string;
      file_key: string | null;
      thumb_key: string | null;
    }>();

  const rows = expiredRes.results ?? [];
  report.expired = rows.length;

  if (rows.length > 0) {
    const keys = new Set<string>();
    for (const row of rows) {
      if (row.file_key) keys.add(row.file_key);
      if (row.thumb_key) keys.add(row.thumb_key);
    }

    if (keys.size > 0) {
      await env.BUCKET.delete([...keys]);
      report.deletedR2Keys = keys.size;
    }

    // Group by room so each affected room gets one revision bump and one DO notify.
    const byRoom = new Map<string, number[]>();
    for (const row of rows) {
      const list = byRoom.get(row.room) ?? [];
      list.push(Number(row.id));
      byRoom.set(row.room, list);
    }

    for (const [room, ids] of byRoom) {
      const revision = await bumpRoomRevision(env.DB, room, now, false);
      const placeholders = ids.map(() => '?').join(',');
      await env.DB.prepare(
        `UPDATE items
         SET deleted_at = ?, revision = ?, updated_at = ?, file_key = NULL, thumb_key = NULL
         WHERE id IN (${placeholders}) AND deleted_at IS NULL`,
      )
        .bind(now, revision, now, ...ids)
        .run();

      report.deletedItems += ids.length;
      await notifyRoomChanged(env, room, revision);
      report.roomsNotified += 1;
    }
  }

  // Prune old tombstones (> 24h)
  const cutoff = now - TOMBSTONE_RETENTION_MS;
  const pruneRes = await env.DB.prepare(
    'DELETE FROM items WHERE deleted_at IS NOT NULL AND deleted_at < ?',
  )
    .bind(cutoff)
    .run();
  report.prunedTombstones = Number(pruneRes.meta?.changes ?? 0);

  return report;
}
