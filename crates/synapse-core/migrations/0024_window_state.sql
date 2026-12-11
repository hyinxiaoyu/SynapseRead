-- Persist main window size, position, display, and maximized state across launches (issue #219).
-- Applied exactly once by `db::migrate`, tracked through `PRAGMA user_version` (version 24).
-- Released migrations are immutable: change the schema by adding a new file.
--
-- Backup and rollback limits:
-- - Forward-only migration: advancing `PRAGMA user_version` to 24 adds the singleton
--   `window_state` table for native desktop window placement.
-- - Rollback: older binaries ignore unknown tables and skip `MIGRATIONS` once
--   `user_version` >= 24, though rolling back across schema upgrades should
--   still use a pre-upgrade backup.

CREATE TABLE window_state (
    id             INTEGER PRIMARY KEY CHECK (id = 1),
    x              INTEGER NOT NULL,
    y              INTEGER NOT NULL,
    width          INTEGER NOT NULL CHECK (width > 0),
    height         INTEGER NOT NULL CHECK (height > 0),
    maximized      INTEGER NOT NULL DEFAULT 0 CHECK (maximized IN (0, 1)),
    display_name   TEXT,
    display_x      INTEGER,
    display_y      INTEGER,
    display_width  INTEGER CHECK (display_width IS NULL OR display_width > 0),
    display_height INTEGER CHECK (display_height IS NULL OR display_height > 0),
    updated_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
