-- Answers to the open spec questions (December 2026).

-- Bill rates per person per client, as in MinuteDock (Ashley $220, Emily $250 at CommuniCare).
-- An engagement-level row overrides the client-level row for that person.
CREATE TABLE bill_rates (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id          INTEGER NOT NULL REFERENCES users(id),
  client_id        INTEGER NOT NULL REFERENCES clients(id),
  engagement_id    INTEGER REFERENCES engagements(id),
  rate_cents       INTEGER NOT NULL,
  UNIQUE (user_id, client_id, engagement_id)
);
CREATE UNIQUE INDEX idx_bill_rates_client_level ON bill_rates(user_id, client_id) WHERE engagement_id IS NULL;

-- A person's pay (cost) rate for any client without a specific pay rate, e.g. Marc at $400.
ALTER TABLE users ADD COLUMN default_pay_rate_cents INTEGER;

-- Per-person reminder overrides. NULL means "use the company setting".
ALTER TABLE users ADD COLUMN reminder_time TEXT;   -- HH:MM
ALTER TABLE users ADD COLUMN reminder_days TEXT;   -- JSON array of ISO weekdays, 1 = Monday

-- Fixed fees are billed in advance (December's retainer goes out with November's hourly invoices) or in arrears.
ALTER TABLE engagements ADD COLUMN fee_timing TEXT NOT NULL DEFAULT 'advance' CHECK (fee_timing IN ('advance', 'arrears'));

-- The customer message printed on a QuickBooks invoice, edited during month-end review.
CREATE TABLE invoice_memos (
  month            TEXT NOT NULL,
  invoice_key      TEXT NOT NULL,
  memo             TEXT NOT NULL,
  updated_by       INTEGER REFERENCES users(id),
  updated_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (month, invoice_key)
);
