-- Marc 12/20: Vicki Locke as a test team member (contractor) to try the team view, the reminder
-- email and My bill. Test pay rate $100/h so her bill shows numbers; change or remove later.
INSERT INTO users (email, name, role, active, reminders_enabled)
SELECT 'vicki.locke@sevenya.com', 'Vicki Locke', 'contractor', 1, 1
 WHERE NOT EXISTS (SELECT 1 FROM users WHERE email = 'vicki.locke@sevenya.com');
INSERT OR IGNORE INTO default_pay_rates (user_id, effective_from, rate_cents)
SELECT id, '', 10000 FROM users WHERE email = 'vicki.locke@sevenya.com';
