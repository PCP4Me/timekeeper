-- MinuteDock settings that the history import couldn't see through its API.

-- Billable defaults. MinuteDock marks some clients ("Sevenya/Administrative"), projects
-- ("Client Billing") and tasks ("Non-billable") as not billable; new entries on them start
-- out non-billable here too.
ALTER TABLE clients ADD COLUMN billable INTEGER NOT NULL DEFAULT 1;
ALTER TABLE engagements ADD COLUMN billable INTEGER NOT NULL DEFAULT 1;
ALTER TABLE tasks ADD COLUMN billable INTEGER NOT NULL DEFAULT 1;

-- Where invoices go and the reference the client wants on them (e.g. a PO number).
ALTER TABLE clients ADD COLUMN billing_email TEXT;
ALTER TABLE clients ADD COLUMN billing_reference TEXT;

-- Lifetime billing budgets (MinuteDock's "total" budgets), next to the monthly ones.
ALTER TABLE clients ADD COLUMN budget_total_cents INTEGER;
ALTER TABLE engagements ADD COLUMN budget_total_cents INTEGER;
