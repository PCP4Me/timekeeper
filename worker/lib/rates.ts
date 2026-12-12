/** Rate resolution. The most specific rate wins. */

export interface EngagementInfo {
  id: number;
  client_id: number;
  billing_model: 'hourly' | 'fixed_fee';
  active: number;
  client_active: number;
}

/**
 * Bill rate, most specific first: this person on this engagement, this person on this client
 * (MinuteDock's model), then engagement + work type, engagement, and the client's rate.
 */
export async function resolveBillRate(db: D1Database, engagementId: number, workTypeId: number, userId?: number): Promise<number> {
  const row = await db
    .prepare(
      `SELECT (SELECT br.rate_cents FROM bill_rates br
                WHERE br.user_id = ? AND br.client_id = e.client_id AND (br.engagement_id = e.id OR br.engagement_id IS NULL)
                ORDER BY br.engagement_id IS NULL ASC LIMIT 1) AS person_rate,
              ewt.bill_rate_cents AS ewt_rate, e.bill_rate_cents AS eng_rate, c.bill_rate_cents AS client_rate
         FROM engagements e
         JOIN clients c ON c.id = e.client_id
         LEFT JOIN engagement_work_types ewt ON ewt.engagement_id = e.id AND ewt.work_type_id = ?
        WHERE e.id = ?`,
    )
    .bind(userId ?? -1, workTypeId, engagementId)
    .first<{ person_rate: number | null; ewt_rate: number | null; eng_rate: number | null; client_rate: number }>();
  if (!row) return 0;
  return row.person_rate ?? row.ewt_rate ?? row.eng_rate ?? row.client_rate ?? 0;
}

/** Pay rate: per engagement, then per client, then the person's default rate. 0 when none is set (flagged in reports). */
export async function resolvePayRate(db: D1Database, userId: number, engagementId: number): Promise<number> {
  const row = await db
    .prepare(
      `SELECT COALESCE(
                (SELECT pr.rate_cents FROM pay_rates pr
                  WHERE pr.user_id = u.id AND pr.client_id = e.client_id AND (pr.engagement_id = e.id OR pr.engagement_id IS NULL)
                  ORDER BY pr.engagement_id IS NULL ASC LIMIT 1),
                u.default_pay_rate_cents) AS rate_cents
         FROM engagements e, users u
        WHERE e.id = ? AND u.id = ?`,
    )
    .bind(engagementId, userId)
    .first<{ rate_cents: number | null }>();
  return row?.rate_cents ?? 0;
}

/** Billing increment for an engagement: engagement override, then client. */
export async function resolveRounding(db: D1Database, engagementId: number): Promise<number> {
  const row = await db
    .prepare('SELECT COALESCE(e.rounding_minutes, c.rounding_minutes) AS r FROM engagements e JOIN clients c ON c.id = e.client_id WHERE e.id = ?')
    .bind(engagementId)
    .first<{ r: number }>();
  return row?.r ?? 1;
}
