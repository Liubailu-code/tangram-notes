CREATE TABLE IF NOT EXISTS capture_jobs (
    id uuid PRIMARY KEY,
    digest text UNIQUE NOT NULL,
    original_text text NOT NULL,
    video_url text NOT NULL,
    reply_to text NOT NULL,
    images bytea[] NOT NULL,
    state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'running', 'succeeded', 'failed')),
    attempts integer NOT NULL DEFAULT 0,
    available_at timestamptz NOT NULL DEFAULT now(),
    lease_until timestamptz,
    lease_id uuid,
    document_id text,
    warning text,
    error text,
    notify_attempts integer NOT NULL DEFAULT 0,
    notify_after timestamptz,
    notified_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS capture_work_idx ON capture_jobs (available_at, created_at)
    WHERE state IN ('queued', 'running');
CREATE INDEX IF NOT EXISTS capture_notify_idx ON capture_jobs (notify_after)
    WHERE notify_after IS NOT NULL AND notified_at IS NULL;
