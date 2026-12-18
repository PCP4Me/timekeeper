-- Restore Erin's and Crystal's pay history from QuickBooks (as set in 0015). An edit to their
-- "from the start" rate on 12/18 merged away their dated raises.
INSERT OR REPLACE INTO default_pay_rates (user_id, effective_from, rate_cents) VALUES
  (2, '', 12500), (2, '2026-07-01', 16000),
  (3, '', 8000), (3, '2025-01-01', 12500);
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
            ORDER BY rr.client_id IS NULL ASC, rr.effective_from DESC LIMIT 1)), pay_rate_cents)
 WHERE user_id IN (2, 3);
