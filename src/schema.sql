-- Schema for the todo app's CRR tables — MUST mirror the client's
-- src/local-db/schema.ts column-for-column: vtodos, vtodo_groups,
-- checklists, checklist_items, checklist_checks, activity_log,
-- app_settings. (Table set originally modelled on the lab's Strapi
-- content types.) Every table is converted to a cr-sqlite "CRR"
-- (causally-consistent replicated relation) at the bottom of this
-- file so writes produce mergeable changesets.
--
-- Conventions:
--   • Primary key is `id` TEXT — an opaque, UUID-ish "documentId"
--     string, stable across syncs.
--   • Timestamps are ISO-8601 strings (TEXT). cr-sqlite doesn't care
--     about types beyond the affinity, and string comparisons are
--     lexicographic + chronological for ISO-8601.
--   • Relations are stored as the FK id (TEXT). No foreign key
--     constraints — cr-sqlite changes can land out of order during
--     sync, and rejecting an orphan write would break merge.
--   • Booleans are INTEGER 0/1 (sqlite convention).
--   • JSON-ish columns (log, location) are TEXT containing JSON.

CREATE TABLE IF NOT EXISTS vtodos (
  id              TEXT PRIMARY KEY NOT NULL,
  uid             TEXT,
  summary         TEXT NOT NULL DEFAULT '',
  description     TEXT,
  dtstart         TEXT,
  due             TEXT,
  dtstart_tz      TEXT,
  due_tz          TEXT,
  percent_complete REAL,
  duration        TEXT,
  auto_transition INTEGER NOT NULL DEFAULT 0,
  -- iCal STATUS extended with the app-only BACKLOG + BLOCKED (one column;
  -- standard iCal STATUS is derived at export). Mirrors schema.ts.
  status          TEXT NOT NULL DEFAULT 'NEEDS-ACTION',
  priority        TEXT,
  difficulty      TEXT,
  log             TEXT,
  color           TEXT,
  parent_id       TEXT,
  group_id        TEXT,
  checklist_id    TEXT,
  -- Recurrence: a cron expression on the SOURCE task; generated
  -- instances point back via `recurrence_source_id` and carry no
  -- cron of their own (so they don't recur recursively). Both null
  -- on non-recurring tasks. See app/src/local-db/recurrence.ts.
  recurrence_cron      TEXT,
  recurrence_tz        TEXT,
  recurrence_source_id TEXT,
  -- `recurrence_occurrence`: immutable canonical fire instant of an
  -- occurrence (scheduler anchor, so editing a start never shifts the
  -- schedule). `recurrence_ahead` (source): how many future occurrences
  -- to keep materialised beyond the current one (0 = current only).
  -- See app/src/local-db/recurrence.ts.
  recurrence_occurrence    TEXT,
  recurrence_ahead         INTEGER,
  created         TEXT NOT NULL DEFAULT '',
  last_modified   TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS vtodo_groups (
  id          TEXT PRIMARY KEY NOT NULL,
  name        TEXT NOT NULL DEFAULT '',
  color       TEXT,
  collapsed   INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL DEFAULT '',
  updated_at  TEXT NOT NULL DEFAULT ''
);

-- iCal CATEGORIES as a first-class entity + a many-to-many join, so
-- concurrent tag edits merge cleanly (a shared JSON list would
-- last-writer-wins). Mirrors app/src/local-db/schema.ts.
CREATE TABLE IF NOT EXISTS categories (
  id          TEXT PRIMARY KEY NOT NULL,
  name        TEXT NOT NULL DEFAULT '',
  color       TEXT,
  created_at  TEXT NOT NULL DEFAULT '',
  updated_at  TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS vtodo_categories (
  id          TEXT PRIMARY KEY NOT NULL,
  vtodo_id     TEXT NOT NULL DEFAULT '',
  category_id TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS geo_locations (
  id          TEXT PRIMARY KEY NOT NULL,
  geo         TEXT NOT NULL DEFAULT '',
  location    TEXT NOT NULL DEFAULT '',
  description TEXT,
  created_at  TEXT NOT NULL DEFAULT '',
  updated_at  TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS vtodo_geo_locations (
  id          TEXT PRIMARY KEY NOT NULL,
  vtodo_id     TEXT NOT NULL DEFAULT '',
  geo_location_id TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS checklists (
  id          TEXT PRIMARY KEY NOT NULL,
  name        TEXT NOT NULL DEFAULT '',
  description TEXT,
  color       TEXT,
  archived    INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL DEFAULT '',
  updated_at  TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS checklist_items (
  id           TEXT PRIMARY KEY NOT NULL,
  checklist_id TEXT NOT NULL DEFAULT '',
  label        TEXT NOT NULL DEFAULT '',
  description  TEXT,
  weight       INTEGER NOT NULL DEFAULT 1,
  position     INTEGER NOT NULL DEFAULT 0,
  input_type   TEXT NOT NULL DEFAULT 'check',
  unit         TEXT,
  min_value    REAL,
  max_value    REAL,
  step_value   REAL,
  aggregation  TEXT NOT NULL DEFAULT 'last_wins',
  goal         REAL,
  created_at   TEXT NOT NULL DEFAULT '',
  updated_at   TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS checklist_checks (
  id                TEXT PRIMARY KEY NOT NULL,
  vtodo_id           TEXT NOT NULL DEFAULT '',
  checklist_item_id TEXT NOT NULL DEFAULT '',
  checked_at        TEXT NOT NULL DEFAULT '',
  points            REAL NOT NULL DEFAULT 0,
  value_num         REAL,
  -- "Not applicable" marker (1) vs a real check (0). Mirrors the app's
  -- src/local-db/schema.ts. Excludes the item from the run's % client-side.
  na                INTEGER NOT NULL DEFAULT 0,
  created_at        TEXT NOT NULL DEFAULT ''
);

-- Append-only activity feed: one row per task event (creation, state
-- change, …). Distinct rows merge cleanly under cr-sqlite, unlike the
-- per-task `vtodos.log` JSON column (last-writer-wins).
CREATE TABLE IF NOT EXISTS activity_log (
  id          TEXT PRIMARY KEY NOT NULL,
  vtodo_id     TEXT NOT NULL DEFAULT '',
  type        TEXT NOT NULL DEFAULT '',
  state       TEXT,
  warning     TEXT,
  detail      TEXT,
  created_at  TEXT NOT NULL DEFAULT ''
);

-- Per-user app settings — one row keyed by a fixed sentinel id ('me')
-- per per-user DB. `data` is the JSON-encoded UserSettings blob
-- (last-writer-wins on the blob). Mirrors app/src/local-db/schema.ts.
CREATE TABLE IF NOT EXISTS app_settings (
  id          TEXT PRIMARY KEY NOT NULL,
  data        TEXT NOT NULL DEFAULT '{}',
  updated_at  TEXT NOT NULL DEFAULT ''
);

-- Convert each table to a CRR. Idempotent — `crsql_as_crr` is a no-op
-- on a table that's already been converted. Must be run AFTER the
-- table exists and BEFORE any rows are inserted that you want
-- replicated.
SELECT crsql_as_crr('vtodos');
SELECT crsql_as_crr('vtodo_groups');
SELECT crsql_as_crr('categories');
SELECT crsql_as_crr('vtodo_categories');
SELECT crsql_as_crr('geo_locations');
SELECT crsql_as_crr('vtodo_geo_locations');
SELECT crsql_as_crr('checklists');
SELECT crsql_as_crr('checklist_items');
SELECT crsql_as_crr('checklist_checks');
SELECT crsql_as_crr('activity_log');
SELECT crsql_as_crr('app_settings');
