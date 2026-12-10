-- Persistent LAN sync receiver address history (#243) and opt-in trusted
-- device pairing records (#244, ADR 0008).
-- Applied exactly once by `db::migrate`, tracked through `PRAGMA user_version` (version 23).
-- Released migrations are immutable: change the schema by adding a new file.
--
-- Backup and rollback limits:
-- - Forward-only migration: advancing `PRAGMA user_version` to 23 adds four
--   self-contained LAN sync tables (`lan_device_identity`,
--   `lan_recent_source_addresses`, `lan_trusted_receivers`, and
--   `lan_saved_source_pairings`).
-- - Rollback: older binaries ignore unknown tables and skip `MIGRATIONS` once
--   `user_version` >= 23, though rolling back across schema upgrades should
--   still use a pre-upgrade backup.

CREATE TABLE lan_device_identity (
    id         INTEGER PRIMARY KEY CHECK (id = 1),
    device_id  TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE lan_recent_source_addresses (
    endpoint          TEXT PRIMARY KEY NOT NULL,
    address           TEXT NOT NULL,
    last_used_seq     INTEGER NOT NULL,
    last_connected_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX idx_lan_recent_source_addresses_order
    ON lan_recent_source_addresses (last_used_seq DESC);

CREATE TABLE lan_trusted_receivers (
    pairing_id                TEXT PRIMARY KEY NOT NULL,
    receiver_device_id        TEXT NOT NULL UNIQUE,
    public_key_b64            TEXT NOT NULL,
    allow_code_free_reconnect INTEGER NOT NULL DEFAULT 0 CHECK (allow_code_free_reconnect IN (0, 1)),
    retention_days            INTEGER NOT NULL CHECK (retention_days > 0),
    paired_at_ms              INTEGER NOT NULL,
    expires_at_ms             INTEGER NOT NULL,
    last_connected_at_ms      INTEGER NOT NULL,
    last_peer_ip              TEXT NOT NULL
);

CREATE INDEX idx_lan_trusted_receivers_connected
    ON lan_trusted_receivers (last_connected_at_ms DESC);

CREATE TABLE lan_saved_source_pairings (
    source_id            TEXT PRIMARY KEY NOT NULL,
    pairing_id           TEXT NOT NULL,
    receiver_device_id   TEXT NOT NULL,
    private_key_b64      TEXT NOT NULL,
    paired_at_ms         INTEGER NOT NULL,
    last_connected_at_ms INTEGER NOT NULL
);

CREATE INDEX idx_lan_saved_source_pairings_connected
    ON lan_saved_source_pairings (last_connected_at_ms DESC);
