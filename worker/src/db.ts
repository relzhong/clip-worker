import type { ChangesResponse, ClipItem, ItemKind, ItemsPageResponse } from '../../shared/types';

export interface ItemRow {
  id: number;
  room: string;
  revision: number;
  kind: ItemKind;
  content: string | null;
  file_key: string | null;
  thumb_key: string | null;
  file_name: string | null;
  mime_type: string | null;
  file_size: number;
  device_name: string;
  created_at: number;
  updated_at: number;
  expires_at: number | null;
  deleted_at: number | null;
}

interface RoomStateRow {
  room: string;
  revision: number;
  cleared_revision: number;
  updated_at: number;
}

export function rowToClipItem(row: ItemRow): ClipItem {
  return {
    id: Number(row.id),
    room: row.room,
    revision: Number(row.revision),
    kind: row.kind,
    content: row.content,
    fileName: row.file_name,
    mimeType: row.mime_type,
    fileSize: Number(row.file_size || 0),
    hasThumb: Boolean(row.thumb_key),
    deviceName: row.device_name || '',
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    expiresAt: row.expires_at === null || row.expires_at === undefined ? null : Number(row.expires_at),
  };
}

export async function getRoomState(db: D1Database, room: string): Promise<RoomStateRow> {
  const row = await db
    .prepare('SELECT room, revision, cleared_revision, updated_at FROM room_state WHERE room = ?')
    .bind(room)
    .first<RoomStateRow>();
  return row ?? { room, revision: 0, cleared_revision: 0, updated_at: 0 };
}

export async function bumpRoomRevision(
  db: D1Database,
  room: string,
  now: number,
  markCleared = false,
): Promise<number> {
  const row = await db
    .prepare(
      `INSERT INTO room_state (room, revision, cleared_revision, updated_at)
       VALUES (?, 1, ?, ?)
       ON CONFLICT(room) DO UPDATE SET
         revision = room_state.revision + 1,
         cleared_revision = CASE WHEN ? = 1 THEN room_state.revision + 1 ELSE room_state.cleared_revision END,
         updated_at = excluded.updated_at
       RETURNING revision`,
    )
    .bind(room, markCleared ? 1 : 0, now, markCleared ? 1 : 0)
    .first<{ revision: number }>();

  return Number(row?.revision ?? 1);
}

export async function listActiveItems(
  db: D1Database,
  room: string,
  limit: number,
  beforeId?: number,
  now = Date.now(),
): Promise<ItemsPageResponse> {
  const safeLimit = Math.min(50, Math.max(1, limit));
  const queryLimit = safeLimit + 1;

  const stmt =
    beforeId && beforeId > 0
      ? db
          .prepare(
            `SELECT * FROM items
             WHERE room = ? AND deleted_at IS NULL
               AND (expires_at IS NULL OR expires_at > ?)
               AND id < ?
             ORDER BY id DESC
             LIMIT ?`,
          )
          .bind(room, now, beforeId, queryLimit)
      : db
          .prepare(
            `SELECT * FROM items
             WHERE room = ? AND deleted_at IS NULL
               AND (expires_at IS NULL OR expires_at > ?)
             ORDER BY id DESC
             LIMIT ?`,
          )
          .bind(room, now, queryLimit);

  const res = await stmt.all<ItemRow>();
  const rows = res.results ?? [];
  const hasMore = rows.length > safeLimit;
  const pageRows = hasMore ? rows.slice(0, safeLimit) : rows;
  const items = pageRows.map(rowToClipItem);
  const nextBeforeId = hasMore && items.length > 0 ? items[items.length - 1].id : null;

  return { room, items, hasMore, nextBeforeId };
}

export async function getItemRowById(
  db: D1Database,
  room: string,
  id: number,
): Promise<ItemRow | null> {
  return db
    .prepare('SELECT * FROM items WHERE id = ? AND room = ? AND deleted_at IS NULL')
    .bind(id, room)
    .first<ItemRow>();
}

export async function getLatestItemRow(
  db: D1Database,
  room: string,
  now = Date.now(),
): Promise<ItemRow | null> {
  return db
    .prepare(
      `SELECT * FROM items
       WHERE room = ? AND deleted_at IS NULL
         AND (expires_at IS NULL OR expires_at > ?)
       ORDER BY id DESC
       LIMIT 1`,
    )
    .bind(room, now)
    .first<ItemRow>();
}

export async function createTextItem(
  db: D1Database,
  params: { room: string; content: string; deviceName: string; now?: number },
): Promise<ClipItem> {
  const now = params.now ?? Date.now();
  const revision = await bumpRoomRevision(db, params.room, now, false);

  const row = await db
    .prepare(
      `INSERT INTO items (
         room, revision, kind, content, file_key, thumb_key, file_name, mime_type,
         file_size, device_name, created_at, updated_at, expires_at, deleted_at
       ) VALUES (?, ?, 'text', ?, NULL, NULL, NULL, 'text/plain', 0, ?, ?, ?, NULL, NULL)
       RETURNING *`,
    )
    .bind(params.room, revision, params.content, params.deviceName, now, now)
    .first<ItemRow>();

  if (!row) {
    throw new Error('Failed to insert text item');
  }
  return rowToClipItem(row);
}

