/** Rate resolution. The most specific rate wins. */

export interface EngagementInfo {
  id: number;
  client_id: number;
  billing_model: 'hourly' | 'fixed_fee';
  active: number;
  client_active: number;
}

/** Bill rate: engagement + work type override, then engagement, then client. */
export async function resolveBillRate(db: D1Database, engagementId: number, workTypeId: number): Promise<number> {
  const row = await db
    .prepare(
      `SELECT ewt.bill_rate_cents AS ewt_rate, e.bill_rate_cents AS eng_rate, c.bill_rate_cents AS client_rate
         FROM engagements e
         JOIN clients c ON c.id = e.client_id
         LEFT JOIN engagement_work_types ewt ON ewt.engagement_id = e.id AND ewt.work_type_id = ?
        WHERE e.id = ?`,
    )
    .bind(workTypeId, engagementId)
    .first<{ ewt_rate: number | null; eng_rate: number | null; client_rate: number }>();
  if (!row) return 0;
  return row.ewt_rate ?? row.eng_rate ?? row.client_rate ?? 0;
}

/** Pay rate: per engagement, then per client. 0 when none is set (flagged in reports). */
export async function resolvePayRate(db: D1Database, userId: number, engagementId: number): Promise<number> {
  const row = await db
    .prepare(
      `SELECT pr.rate_cents
         FROM engagements e
         JOIN pay_rates pr ON pr.user_id = ? AND pr.client_id = e.client_id
                          AND (pr.engagement_id = e.id OR pr.engagement_id IS NULL)
        WHERE e.id = ?
        ORDER BY pr.engagement_id IS NULL ASC
        LIMIT 1`,
    )
    .bind(userId, engagementId)
    .first<{ rate_cents: number }>();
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
