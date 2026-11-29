-- Ephemeral edge deletion snapshots for session Undo Delete (issue #183).
-- Applied exactly once by `db::migrate`, tracked through `PRAGMA user_version` (version 20).
-- Released migrations are immutable: change the schema by adding a new file.

CREATE TABLE deleted_edge_snapshots (
    edge_id       TEXT PRIMARY KEY NOT NULL,
    snapshot_json TEXT NOT NULL,
    deleted_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
