/**
 * A rate row that repeats the amount of the row just before it (same person or role, same
 * client and engagement) adds nothing, e.g. "$160 from Nov 1" then "$160 from Dec 1". These
 * statements delete the later duplicate so each rate has one row per real change. Lookups give
 * the same answer before and after.
 */
const prevSame = (table: string, key: string) => `EXISTS (
  SELECT 1 FROM ${table} p
   WHERE ${key} AND p.effective_from < ${table}.effective_from AND p.rate_cents = ${table}.rate_cents
     AND NOT EXISTS (SELECT 1 FROM ${table} m WHERE ${key.replace(/\bp\./g, 'm.')}
                       AND m.effective_from > p.effective_from AND m.effective_from < ${table}.effective_from))`;

export const COLLAPSE_RATE_SQL: string[] = [
  `DELETE FROM pay_rates WHERE ${prevSame('pay_rates', 'p.user_id = pay_rates.user_id AND p.client_id = pay_rates.client_id AND p.engagement_id IS pay_rates.engagement_id')}`,
  `DELETE FROM bill_rates WHERE ${prevSame('bill_rates', 'p.user_id = bill_rates.user_id AND p.client_id = bill_rates.client_id AND p.engagement_id IS bill_rates.engagement_id')}`,
  `DELETE FROM role_rates WHERE ${prevSame('role_rates', 'p.role_id = role_rates.role_id AND p.kind = role_rates.kind AND p.client_id IS role_rates.client_id')}`,
  // A dated default change equal to the default in force just before it (the previous dated
  // change, or the default from the start).
  `DELETE FROM default_pay_rates WHERE rate_cents = COALESCE(
     (SELECT p.rate_cents FROM default_pay_rates p WHERE p.user_id = default_pay_rates.user_id
        AND p.effective_from < default_pay_rates.effective_from ORDER BY p.effective_from DESC LIMIT 1),
     (SELECT u.default_pay_rate_cents FROM users u WHERE u.id = default_pay_rates.user_id))`,
];

export async function collapseRates(db: D1Database): Promise<void> {
  await db.batch(COLLAPSE_RATE_SQL.map((s) => db.prepare(s)));
}
