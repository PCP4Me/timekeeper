-- Remove rate rows that only repeat the previous amount (see worker/lib/rateHistory.ts).
DELETE FROM pay_rates WHERE EXISTS (
  SELECT 1 FROM pay_rates p
   WHERE p.user_id = pay_rates.user_id AND p.client_id = pay_rates.client_id AND p.engagement_id IS pay_rates.engagement_id AND p.effective_from < pay_rates.effective_from AND p.rate_cents = pay_rates.rate_cents
     AND NOT EXISTS (SELECT 1 FROM pay_rates m WHERE m.user_id = pay_rates.user_id AND m.client_id = pay_rates.client_id AND m.engagement_id IS pay_rates.engagement_id
                       AND m.effective_from > p.effective_from AND m.effective_from < pay_rates.effective_from));

DELETE FROM bill_rates WHERE EXISTS (
  SELECT 1 FROM bill_rates p
   WHERE p.user_id = bill_rates.user_id AND p.client_id = bill_rates.client_id AND p.engagement_id IS bill_rates.engagement_id AND p.effective_from < bill_rates.effective_from AND p.rate_cents = bill_rates.rate_cents
     AND NOT EXISTS (SELECT 1 FROM bill_rates m WHERE m.user_id = bill_rates.user_id AND m.client_id = bill_rates.client_id AND m.engagement_id IS bill_rates.engagement_id
                       AND m.effective_from > p.effective_from AND m.effective_from < bill_rates.effective_from));

DELETE FROM role_rates WHERE EXISTS (
  SELECT 1 FROM role_rates p
   WHERE p.role_id = role_rates.role_id AND p.kind = role_rates.kind AND p.client_id IS role_rates.client_id AND p.effective_from < role_rates.effective_from AND p.rate_cents = role_rates.rate_cents
     AND NOT EXISTS (SELECT 1 FROM role_rates m WHERE m.role_id = role_rates.role_id AND m.kind = role_rates.kind AND m.client_id IS role_rates.client_id
                       AND m.effective_from > p.effective_from AND m.effective_from < role_rates.effective_from));

DELETE FROM default_pay_rates WHERE rate_cents = COALESCE(
     (SELECT p.rate_cents FROM default_pay_rates p WHERE p.user_id = default_pay_rates.user_id
        AND p.effective_from < default_pay_rates.effective_from ORDER BY p.effective_from DESC LIMIT 1),
     (SELECT u.default_pay_rate_cents FROM users u WHERE u.id = default_pay_rates.user_id));
