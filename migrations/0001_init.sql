-- Room monotonic revision counter for incremental sync
CREATE TABLE IF NOT EXISTS room_state (
  room TEXT PRIMARY KEY,
  revision INTEGER NOT NULL DEFAULT 0,
  cleared_revision INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

-- Clipboard items (text, image, file)
CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  room TEXT NOT NULL DEFAULT 'default',
  revision INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('text', 'image', 'file')),
  content TEXT,
  file_key TEXT,
  thumb_key TEXT,
  file_name TEXT,
  mime_type TEXT,
  file_size INTEGER NOT NULL DEFAULT 0,
  device_name TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER,
  deleted_at INTEGER
);

-- Fast incremental sync: fetch changes since a given revision
CREATE INDEX IF NOT EXISTS idx_items_room_rev ON items(room, revision);

-- Fast active item listing (newest first)
CREATE INDEX IF NOT EXISTS idx_items_room_active ON items(room, deleted_at, id DESC);

-- Fast Cron expiry sweep & quota calculation
CREATE INDEX IF NOT EXISTS idx_items_expires ON items(expires_at)
  WHERE expires_at IS NOT NULL AND deleted_at IS NULL;

-- Fast tombstone pruning
CREATE INDEX IF NOT EXISTS idx_items_deleted ON items(deleted_at)
  WHERE deleted_at IS NOT NULL;