export async function createFileItem(
  db: D1Database,
  params: {
    room: string;
    kind: 'image' | 'file';
    fileKey: string;
    thumbKey: string | null;
    fileName: string;
    mimeType: string;
    fileSize: number;
    deviceName: string;
    expiresAt: number | null;
    now?: number;
  },
): Promise<ClipItem> {
  const now = params.now ?? Date.now();
  const revision = await bumpRoomRevision(db, params.room, now, false);

  const row = await db
    .prepare(
      `INSERT INTO items (
         room, revision, kind, content, file_key, thumb_key, file_name, mime_type,
         file_size, device_name, created_at, updated_at, expires_at, deleted_at
       ) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
       RETURNING *`,
    )
    .bind(
      params.room,
      revision,
      params.kind,
      params.fileKey,
      params.thumbKey,
      params.fileName,
      params.mimeType,
      params.fileSize,
      params.deviceName,
      now,
      now,
      params.expiresAt,
    )
    .first<ItemRow>();

  if (!row) {
    throw new Error('Failed to insert file item');
  }
  return rowToClipItem(row);
}

export async function updateTextItem(
  db: D1Database,
  params: { room: string; id: number; content: string; now?: number },
): Promise<ClipItem | null> {
  const now = params.now ?? Date.now();
  const existing = await getItemRowById(db, params.room, params.id);
  if (!existing || existing.kind !== 'text') {
    return null;
  }

  const revision = await bumpRoomRevision(db, params.room, now, false);
  const row = await db
    .prepare(
      `UPDATE items
       SET content = ?, revision = ?, updated_at = ?
       WHERE id = ? AND room = ? AND deleted_at IS NULL
       RETURNING *`,
    )
    .bind(params.content, revision, now, params.id, params.room)
    .first<ItemRow>();

  return row ? rowToClipItem(row) : null;
}

export async function softDeleteItem(
  db: D1Database,
  room: string,
  id: number,
  now = Date.now(),
): Promise<{ revision: number; row: ItemRow } | null> {
  const existing = await getItemRowById(db, room, id);
  if (!existing) return null;

  const revision = await bumpRoomRevision(db, room, now, false);
  await db
    .prepare(
      `UPDATE items
       SET deleted_at = ?, revision = ?, updated_at = ?, content = NULL
       WHERE id = ? AND room = ? AND deleted_at IS NULL`,
    )
    .bind(now, revision, now, id, room)
    .run();

  return { revision, row: existing };
}

export async function clearRoomItems(
  db: D1Database,
  room: string,
  now = Date.now(),
): Promise<{ revision: number; fileKeys: string[] }> {
  const keyRes = await db
    .prepare(
      `SELECT file_key, thumb_key FROM items
       WHERE room = ? AND (file_key IS NOT NULL OR thumb_key IS NOT NULL)`,
    )
    .bind(room)
    .all<{ file_key: string | null; thumb_key: string | null }>();

  const fileKeys: string[] = [];
  for (const r of keyRes.results ?? []) {
    if (r.file_key) fileKeys.push(r.file_key);
    if (r.thumb_key) fileKeys.push(r.thumb_key);
  }

  const revision = await bumpRoomRevision(db, room, now, true);
  await db.prepare('DELETE FROM items WHERE room = ?').bind(room).run();

  return { revision, fileKeys };
}

export async function getChangesSince(
  db: D1Database,
  room: string,
  since: number,
  pageSize: number,
  now = Date.now(),
): Promise<ChangesResponse> {
  const state = await getRoomState(db, room);

  if (since < state.cleared_revision) {
    const page = await listActiveItems(db, room, pageSize, undefined, now);
    return {
      room,
      revision: state.revision,
      reset: true,
      items: page.items,
      deletedIds: [],
    };
  }

  if (since >= state.revision) {
    return {
      room,
      revision: state.revision,
      reset: false,
      items: [],
      deletedIds: [],
    };
  }

  const res = await db
    .prepare(
      `SELECT * FROM items
       WHERE room = ? AND revision > ?
       ORDER BY revision ASC
       LIMIT 100`,
    )
    .bind(room, since)
    .all<ItemRow>();

  const rows = res.results ?? [];
  if (rows.length >= 100) {
    // Client is too far behind; tell it to reset cleanly with latest page.
    const page = await listActiveItems(db, room, pageSize, undefined, now);
    return {
      room,
      revision: state.revision,
      reset: true,
      items: page.items,
      deletedIds: [],
    };
  }

  const items: ClipItem[] = [];
  const deletedIds: number[] = [];

  for (const row of rows) {
    const isExpired = row.expires_at !== null && Number(row.expires_at) <= now;
    if (row.deleted_at !== null || isExpired) {
      deletedIds.push(Number(row.id));
    } else {
      items.push(rowToClipItem(row));
    }
  }

  return {
    room,
    revision: state.revision,
    reset: false,
    items,
    deletedIds,
  };
}

export async function getTotalActiveFileBytes(db: D1Database, now = Date.now()): Promise<number> {
  const row = await db
    .prepare(
      `SELECT COALESCE(SUM(file_size), 0) AS total
       FROM items
       WHERE deleted_at IS NULL
         AND kind IN ('image', 'file')
         AND (expires_at IS NULL OR expires_at > ?)`,
    )
    .bind(now)
    .first<{ total: number }>();

  return Number(row?.total ?? 0);
}
