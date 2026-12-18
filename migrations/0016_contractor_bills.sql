-- Contractor bills. A contractor clicks "Submit bill" for a month; the app snapshots their
-- time (exact minutes at their pay rates) and reimbursable expenses, emails Marc and Erin,
-- and locks that month's entries until an admin approves or sends the bill back.
ALTER TABLE users ADD COLUMN bills_as TEXT;

CREATE TABLE contractor_bills (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id        INTEGER NOT NULL REFERENCES users(id),
  month          TEXT    NOT NULL,
  bills_as       TEXT    NOT NULL,
  minutes        INTEGER NOT NULL,
  pay_cents      INTEGER NOT NULL,
  expense_cents  INTEGER NOT NULL,
  total_cents    INTEGER NOT NULL,
  snapshot       TEXT    NOT NULL,           -- JSON: the lines as submitted
  note           TEXT    NOT NULL DEFAULT '',
  status         TEXT    NOT NULL CHECK (status IN ('submitted', 'approved', 'returned')),
  submitted_at   TEXT    NOT NULL,
  reviewed_by    INTEGER REFERENCES users(id),
  reviewed_at    TEXT,
  return_reason  TEXT,
  UNIQUE (user_id, month)
);

-- Names people bill under, from their QuickBooks vendor records.
UPDATE users SET bills_as = 'Kuleana Consulting, LLC' WHERE email = 'emily.burns@sevenya.com' AND bills_as IS NULL;
UPDATE users SET bills_as = 'Nickolas Gold-Leighton' WHERE email = 'kol.gold@sevenya.com' AND bills_as IS NULL;

-- Marc, 2026-12-18: Charlotte is paid $125/h for all her time (no QuickBooks bills to read).
DELETE FROM default_pay_rates WHERE user_id = (SELECT id FROM users WHERE email = 'charlotte.brown-zalewa@sevenya.com');
INSERT INTO default_pay_rates (user_id, effective_from, rate_cents)
SELECT id, '', 12500 FROM users WHERE email = 'charlotte.brown-zalewa@sevenya.com';
UPDATE time_entries SET pay_rate_cents = 12500
 WHERE user_id = (SELECT id FROM users WHERE email = 'charlotte.brown-zalewa@sevenya.com')
   AND NOT EXISTS (SELECT 1 FROM pay_rates r WHERE r.user_id = time_entries.user_id);
