-- Record the source file's SHA-256 hash when an annotation or bookmark is
-- anchored, so content-changing relinks can detect drifted anchors across
-- sessions and relinking back to the original file restores them (issue #181).
-- Applied exactly once by `db::migrate`, tracked through `PRAGMA user_version` (version 21).
-- Released migrations are immutable: change the schema by adding a new file.
--
-- Backup and rollback limits:
-- - Forward-only migration: advancing `PRAGMA user_version` to 21 adds nullable
--   `source_file_hash` to `annotations` and rebuilds `bookmarks` with nullable
--   `source_file_hash`, soft-delete `deleted_at`, and version-scoped uniqueness
--   `(document_id, location_key, COALESCE(source_file_hash, '')) WHERE deleted_at IS NULL`.
-- - Pre-v21 rows keep `source_file_hash = NULL` (unknown provenance) instead of
--   backfilling from `documents.file_hash`, because an older binary may have
--   already relinked a document to different bytes before upgrade. Readers
--   verify unknown-provenance rows against the current file on open.
-- - Rollback: there is no automatic down-migration. Because this migration
--   rebuilds `bookmarks` with a version-scoped partial unique index in place of
--   the previous `UNIQUE (document_id, location_key)` constraint, older binaries
--   cannot write bookmarks against a v21 database (their `ON CONFLICT
--   (document_id, location_key)` clause will fail). Rolling back to a pre-v21
--   binary requires restoring a pre-upgrade database backup.

ALTER TABLE annotations ADD COLUMN source_file_hash TEXT;

CREATE TABLE bookmarks_new (
    id                  TEXT PRIMARY KEY NOT NULL,
    document_id         TEXT NOT NULL REFERENCES documents (id) ON DELETE CASCADE,
    anchor_type         TEXT NOT NULL CHECK (anchor_type IN ('pdf', 'epub', 'txt', 'md')),
    anchor_payload_json TEXT NOT NULL,
    location_key        TEXT NOT NULL,
    label               TEXT NOT NULL,
    created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    source_file_hash    TEXT,
    deleted_at          TEXT
);

INSERT INTO bookmarks_new (
    id, document_id, anchor_type, anchor_payload_json,
    location_key, label, created_at, source_file_hash, deleted_at
)
SELECT
    id, document_id, anchor_type, anchor_payload_json,
    location_key, label, created_at, NULL, NULL
FROM bookmarks;

DROP TABLE bookmarks;
ALTER TABLE bookmarks_new RENAME TO bookmarks;

CREATE INDEX idx_bookmarks_document ON bookmarks (document_id);
CREATE UNIQUE INDEX idx_bookmarks_document_location_hash
    ON bookmarks (document_id, location_key, COALESCE(source_file_hash, ''))
    WHERE deleted_at IS NULL;
