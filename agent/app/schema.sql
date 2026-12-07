CREATE TABLE IF NOT EXISTS capture_jobs (
    id uuid PRIMARY KEY,
    digest text UNIQUE NOT NULL,
    original_text text NOT NULL,
    video_url text NOT NULL,
    reply_to text NOT NULL,
    -- Image bytes live in the filesystem spool; this column stores SHA-256 refs.
    image_refs jsonb NOT NULL DEFAULT '[]'::jsonb,
    state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'running', 'succeeded', 'failed')),
    attempts integer NOT NULL DEFAULT 0,
    available_at timestamptz NOT NULL DEFAULT now(),
    lease_until timestamptz,
    lease_id uuid,
    document_id text,
    document_title text,
    document_path text,
    document_tags jsonb NOT NULL DEFAULT '[]'::jsonb,
    group_count integer NOT NULL DEFAULT 1,
    group_reason text,
    control_command text,
    control_path text,
    control_requested_at timestamptz,
    control_note integer,
    control_error text,
    active_revision text NOT NULL DEFAULT '',
    control_revision text,
    warning text,
    error text,
    notify_attempts integer NOT NULL DEFAULT 0,
    notify_after timestamptz,
    notified_at timestamptz,
    image_batch boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE capture_jobs ADD COLUMN IF NOT EXISTS image_batch boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS capture_image_window_idx ON capture_jobs (reply_to, created_at DESC)
    WHERE image_batch AND state='queued' AND attempts=0;
CREATE TABLE IF NOT EXISTS capture_receipts (
    digest text PRIMARY KEY,
    batch_id uuid NOT NULL REFERENCES capture_jobs(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS capture_work_idx ON capture_jobs (available_at, created_at)
    WHERE state IN ('queued', 'running');
CREATE INDEX IF NOT EXISTS capture_notify_idx ON capture_jobs (notify_after)
    WHERE notify_after IS NOT NULL AND notified_at IS NULL;

-- The compatibility table above is exposed under the domain vocabulary used by
-- the modular core. A batch can produce one or more capture_notes records.
CREATE OR REPLACE VIEW capture_batches AS
    SELECT id, digest, original_text, video_url, reply_to, image_refs, state,
           attempts, available_at, lease_until, lease_id, warning, error, created_at
    FROM capture_jobs;

CREATE TABLE IF NOT EXISTS capture_notes (
    id uuid PRIMARY KEY,
    batch_id uuid NOT NULL REFERENCES capture_jobs(id) ON DELETE CASCADE,
    note_key text NOT NULL,
    document_id text,
    title text,
    state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','succeeded','failed')),
    UNIQUE(batch_id, note_key)
);
ALTER TABLE capture_notes ADD COLUMN IF NOT EXISTS image_indexes jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE capture_notes ADD COLUMN IF NOT EXISTS path text;
ALTER TABLE capture_notes ADD COLUMN IF NOT EXISTS tags jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE capture_notes ADD COLUMN IF NOT EXISTS warning text;
ALTER TABLE capture_notes ADD COLUMN IF NOT EXISTS revision text NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS capture_assets (
    digest text PRIMARY KEY,
    spool_path text NOT NULL,
    size_bytes bigint NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
