-- Distinguish cards created directly by the reader ('own') from cards created
-- from document excerpts ('excerpt'), so own cards are never labeled "Source
-- removed" while excerpt cards whose highlight was deleted keep that indicator
-- (issue #186).
-- Applied exactly once by `db::migrate`, tracked through `PRAGMA user_version` (version 19).
-- Released migrations are immutable: change the schema by adding a new file.
--
-- Backup and rollback limits:
-- - Forward-only migration: advancing `PRAGMA user_version` to 19 adds a NOT NULL
--   column with default `'excerpt'` to `note_cards`, preserving every existing card
--   as an excerpt card.
-- - Rollback: there is no automatic down-migration. An older binary ignores the
--   column, or restore a pre-upgrade backup.

ALTER TABLE note_cards ADD COLUMN origin TEXT NOT NULL DEFAULT 'excerpt' CHECK (origin IN ('excerpt', 'own'));
