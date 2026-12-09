-- Timekeeper schema for Cloudflare D1 (SQLite).
-- Hierarchy: Client > Engagement > Work Type > Task.
-- Money is stored in cents (INTEGER) and durations in whole minutes (INTEGER)
-- so totals never drift from floating-point rounding.

PRAGMA foreign_keys = ON;

-- People who can sign in. Email must match their Microsoft 365 sign-in.
CREATE TABLE users (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  email             TEXT    NOT NULL UNIQUE COLLATE NOCASE,
  name              TEXT    NOT NULL,
  role              TEXT    NOT NULL DEFAULT 'contractor' CHECK (role IN ('admin', 'contractor')),
  active            INTEGER NOT NULL DEFAULT 1,
  reminders_enabled INTEGER NOT NULL DEFAULT 1,
  created_at        TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE clients (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  name                  TEXT    NOT NULL UNIQUE COLLATE NOCASE,
  bill_rate_cents       INTEGER NOT NULL DEFAULT 0,
  -- Billing increment in minutes: 1 = exact, 6 = tenth of an hour, 15 = quarter hour.
  rounding_minutes      INTEGER NOT NULL DEFAULT 15 CHECK (rounding_minutes IN (1, 6, 15)),
  -- 'combined' = one invoice per month with a section per engagement; 'per_engagement' = one invoice each.
  invoice_layout        TEXT    NOT NULL DEFAULT 'combined' CHECK (invoice_layout IN ('combined', 'per_engagement')),
  qbo_customer_id       TEXT,
  qbo_customer_name     TEXT,
  active                INTEGER NOT NULL DEFAULT 1,
  created_at            TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- One body of work for a client (a SOW, budget or PO). Carries the billing terms.
CREATE TABLE engagements (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  client_id             INTEGER NOT NULL REFERENCES clients(id),
  name                  TEXT    NOT NULL,
  po_code               TEXT,
  billing_model         TEXT    NOT NULL DEFAULT 'hourly' CHECK (billing_model IN ('hourly', 'fixed_fee')),
  bill_rate_cents       INTEGER,            -- overrides the client rate when set
  rounding_minutes      INTEGER CHECK (rounding_minutes IS NULL OR rounding_minutes IN (1, 6, 15)),
  monthly_fee_cents     INTEGER,            -- fixed_fee only
  target_margin_pct     REAL,               -- fixed_fee only, e.g. 20 for 20%
  shadow_rate_cents     INTEGER,            -- fixed_fee only, the "think of it as $X/hour" figure
  budget_hours          REAL,               -- optional monthly budget for hourly engagements
  budget_cents          INTEGER,            -- optional monthly dollar budget for hourly engagements
  start_date            TEXT,
  end_date              TEXT,
  active                INTEGER NOT NULL DEFAULT 1,
  created_at            TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (client_id, name)
);
CREATE INDEX idx_engagements_client ON engagements(client_id);

CREATE TABLE work_types (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  name             TEXT    NOT NULL UNIQUE COLLATE NOCASE,
  qbo_item_id      TEXT,
  qbo_item_name    TEXT,
  active           INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE tasks (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  work_type_id     INTEGER NOT NULL REFERENCES work_types(id),
  name             TEXT    NOT NULL,
  active           INTEGER NOT NULL DEFAULT 1,
  UNIQUE (work_type_id, name)
);
CREATE INDEX idx_tasks_work_type ON tasks(work_type_id);

-- Which work types are offered on an engagement, with an optional bill rate override.
CREATE TABLE engagement_work_types (
  engagement_id    INTEGER NOT NULL REFERENCES engagements(id),
  work_type_id     INTEGER NOT NULL REFERENCES work_types(id),
  bill_rate_cents  INTEGER,
  PRIMARY KEY (engagement_id, work_type_id)
);

-- Contractor pay rates. engagement_id NULL = applies to every engagement for the client.
CREATE TABLE pay_rates (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id          INTEGER NOT NULL REFERENCES users(id),
  client_id        INTEGER NOT NULL REFERENCES clients(id),
  engagement_id    INTEGER REFERENCES engagements(id),
  rate_cents       INTEGER NOT NULL,
  UNIQUE (user_id, client_id, engagement_id)
);
CREATE UNIQUE INDEX idx_pay_rates_client_level ON pay_rates(user_id, client_id) WHERE engagement_id IS NULL;

CREATE TABLE time_entries (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id              INTEGER NOT NULL REFERENCES users(id),
  work_date            TEXT    NOT NULL,          -- YYYY-MM-DD in the company time zone
  engagement_id        INTEGER NOT NULL REFERENCES engagements(id),
  work_type_id         INTEGER NOT NULL REFERENCES work_types(id),
  task_id              INTEGER NOT NULL REFERENCES tasks(id),
  start_time           TEXT,                      -- HH:MM, optional
  end_time             TEXT,                      -- HH:MM, optional
  minutes              INTEGER NOT NULL CHECK (minutes > 0 AND minutes <= 1440),
  notes                TEXT    NOT NULL DEFAULT '',
  billable             INTEGER NOT NULL DEFAULT 1,
  bill_rate_cents      INTEGER NOT NULL DEFAULT 0, -- snapshot at save
  pay_rate_cents       INTEGER NOT NULL DEFAULT 0, -- snapshot at save
  bill_minutes_override INTEGER,                  -- admin write-down during month-end review
  is_late              INTEGER NOT NULL DEFAULT 0, -- saved more than late_after_days after work_date
  from_timer           INTEGER NOT NULL DEFAULT 0,
  long_timer           INTEGER NOT NULL DEFAULT 0, -- timer ran past the long-timer threshold
  status               TEXT    NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'billed')),
  invoice_id           INTEGER REFERENCES invoices(id),
  source               TEXT    NOT NULL DEFAULT 'app' CHECK (source IN ('app', 'minutedock')),
  import_key           TEXT    UNIQUE,
  created_at           TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at           TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX idx_time_user_date ON time_entries(user_id, work_date);
CREATE INDEX idx_time_date ON time_entries(work_date);
CREATE INDEX idx_time_engagement_date ON time_entries(engagement_id, work_date);
CREATE INDEX idx_time_task ON time_entries(task_id);

-- One running timer per person, stored server-side so it follows them across tabs and devices.
CREATE TABLE timers (
  user_id          INTEGER PRIMARY KEY REFERENCES users(id),
  engagement_id    INTEGER NOT NULL REFERENCES engagements(id),
  work_type_id     INTEGER NOT NULL REFERENCES work_types(id),
  task_id          INTEGER NOT NULL REFERENCES tasks(id),
  notes            TEXT    NOT NULL DEFAULT '',
  started_at       TEXT    NOT NULL,
  long_alert_sent  INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE expenses (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id            INTEGER NOT NULL REFERENCES users(id),
  expense_date       TEXT    NOT NULL,
  engagement_id      INTEGER NOT NULL REFERENCES engagements(id),
  category           TEXT    NOT NULL CHECK (category IN ('mileage', 'airfare', 'lodging', 'meals', 'other')),
  amount_cents       INTEGER NOT NULL CHECK (amount_cents >= 0),
  miles              REAL,
  mileage_rate_cents REAL,
  receipt_key        TEXT,
  receipt_name       TEXT,
  rebillable         INTEGER NOT NULL DEFAULT 1,   -- billed on to the client
  reimbursable       INTEGER NOT NULL DEFAULT 1,   -- paid back to the contractor
  notes              TEXT    NOT NULL DEFAULT '',
  status             TEXT    NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'billed')),
  invoice_id         INTEGER REFERENCES invoices(id),
  created_at         TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at         TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX idx_expenses_user_date ON expenses(user_id, expense_date);
CREATE INDEX idx_expenses_engagement_date ON expenses(engagement_id, expense_date);

-- Month periods. A missing row means the month is open.
CREATE TABLE periods (
  month            TEXT PRIMARY KEY,                -- YYYY-MM
  status           TEXT NOT NULL CHECK (status IN ('open', 'closed')),
  closed_by        INTEGER REFERENCES users(id),
  closed_at        TEXT,
  reopened_by      INTEGER REFERENCES users(id),
  reopened_at      TEXT,
  reopen_reason    TEXT
);

-- Admin unlocks that let a contractor edit a date outside the entry window.
CREATE TABLE unlocks (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id          INTEGER NOT NULL REFERENCES users(id),
  work_date        TEXT    NOT NULL,
  reason           TEXT    NOT NULL,
  expires_at       TEXT    NOT NULL,
  created_by       INTEGER NOT NULL REFERENCES users(id),
  created_at       TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX idx_unlocks_user_date ON unlocks(user_id, work_date);

-- Draft invoices pushed to QuickBooks Online.
CREATE TABLE invoices (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  client_id        INTEGER NOT NULL REFERENCES clients(id),
  engagement_id    INTEGER REFERENCES engagements(id), -- set when the client uses per-engagement invoices
  month            TEXT    NOT NULL,
  total_cents      INTEGER NOT NULL,
  qbo_invoice_id   TEXT,
  qbo_doc_number   TEXT,
  source           TEXT    NOT NULL DEFAULT 'app' CHECK (source IN ('app', 'minutedock')),
  pushed_by        INTEGER REFERENCES users(id),
  pushed_at        TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX idx_invoices_month ON invoices(month);

-- Erin's sign-off that a contractor's invoice matches their logged hours.
CREATE TABLE contractor_approvals (
  user_id          INTEGER NOT NULL REFERENCES users(id),
  month            TEXT    NOT NULL,
  hours            REAL    NOT NULL,
  pay_cents        INTEGER NOT NULL,
  expense_cents    INTEGER NOT NULL,
  note             TEXT    NOT NULL DEFAULT '',
  approved_by      INTEGER NOT NULL REFERENCES users(id),
  approved_at      TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (user_id, month)
);

-- Key/value settings (JSON values). Defaults live in worker/lib/settings.ts.
CREATE TABLE settings (
  key              TEXT PRIMARY KEY,
  value            TEXT NOT NULL
);

-- Every email sent (or skipped) so cron jobs never send the same alert twice.
CREATE TABLE notifications (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  kind             TEXT NOT NULL,
  dedupe_key       TEXT NOT NULL UNIQUE,
  recipients       TEXT NOT NULL,
  subject          TEXT NOT NULL,
  status           TEXT NOT NULL,                -- sent | skipped | failed
  detail           TEXT,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE audit_log (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  at               TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  user_id          INTEGER REFERENCES users(id),     -- NULL = system job
  action           TEXT    NOT NULL,
  entity           TEXT    NOT NULL,
  entity_id        TEXT,
  before_json      TEXT,
  after_json       TEXT,
  reason           TEXT
);
CREATE INDEX idx_audit_entity ON audit_log(entity, entity_id);
CREATE INDEX idx_audit_at ON audit_log(at);

-- QuickBooks Online OAuth tokens (refresh tokens rotate, so they live in the DB, not in secrets).
CREATE TABLE qbo_connection (
  id                     INTEGER PRIMARY KEY CHECK (id = 1),
  realm_id               TEXT NOT NULL,
  access_token           TEXT NOT NULL,
  access_expires_at      TEXT NOT NULL,
  refresh_token          TEXT NOT NULL,
  refresh_expires_at     TEXT NOT NULL,
  company_name           TEXT,
  connected_by           INTEGER REFERENCES users(id),
  connected_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE oauth_states (
  state            TEXT PRIMARY KEY,
  user_id          INTEGER NOT NULL REFERENCES users(id),
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- MinuteDock task name -> work type mapping, filled in once on the import screen.
CREATE TABLE import_task_map (
  md_task_name     TEXT PRIMARY KEY COLLATE NOCASE,
  work_type_id     INTEGER REFERENCES work_types(id)
);
