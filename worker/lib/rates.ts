/** Rate resolution. The most specific rate wins. */

export interface EngagementInfo {
  id: number;
  client_id: number;
  billing_model: 'hourly' | 'fixed_fee';
  active: number;
  client_active: number;
}

/**
 * SQL for a person's own bill rate on a date: this engagement first, then the client, and
 * within each the latest rate that started on or before the date. Arguments are SQL
 * expressions (columns or ?N parameters), so the same rule serves lookups and bulk re-pricing.
 */
function personRateSql(table: 'pay_rates' | 'bill_rates', user: string, eng: string, date: string): string {
  return `(SELECT r.rate_cents FROM ${table} r JOIN engagements re ON re.id = ${eng}
            WHERE r.user_id = ${user} AND r.client_id = re.client_id AND (r.engagement_id = re.id OR r.engagement_id IS NULL)
              AND r.effective_from <= ${date}
            ORDER BY r.engagement_id IS NULL ASC, r.effective_from DESC LIMIT 1)`;
}

/** The role a person held on a date (NULL when none). */
export function roleOnSql(user: string, date: string): string {
  return `(SELECT ur.role_id FROM user_roles ur WHERE ur.user_id = ${user} AND ur.effective_from <= ${date}
            ORDER BY ur.effective_from DESC LIMIT 1)`;
}

/** The rate card of the person's role on that date: this client first, then every client. */
function roleRateSql(kind: 'pay' | 'bill', user: string, eng: string, date: string): string {
  return `(SELECT rr.rate_cents FROM role_rates rr JOIN engagements rre ON rre.id = ${eng}
            WHERE rr.kind = '${kind}' AND rr.role_id = ${roleOnSql(user, date)}
              AND (rr.client_id = rre.client_id OR rr.client_id IS NULL) AND rr.effective_from <= ${date}
            ORDER BY rr.client_id IS NULL ASC, rr.effective_from DESC LIMIT 1)`;
}

/**
 * Bill rate, most specific first: this person on this engagement, this person on this client
 * (MinuteDock's model), then their role's rate (this client, then every client), then
 * engagement + work type, engagement, and the client's rate.
 */
export function billRateSql(user: string, eng: string, workType: string, date: string): string {
  return `COALESCE(${personRateSql('bill_rates', user, eng, date)},
    ${roleRateSql('bill', user, eng, date)},
    (SELECT ewt.bill_rate_cents FROM engagement_work_types ewt WHERE ewt.engagement_id = ${eng} AND ewt.work_type_id = ${workType}),
    (SELECT be.bill_rate_cents FROM engagements be WHERE be.id = ${eng}),
    (SELECT bc.bill_rate_cents FROM engagements be2 JOIN clients bc ON bc.id = be2.client_id WHERE be2.id = ${eng}))`;
}

/**
 * Pay rate: the person's own rates first (engagement, client, then their default: the latest
 * dated change on or before the date, else the default from the start), then their role's
 * rate. NULL when none is set.
 */
export function payRateSql(user: string, eng: string, date: string): string {
  return `COALESCE(${personRateSql('pay_rates', user, eng, date)},
    (SELECT dp.rate_cents FROM default_pay_rates dp WHERE dp.user_id = ${user} AND dp.effective_from <= ${date}
      ORDER BY dp.effective_from DESC LIMIT 1),
    (SELECT pu.default_pay_rate_cents FROM users pu WHERE pu.id = ${user}),
    ${roleRateSql('pay', user, eng, date)})`;
}

export async function resolveBillRate(db: D1Database, engagementId: number, workTypeId: number, userId: number | undefined, workDate: string): Promise<number> {
  const row = await db
    .prepare(`SELECT ${billRateSql('?1', '?2', '?3', '?4')} AS r`)
    .bind(userId ?? -1, engagementId, workTypeId, workDate)
    .first<{ r: number | null }>();
  return row?.r ?? 0;
}

/** 0 when no pay rate is set (flagged in reports). */
export async function resolvePayRate(db: D1Database, userId: number, engagementId: number, workDate: string): Promise<number> {
  const row = await db
    .prepare(`SELECT ${payRateSql('?1', '?2', '?3')} AS r`)
    .bind(userId, engagementId, workDate)
    .first<{ r: number | null }>();
  return row?.r ?? 0;
}

/** Billing increment for an engagement: engagement override, then client. */
export async function resolveRounding(db: D1Database, engagementId: number): Promise<number> {
  const row = await db
    .prepare('SELECT COALESCE(e.rounding_minutes, c.rounding_minutes) AS r FROM engagements e JOIN clients c ON c.id = e.client_id WHERE e.id = ?')
    .bind(engagementId)
    .first<{ r: number }>();
  return row?.r ?? 1;
}
