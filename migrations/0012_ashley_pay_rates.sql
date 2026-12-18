-- Marc, 2026-12-18: Ashley Graham is paid $160/h for every client. Her only exception is the
-- legacy $125/h at NCCHCA/CMHN. Set the default, drop her other client pay rates, and re-price
-- her unbilled entries in open months. Billed history keeps its rates.
UPDATE users SET default_pay_rate_cents = 16000 WHERE id = (SELECT id FROM users WHERE email = 'ashley.graham@sevenya.com');

DELETE FROM default_pay_rates WHERE user_id = (SELECT id FROM users WHERE email = 'ashley.graham@sevenya.com');

DELETE FROM pay_rates WHERE user_id = (SELECT id FROM users WHERE email = 'ashley.graham@sevenya.com') AND (client_id IS NOT (SELECT id FROM clients WHERE name = 'NCCHCA/CMHN') OR rate_cents <> 12500)
   AND (SELECT id FROM clients WHERE name = 'NCCHCA/CMHN') IS NOT NULL;

INSERT INTO pay_rates (user_id, client_id, engagement_id, rate_cents, effective_from)
SELECT (SELECT id FROM users WHERE email = 'ashley.graham@sevenya.com'), (SELECT id FROM clients WHERE name = 'NCCHCA/CMHN'), NULL, 12500, ''
 WHERE (SELECT id FROM users WHERE email = 'ashley.graham@sevenya.com') IS NOT NULL AND (SELECT id FROM clients WHERE name = 'NCCHCA/CMHN') IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM pay_rates WHERE user_id = (SELECT id FROM users WHERE email = 'ashley.graham@sevenya.com') AND client_id = (SELECT id FROM clients WHERE name = 'NCCHCA/CMHN'));

UPDATE time_entries SET pay_rate_cents = COALESCE(COALESCE((SELECT r.rate_cents FROM pay_rates r JOIN engagements re ON re.id = time_entries.engagement_id
            WHERE r.user_id = time_entries.user_id AND r.client_id = re.client_id AND (r.engagement_id = re.id OR r.engagement_id IS NULL)
              AND r.effective_from <= time_entries.work_date
            ORDER BY r.engagement_id IS NULL ASC, r.effective_from DESC LIMIT 1),
    (SELECT dp.rate_cents FROM default_pay_rates dp WHERE dp.user_id = time_entries.user_id AND dp.effective_from <= time_entries.work_date
      ORDER BY dp.effective_from DESC LIMIT 1),
    (SELECT pu.default_pay_rate_cents FROM users pu WHERE pu.id = time_entries.user_id),
    (SELECT rr.rate_cents FROM role_rates rr JOIN engagements rre ON rre.id = time_entries.engagement_id
            WHERE rr.kind = 'pay' AND rr.role_id = (SELECT ur.role_id FROM user_roles ur WHERE ur.user_id = time_entries.user_id AND ur.effective_from <= time_entries.work_date
            ORDER BY ur.effective_from DESC LIMIT 1)
              AND (rr.client_id = rre.client_id OR rr.client_id IS NULL) AND rr.effective_from <= time_entries.work_date
            ORDER BY rr.client_id IS NULL ASC, rr.effective_from DESC LIMIT 1)), 0)
 WHERE user_id = (SELECT id FROM users WHERE email = 'ashley.graham@sevenya.com') AND status = 'open' AND invoice_id IS NULL
   AND substr(work_date, 1, 7) NOT IN (SELECT month FROM periods WHERE status = 'closed');
