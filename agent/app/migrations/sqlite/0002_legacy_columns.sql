ALTER TABLE capture_batches ADD COLUMN document_title TEXT;
ALTER TABLE capture_batches ADD COLUMN document_path TEXT;
ALTER TABLE capture_batches ADD COLUMN document_tags TEXT NOT NULL DEFAULT '[]';
ALTER TABLE capture_batches ADD COLUMN group_count INTEGER NOT NULL DEFAULT 1;
ALTER TABLE capture_batches ADD COLUMN group_reason TEXT;
ALTER TABLE capture_batches ADD COLUMN control_command TEXT;
ALTER TABLE capture_batches ADD COLUMN control_path TEXT;
ALTER TABLE capture_batches ADD COLUMN control_requested_at REAL;
ALTER TABLE capture_batches ADD COLUMN control_note INTEGER;
ALTER TABLE capture_batches ADD COLUMN control_error TEXT;
ALTER TABLE capture_batches ADD COLUMN active_revision TEXT NOT NULL DEFAULT '';
ALTER TABLE capture_batches ADD COLUMN control_revision TEXT;
ALTER TABLE capture_batches ADD COLUMN audio_ref TEXT;
ALTER TABLE capture_batches ADD COLUMN image_batch INTEGER NOT NULL DEFAULT 0;

ALTER TABLE capture_notes ADD COLUMN image_indexes TEXT NOT NULL DEFAULT '[]';
ALTER TABLE capture_notes ADD COLUMN path TEXT;
ALTER TABLE capture_notes ADD COLUMN tags TEXT NOT NULL DEFAULT '[]';
ALTER TABLE capture_notes ADD COLUMN warning TEXT;
ALTER TABLE capture_notes ADD COLUMN revision TEXT NOT NULL DEFAULT '';

UPDATE capture_batches SET state='queued' WHERE state IS NULL;
UPDATE capture_batches SET attempts=0 WHERE attempts IS NULL;
CREATE INDEX IF NOT EXISTS capture_image_window_idx ON capture_batches (reply_to, created_at DESC)
    WHERE image_batch=1 AND state='queued' AND attempts=0;
