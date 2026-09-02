-- 001_init.sql
-- Migrations-style schema. Run once at startup (see src/db.js) — an
-- IF NOT EXISTS guard makes it safe to run on every boot rather than
-- needing a separate "did we already migrate" tracking step for a
-- project this size.

CREATE TABLE IF NOT EXISTS tenants (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  api_key TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS widgets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  type TEXT NOT NULL CHECK (type IN ('signup', 'cta', 'popover')),
  title TEXT NOT NULL,
  description TEXT,
  fields_json TEXT NOT NULL,
  button_text TEXT NOT NULL DEFAULT 'Submit',
  display_options_json TEXT NOT NULL DEFAULT '{}',
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Every widget lookup in this app is scoped to a tenant — this index is
-- what keeps "list my widgets" and the tenant-isolation check fast
-- rather than a full table scan as data grows.
CREATE INDEX IF NOT EXISTS idx_widgets_tenant ON widgets(tenant_id);

CREATE TABLE IF NOT EXISTS submissions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  widget_id INTEGER NOT NULL REFERENCES widgets(id),
  tenant_id INTEGER NOT NULL REFERENCES tenants(id),
  data_json TEXT NOT NULL,
  ip TEXT,
  country TEXT,
  city TEXT,
  geo_provider TEXT,
  status TEXT NOT NULL DEFAULT 'stored' CHECK (status IN ('stored', 'spam')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Denormalized tenant_id on submissions (rather than always joining
-- through widgets) is deliberate: the dashboard's tenant-isolation
-- check and its stats queries both filter on submissions.tenant_id
-- directly, and this is the index that keeps both fast.
CREATE INDEX IF NOT EXISTS idx_submissions_tenant ON submissions(tenant_id);
CREATE INDEX IF NOT EXISTS idx_submissions_widget ON submissions(widget_id);
CREATE INDEX IF NOT EXISTS idx_submissions_created ON submissions(created_at);

CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  run_after TEXT NOT NULL DEFAULT (datetime('now')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- What the worker's poll query filters and sorts on every tick — this
-- index is the difference between "instant" and "scans every job ever
-- created" once the table has real history in it.
CREATE INDEX IF NOT EXISTS idx_jobs_status_run_after ON jobs(status, run_after);
