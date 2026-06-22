-- Schema for the todo app's CRR tables — MUST mirror the client's
-- src/local-db/schema.ts column-for-column: vtodos, vtodo_recurrences,
-- vtodo_alarms, vtodo_groups, categories, vtodo_categories,
-- geo_locations, vtodo_geo_locations, checklists, checklist_items,
-- checklist_checks, activity_log, app_settings. (Table set originally
-- modelled on the lab's Strapi content types.) Every table is converted
-- to a cr-sqlite "CRR" (causally-consistent replicated relation) at the
-- bottom of this file so writes produce mergeable changesets.
--
-- Conventions:
--   • Primary key is `id` TEXT — an opaque, UUID-ish "documentId"
--     string, stable across syncs.
--   • Timestamps are ISO-8601 strings (TEXT). cr-sqlite doesn't care
--     about types beyond the affinity, and string comparisons are
--     lexicographic + chronological for ISO-8601. The audit timestamps
--     use the iCal property names `created` / `last_modified` on every
--     table (matching VTODO's CREATED / LAST-MODIFIED).
--   • Relations are stored as the FK id (TEXT). No foreign key
--     constraints — cr-sqlite changes can land out of order during
--     sync, and rejecting an orphan write would break merge.
--   • Booleans are INTEGER 0/1 (sqlite convention).
--   • JSON-ish columns (e.g. `log`) are TEXT containing JSON. iCal
--     LOCATION + GEO live in the geo_locations table, not as columns.

CREATE TABLE IF NOT EXISTS vtodos (
  id              TEXT PRIMARY KEY NOT NULL,
  uid             TEXT,
  summary         TEXT NOT NULL DEFAULT '',
  description     TEXT,
  -- iCal URL: a single link associated with the todo. Mirrors schema.ts.
  url             TEXT,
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
  -- iCal COMPLETED: instant the todo was marked done (ISO), distinct from
  -- DUE. Set/cleared as status crosses COMPLETED. Mirrors schema.ts.
  completed       TEXT,
  priority        TEXT,
  difficulty      TEXT,
  log             TEXT,
  color           TEXT,
  parent_id       TEXT,
  group_id        TEXT,
  checklist_id    TEXT,
  -- Recurrence (v2): the rule + shape template live on the
  -- vtodo_recurrences master; a task carries only the two columns tying it
  -- back. `recurrence_series_id` → the master this row is an occurrence of
  -- (set on every occurrence incl. the first; null on non-recurring).
  -- `recurrence_occurrence_at` is the immutable canonical fire instant (the
  -- scheduler's anchor + EXDATE match key). Mirrors schema.ts. See
  -- app/src/local-db/recurrence.ts.
  recurrence_series_id     TEXT,
  recurrence_occurrence_at    TEXT,
  created         TEXT NOT NULL DEFAULT '',
  last_modified   TEXT NOT NULL DEFAULT ''
);

-- Recurrence MASTER — owns the repeat rule + shape template; mirrors the
-- client's vtodo_recurrences. See app/src/local-db/recurrence.ts.
-- NOTE: the shape columns below (summary…checklist_id) deliberately
-- duplicate vtodos — they are the template cloned onto each occurrence by
-- insertInstance() in recurrence.ts. Adding a *templated* field means
-- touching vtodos, this table, AND that clone site.
CREATE TABLE IF NOT EXISTS vtodo_recurrences (
  id            TEXT PRIMARY KEY NOT NULL,
  rrule         TEXT NOT NULL DEFAULT '',
  tz            TEXT,
  dtstart       TEXT NOT NULL DEFAULT '',
  duration      TEXT,
  ahead         INTEGER,
  exdates       TEXT,
  summary       TEXT NOT NULL DEFAULT '',
  description   TEXT,
  dtstart_tz    TEXT,
  due_tz        TEXT,
  priority      TEXT,
  difficulty    TEXT,
  color         TEXT,
  group_id      TEXT,
  checklist_id  TEXT,
  created    TEXT NOT NULL DEFAULT '',
  last_modified    TEXT NOT NULL DEFAULT ''
);

-- iCal VALARM (reminders) — one CRR row per reminder, keyed by vtodo_id.
-- `trigger_spec` is the iCal TRIGGER (signed ISO DURATION relative to
-- START/END, or absolute ISO datetime when `related` is NULL); `fired_at`
-- is the delivery instant (NULL = pending, replicated to dedup across
-- devices). Mirrors app/src/local-db/schema.ts. See app/src/local-db/alarms.ts.
CREATE TABLE IF NOT EXISTS vtodo_alarms (
  id           TEXT PRIMARY KEY NOT NULL,
  vtodo_id     TEXT NOT NULL DEFAULT '',
  trigger_spec TEXT NOT NULL DEFAULT '',
  related      TEXT,
  action       TEXT NOT NULL DEFAULT 'DISPLAY',
  description  TEXT,
  fired_at     TEXT,
  created   TEXT NOT NULL DEFAULT '',
  last_modified   TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS vtodo_groups (
  id          TEXT PRIMARY KEY NOT NULL,
  name        TEXT NOT NULL DEFAULT '',
  color       TEXT,
  collapsed   INTEGER NOT NULL DEFAULT 0,
  created  TEXT NOT NULL DEFAULT '',
  last_modified  TEXT NOT NULL DEFAULT ''
);

-- iCal CATEGORIES as a first-class entity + a many-to-many join, so
-- concurrent tag edits merge cleanly (a shared JSON list would
-- last-writer-wins). Mirrors app/src/local-db/schema.ts.
CREATE TABLE IF NOT EXISTS categories (
  id          TEXT PRIMARY KEY NOT NULL,
  name        TEXT NOT NULL DEFAULT '',
  color       TEXT,
  created  TEXT NOT NULL DEFAULT '',
  last_modified  TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS vtodo_categories (
  id          TEXT PRIMARY KEY NOT NULL,
  vtodo_id     TEXT NOT NULL DEFAULT '',
  category_id TEXT NOT NULL DEFAULT '',
  created  TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS geo_locations (
  id          TEXT PRIMARY KEY NOT NULL,
  geo         TEXT NOT NULL DEFAULT '',
  location    TEXT NOT NULL DEFAULT '',
  description TEXT,
  created  TEXT NOT NULL DEFAULT '',
  last_modified  TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS vtodo_geo_locations (
  id          TEXT PRIMARY KEY NOT NULL,
  vtodo_id     TEXT NOT NULL DEFAULT '',
  geo_location_id TEXT NOT NULL DEFAULT '',
  created  TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS checklists (
  id          TEXT PRIMARY KEY NOT NULL,
  name        TEXT NOT NULL DEFAULT '',
  description TEXT,
  color       TEXT,
  archived    INTEGER NOT NULL DEFAULT 0,
  created  TEXT NOT NULL DEFAULT '',
  last_modified  TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS checklist_items (
  id           TEXT PRIMARY KEY NOT NULL,
  checklist_id TEXT NOT NULL DEFAULT '',
  label        TEXT NOT NULL DEFAULT '',
  description  TEXT,
  weight       INTEGER NOT NULL DEFAULT 0,
  position     INTEGER NOT NULL DEFAULT 0,
  input_type   TEXT NOT NULL DEFAULT 'check',
  unit         TEXT,
  min_value    REAL,
  max_value    REAL,
  step_value   REAL,
  aggregation  TEXT NOT NULL DEFAULT 'last_wins',
  goal         REAL,
  created   TEXT NOT NULL DEFAULT '',
  last_modified   TEXT NOT NULL DEFAULT ''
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
  created        TEXT NOT NULL DEFAULT ''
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
  created  TEXT NOT NULL DEFAULT ''
);

-- Per-user app settings — one row keyed by a fixed sentinel id ('me')
-- per per-user DB. `data` is the JSON-encoded UserSettings blob
-- (last-writer-wins on the blob). Mirrors app/src/local-db/schema.ts.
CREATE TABLE IF NOT EXISTS app_settings (
  id          TEXT PRIMARY KEY NOT NULL,
  data        TEXT NOT NULL DEFAULT '{}',
  last_modified  TEXT NOT NULL DEFAULT ''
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
SELECT crsql_as_crr('vtodo_recurrences');
SELECT crsql_as_crr('vtodo_alarms');
