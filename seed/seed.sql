-- Seed data built around the ABC Corp / Contract Negotiation / Redlining example.
-- Safe to run once on a fresh database. Admin users are NOT seeded here: the first
-- sign-in from an address listed in BOOTSTRAP_ADMIN_EMAILS (wrangler.toml) becomes an admin.

INSERT INTO clients (name, bill_rate_cents, rounding_minutes, invoice_layout)
VALUES ('ABC Corp', 20000, 15, 'combined');

INSERT INTO engagements (client_id, name, po_code, billing_model, start_date)
SELECT id, 'Contract Support', 'PO-1001', 'hourly', '2026-01-01' FROM clients WHERE name = 'ABC Corp';

INSERT INTO engagements (client_id, name, po_code, billing_model, monthly_fee_cents, target_margin_pct, shadow_rate_cents, start_date)
SELECT id, 'Monthly Retainer', 'RET-2026', 'fixed_fee', 2000000, 20, 20000, '2026-01-01' FROM clients WHERE name = 'ABC Corp';

INSERT INTO work_types (name) VALUES
  ('Contract Negotiation'),
  ('Credentialing'),
  ('Project Management'),
  ('Administrative');

INSERT INTO tasks (work_type_id, name)
SELECT id, t.name FROM work_types,
  (SELECT 'Redlining' AS name UNION ALL SELECT 'Drafting' UNION ALL SELECT 'Negotiation Call' UNION ALL SELECT 'Rate Analysis') t
WHERE work_types.name = 'Contract Negotiation';

INSERT INTO tasks (work_type_id, name)
SELECT id, t.name FROM work_types,
  (SELECT 'Application Prep' AS name UNION ALL SELECT 'Follow-up') t
WHERE work_types.name = 'Credentialing';

INSERT INTO tasks (work_type_id, name)
SELECT id, t.name FROM work_types,
  (SELECT 'Client Meeting' AS name UNION ALL SELECT 'Status Report' UNION ALL SELECT 'Planning') t
WHERE work_types.name = 'Project Management';

INSERT INTO tasks (work_type_id, name)
SELECT id, 'Internal' FROM work_types WHERE name = 'Administrative';

-- Offer every work type on both ABC Corp engagements.
INSERT INTO engagement_work_types (engagement_id, work_type_id)
SELECT e.id, w.id FROM engagements e CROSS JOIN work_types w;

-- Default settings (the app also falls back to these in code).
INSERT INTO settings (key, value) VALUES
  ('timezone', '"America/New_York"'),
  ('entry_window_days', '7'),
  ('late_after_days', '3'),
  ('reminder_time', '"16:30"'),
  ('reminders_enabled', 'true'),
  ('long_timer_hours', '10'),
  ('alert_thresholds', '[75, 90, 100]'),
  ('alert_recipients', '[]'),
  ('pace_alerts_enabled', 'true'),
  ('auto_close_months', 'true'),
  ('mileage_rate_cents', '72.5'),
  ('owner_time_counts_as_cost', 'true'),
  ('qbo_default_item_id', 'null'),
  ('qbo_default_item_name', 'null'),
  ('qbo_expense_item_id', 'null'),
  ('qbo_expense_item_name', 'null');
