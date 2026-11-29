-- Record the source file's SHA-256 hash when an annotation or bookmark is
-- anchored, so content-changing relinks can detect drifted anchors across
-- sessions and relinking back to the original file restores them (issue #181).
-- Applied exactly once by `db::migrate`, tracked through `PRAGMA user_version` (version 21).
-- Released migrations are immutable: change the schema by adding a new file.
--
-- Backup and rollback limits:
-- - Forward-only migration: advancing `PRAGMA user_version` to 21 adds nullable
--   `source_file_hash` columns to `annotations` and `bookmarks` and backfills
--   existing rows from `documents.file_hash`.
-- - Rollback: there is no automatic down-migration. An older binary ignores the
--   extra columns, or restore a pre-upgrade backup.

ALTER TABLE annotations ADD COLUMN source_file_hash TEXT;
ALTER TABLE bookmarks ADD COLUMN source_file_hash TEXT;

UPDATE annotations
SET source_file_hash = (SELECT file_hash FROM documents WHERE documents.id = annotations.document_id)
WHERE source_file_hash IS NULL;

UPDATE bookmarks
SET source_file_hash = (SELECT file_hash FROM documents WHERE documents.id = bookmarks.document_id)
WHERE source_file_hash IS NULL;
