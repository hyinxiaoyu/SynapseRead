-- Store per-book bilingual language swap preference for EPUB documents (issue #277).
-- Applied exactly once by `db::migrate`, tracked through `PRAGMA user_version` (version 26).
-- Released migrations are immutable: change the schema by adding a new file.
--
-- When `epub_bilingual_swapped` is 1, SynapseRead swaps the detected original and
-- translation languages for that EPUB (for example when a book places translations
-- above the original or when a reader prefers to hide the other language).
--
-- Backup and rollback limits:
-- - Forward-only migration: advancing `PRAGMA user_version` to 26 adds one NOT NULL
--   column with default 0 to `documents` without altering existing rows.
-- - Rollback: there is no automatic down-migration. An older binary does not select
--   the column and treats every book as unswapped, or restore a pre-upgrade backup.

ALTER TABLE documents
    ADD COLUMN epub_bilingual_swapped INTEGER NOT NULL DEFAULT 0
    CHECK (epub_bilingual_swapped IN (0, 1));
