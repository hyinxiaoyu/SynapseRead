-- Record committed managed-library file deletions inside the same SQLite
-- transaction that deletes or updates the `documents` row, so sole-connection
-- startup reconciliation can distinguish committed deletions (safe to purge
-- from `sync-staging/`) from uncommitted deletions (must be restored back to
-- `library/`), including for annotated books whose `documents` row is kept
-- (issue #225).
-- Applied exactly once by `db::migrate`, tracked through `PRAGMA user_version` (version 22).
-- Released migrations are immutable: change the schema by adding a new file.
--
-- Backup and rollback limits:
-- - Forward-only migration: advancing `PRAGMA user_version` to 22 adds one
--   small transient journal table `managed_deletion_commits` (`token`, `created_at`).
-- - Rollback: older binaries ignore unknown tables and skip `MIGRATIONS` once
--   `user_version` >= 22, though rolling back across schema upgrades should
--   still use a pre-upgrade backup.

CREATE TABLE managed_deletion_commits (
    token      TEXT PRIMARY KEY NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
