ALTER TABLE capture_jobs
    ADD COLUMN IF NOT EXISTS image_refs jsonb NOT NULL DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS audio_ref text,
    ADD COLUMN IF NOT EXISTS image_batch boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS document_title text,
    ADD COLUMN IF NOT EXISTS document_path text,
    ADD COLUMN IF NOT EXISTS document_tags jsonb NOT NULL DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS group_count integer NOT NULL DEFAULT 1,
    ADD COLUMN IF NOT EXISTS group_reason text,
    ADD COLUMN IF NOT EXISTS control_command text,
    ADD COLUMN IF NOT EXISTS control_path text,
    ADD COLUMN IF NOT EXISTS control_requested_at timestamptz,
    ADD COLUMN IF NOT EXISTS control_note integer,
    ADD COLUMN IF NOT EXISTS control_error text,
    ADD COLUMN IF NOT EXISTS active_revision text NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS control_revision text;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'capture_jobs'::regclass
               AND attname = 'images' AND NOT attisdropped AND attnotnull) THEN
        ALTER TABLE capture_jobs ALTER COLUMN images DROP NOT NULL;
    END IF;
END
$$;

ALTER TABLE capture_notes
    ADD COLUMN IF NOT EXISTS image_indexes jsonb NOT NULL DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS path text,
    ADD COLUMN IF NOT EXISTS tags jsonb NOT NULL DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS warning text,
    ADD COLUMN IF NOT EXISTS revision text NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS capture_image_window_idx ON capture_jobs (reply_to, created_at DESC)
    WHERE image_batch AND state='queued' AND attempts=0;

CREATE OR REPLACE VIEW capture_batches AS
    SELECT id, digest, original_text, video_url, reply_to, image_refs, state,
           attempts, available_at, lease_until, lease_id, warning, error, created_at
    FROM capture_jobs;
