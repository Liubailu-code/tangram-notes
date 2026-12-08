CREATE TABLE IF NOT EXISTS capture_batches (
    id TEXT PRIMARY KEY,
    digest TEXT NOT NULL UNIQUE,
    original_text TEXT NOT NULL DEFAULT '',
    video_url TEXT NOT NULL DEFAULT '',
    reply_to TEXT NOT NULL DEFAULT '',
    image_refs TEXT NOT NULL DEFAULT '[]',
    audio_ref TEXT,
    state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','running','succeeded','failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    available_at REAL NOT NULL,
    lease_until REAL,
    lease_id TEXT,
    document_id TEXT,
    document_title TEXT,
    document_path TEXT,
    document_tags TEXT NOT NULL DEFAULT '[]',
    group_count INTEGER NOT NULL DEFAULT 1,
    group_reason TEXT,
    control_command TEXT,
    control_path TEXT,
    control_requested_at REAL,
    control_note INTEGER,
    control_error TEXT,
    active_revision TEXT NOT NULL DEFAULT '',
    control_revision TEXT,
    warning TEXT,
    error TEXT,
    notify_attempts INTEGER NOT NULL DEFAULT 0,
    notify_after REAL,
    notified_at REAL,
    image_batch INTEGER NOT NULL DEFAULT 0,
    created_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS capture_work_idx ON capture_batches (available_at, created_at)
    WHERE state IN ('queued', 'running');
CREATE INDEX IF NOT EXISTS capture_notify_idx ON capture_batches (notify_after)
    WHERE notify_after IS NOT NULL AND notified_at IS NULL;
CREATE TABLE IF NOT EXISTS capture_receipts (
    digest TEXT PRIMARY KEY,
    batch_id TEXT NOT NULL REFERENCES capture_batches(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS capture_notes (
    id TEXT PRIMARY KEY,
    batch_id TEXT NOT NULL REFERENCES capture_batches(id) ON DELETE CASCADE,
    note_key TEXT NOT NULL,
    document_id TEXT,
    title TEXT,
    image_indexes TEXT NOT NULL DEFAULT '[]',
    path TEXT,
    tags TEXT NOT NULL DEFAULT '[]',
    warning TEXT,
    revision TEXT NOT NULL DEFAULT '',
    state TEXT NOT NULL DEFAULT 'pending',
    UNIQUE(batch_id, note_key)
);
CREATE TABLE IF NOT EXISTS capture_assets (
    digest TEXT PRIMARY KEY,
    spool_path TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
