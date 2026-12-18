/** Time, margin, estimating and contractor reports, plus CSV/JSON export. */
import { Hono } from 'hono';
import type { Context } from 'hono';
import type { AppEnv, AppUser } from '../types';
import { requireAdmin } from '../auth';
import { getSettings } from '../lib/settings';
import { DATE_RE, fail, reqMonth, toInt } from '../lib/http';
import { amountCents, billAmountCents, hours, roundUpMinutes } from '../lib/money';
import { localToday, monthOf, monthRange, nextMonth } from '../lib/time';
import { toCsv } from '../lib/csv';

export const reportRoutes = new Hono<AppEnv>();

interface ReportRow {
  id: number;
  work_date: string;
  user_id: number;
  worker: string;
  worker_role: string;
  client_id: number;
  client: string;
  engagement_id: number;
  engagement: string;
  billing_model: string;
  work_type_id: number;
  work_type: string;
  task_id: number;
  task: string;
  minutes: number;
  billed_minutes: number;
  billable: number;
  bill_rate_cents: number;
  amount_cents: number;
  pay_rate_cents: number;
  cost_cents: number;
  notes: string;
  status: string;
  source: string;
  is_late: number;
}

interface Filters {
  from: string;
  to: string;
  user_id: number | null;
  client_id: number | null;
  engagement_id: number | null;
  work_type_id: number | null;
  task_id: number | null;
  billable_only: boolean;
}

function readFilters(c: Context<AppEnv>, user: AppUser, today: string): Filters {
  const q = (k: string) => c.req.query(k);
  const num = (k: string) => (q(k) ? toInt(q(k), k) : null);
  const from = DATE_RE.test(q('from') ?? '') ? q('from')! : monthRange(monthOf(today)).from;
  const to = DATE_RE.test(q('to') ?? '') ? q('to')! : today;
  if (to < from) fail(422, 'The end date is before the start date');
  return {
    from, to,
    // Contractors only ever see their own time.
    user_id: user.role === 'admin' ? num('user_id') : user.id,
    client_id: num('client_id'),
    engagement_id: num('engagement_id'),
    work_type_id: num('work_type_id'),
    task_id: num('task_id'),
    billable_only: q('billable_only') === '1',
  };
}

async function fetchRows(db: D1Database, f: Filters): Promise<ReportRow[]> {
  const where = ['te.work_date BETWEEN ? AND ?'];
  const binds: (string | number)[] = [f.from, f.to];
  const add = (sql: string, v: number | null) => { if (v !== null) { where.push(sql); binds.push(v); } };
  add('te.user_id = ?', f.user_id);
  add('c.id = ?', f.client_id);
  add('te.engagement_id = ?', f.engagement_id);
  add('te.work_type_id = ?', f.work_type_id);
  add('te.task_id = ?', f.task_id);
  if (f.billable_only) where.push('te.billable = 1');
  const { results } = await db
    .prepare(
      `SELECT te.id, te.work_date, te.user_id, u.name AS worker, u.role AS worker_role, c.id AS client_id, c.name AS client,
              e.id AS engagement_id, e.name AS engagement, e.billing_model,
              w.id AS work_type_id, w.name AS work_type, t.id AS task_id, t.name AS task,
              te.minutes, te.billable, te.bill_rate_cents, te.pay_rate_cents, te.bill_minutes_override,
              COALESCE(e.rounding_minutes, c.rounding_minutes) AS rounding_minutes,
              te.notes, te.status, te.source, te.is_late
         FROM time_entries te
         JOIN users u ON u.id = te.user_id
         JOIN engagements e ON e.id = te.engagement_id
         JOIN clients c ON c.id = e.client_id
         JOIN work_types w ON w.id = te.work_type_id
         JOIN tasks t ON t.id = te.task_id
        WHERE ${where.join(' AND ')}
        ORDER BY te.work_date, u.name, te.id
        LIMIT 100000`,
    )
    .bind(...binds)
    .all<Omit<ReportRow, 'billed_minutes' | 'amount_cents' | 'cost_cents'> & { bill_minutes_override: number | null; rounding_minutes: number }>();
  return results.map((r) => {
    // Time on a fixed-fee (retainer) engagement is covered by the fee, so it bills no hours.
    const billed = r.billable && r.billing_model === 'hourly' ? r.bill_minutes_override ?? roundUpMinutes(r.minutes, r.rounding_minutes) : 0;
    return {
      ...r,
      billed_minutes: billed,
      amount_cents: r.billable && r.billing_model === 'hourly' ? billAmountCents(billed, r.bill_rate_cents) : 0,
      cost_cents: amountCents(r.minutes, r.pay_rate_cents),
    };
  });
}

/** Strip money the viewer is not allowed to see. Contractors keep their own pay. */
function viewRow(r: ReportRow, user: AppUser) {
  if (user.role === 'admin') return r;
  const { bill_rate_cents: _a, amount_cents: _b, billed_minutes: _c, ...rest } = r;
  return rest;
}

const GROUPS: Record<string, (r: ReportRow) => [string, string]> = {
  worker: (r) => [String(r.user_id), r.worker],
  client: (r) => [String(r.client_id), r.client],
  engagement: (r) => [String(r.engagement_id), `${r.client} / ${r.engagement}`],
  work_type: (r) => [String(r.work_type_id), r.work_type],
  task: (r) => [String(r.task_id), `${r.work_type} / ${r.task}`],
  month: (r) => [r.work_date.slice(0, 7), r.work_date.slice(0, 7)],
  date: (r) => [r.work_date, r.work_date],
};

interface FeeMonth { engagement_id: number; client_id: number; client: string; engagement: string; month: string; fee_cents: number }

/**
 * Retainer revenue: each fixed-fee engagement's monthly fee for every month the range
 * touches, within the engagement's start and end dates. Counted in the month the fee
 * covers, whatever month it's invoiced in.
 */
async function feeMonths(db: D1Database, f: Filters): Promise<FeeMonth[]> {
  const { results } = await db
    .prepare(
      `SELECT e.id AS engagement_id, c.id AS client_id, c.name AS client, e.name AS engagement, e.monthly_fee_cents, e.start_date, e.end_date
         FROM engagements e JOIN clients c ON c.id = e.client_id
        WHERE e.billing_model = 'fixed_fee' AND e.monthly_fee_cents > 0
          AND (e.active = 1 OR EXISTS (SELECT 1 FROM time_entries t WHERE t.engagement_id = e.id))
          AND (? IS NULL OR c.id = ?) AND (? IS NULL OR e.id = ?)`,
    )
    .bind(f.client_id, f.client_id, f.engagement_id, f.engagement_id)
    .all<{ engagement_id: number; client_id: number; client: string; engagement: string; monthly_fee_cents: number; start_date: string | null; end_date: string | null }>();
  const out: FeeMonth[] = [];
  for (let m = monthOf(f.from); m <= monthOf(f.to); m = nextMonth(m)) {
    for (const e of results) {
      if (e.start_date && monthOf(e.start_date) > m) continue;
      if (e.end_date && monthOf(e.end_date) < m) continue;
      out.push({ engagement_id: e.engagement_id, client_id: e.client_id, client: e.client, engagement: e.engagement, month: m, fee_cents: e.monthly_fee_cents });
    }
  }
  return out;
}

reportRoutes.get('/reports/time', async (c) => {
  const user = c.get('user');
  const settings = await getSettings(c.env.DB);
  const f = readFilters(c, user, localToday(settings.timezone));
  const rows = await fetchRows(c.env.DB, f);
  const groupBy = c.req.query('group_by') ?? '';
  const admin = user.role === 'admin';

  // Payable follows the same rule as the margin report: the owner's own time counts as cost
  // only when the setting says so.
  const payable = (r: ReportRow) => (settings.owner_time_counts_as_cost || r.worker_role !== 'admin' ? r.cost_cents : 0);
  const totals = rows.reduce(
    (t, r) => ({
      minutes: t.minutes + r.minutes, billed_minutes: t.billed_minutes + r.billed_minutes,
      amount_cents: t.amount_cents + r.amount_cents, cost_cents: t.cost_cents + r.cost_cents,
      payable_cents: t.payable_cents + payable(r),
      missing_pay_minutes: t.missing_pay_minutes + (!r.pay_rate_cents && (settings.owner_time_counts_as_cost || r.worker_role !== 'admin') ? r.minutes : 0),
    }),
    { minutes: 0, billed_minutes: 0, amount_cents: 0, cost_cents: 0, payable_cents: 0, missing_pay_minutes: 0 },
  );
  // Retainers belong to a client and month, not to a person, work type or task.
  const feesApply = admin && f.user_id === null && f.work_type_id === null && f.task_id === null && !f.billable_only;
  const fees = feesApply ? await feeMonths(c.env.DB, f) : [];
  const feeCents = fees.reduce((n, x) => n + x.fee_cents, 0);
  const money = {
    hourly_cents: totals.amount_cents,
    fee_cents: feeCents,
    fees_included: feesApply,
    billable_cents: totals.amount_cents + feeCents,
    payable_cents: totals.payable_cents,
    net_cents: totals.amount_cents + feeCents - totals.payable_cents,
    net_pct: totals.amount_cents + feeCents ? Math.round(((totals.amount_cents + feeCents - totals.payable_cents) / (totals.amount_cents + feeCents)) * 1000) / 10 : null,
    missing_pay_hours: Math.round((totals.missing_pay_minutes / 60) * 100) / 100,
  };

  let groups: unknown[] = [];
  if (GROUPS[groupBy]) {
    type G = { key: string; label: string; minutes: number; billed_minutes: number; amount_cents: number; fee_cents: number; cost_cents: number; payable_cents: number; net_cents: number; entries: number };
    const map = new Map<string, G>();
    const blank = (key: string, label: string): G => ({ key, label, minutes: 0, billed_minutes: 0, amount_cents: 0, fee_cents: 0, cost_cents: 0, payable_cents: 0, net_cents: 0, entries: 0 });
    for (const r of rows) {
      const [key, label] = GROUPS[groupBy](r);
      const g = map.get(key) ?? blank(key, label);
      g.minutes += r.minutes; g.billed_minutes += r.billed_minutes; g.amount_cents += r.amount_cents; g.cost_cents += r.cost_cents;
      g.payable_cents += payable(r); g.entries++;
      map.set(key, g);
    }
    // Retainer fees land on their client, engagement or month; other groupings get one line for them.
    for (const x of fees) {
      const [key, label] =
        groupBy === 'client' ? [String(x.client_id), x.client]
        : groupBy === 'engagement' ? [String(x.engagement_id), `${x.client} / ${x.engagement}`]
        : groupBy === 'month' ? [x.month, x.month]
        : ['retainers', 'Retainer fees (fixed monthly)'];
      const g = map.get(key) ?? blank(key, label);
      g.fee_cents += x.fee_cents;
      map.set(key, g);
    }
    for (const g of map.values()) g.net_cents = g.amount_cents + g.fee_cents - g.payable_cents;
    groups = [...map.values()]
      .sort((a, b) => (groupBy === 'month' || groupBy === 'date' ? a.key.localeCompare(b.key) : b.minutes - a.minutes))
      .map((g) => (admin ? g : { key: g.key, label: g.label, minutes: g.minutes, cost_cents: g.cost_cents, entries: g.entries }));
  }
  return c.json({
    filters: f,
    totals: admin ? totals : { minutes: totals.minutes, cost_cents: totals.cost_cents },
    ...(admin ? { money } : {}),
    groups,
    rows: rows.slice(0, 2000).map((r) => viewRow(r, user)),
    truncated: rows.length > 2000,
  });
});

/** CSV in the standard layout: Date, Worker, Client, Engagement, Work Type, Task, Hours, Billed Hours, Rate, Amount, Notes. */
reportRoutes.get('/export/time.csv', async (c) => {
  const user = c.get('user');
  const settings = await getSettings(c.env.DB);
  const f = readFilters(c, user, localToday(settings.timezone));
  const rows = await fetchRows(c.env.DB, f);
  const admin = user.role === 'admin';
  const headers = admin
    ? ['Date', 'Worker', 'Client', 'Engagement', 'Work Type', 'Task', 'Hours', 'Billed Hours', 'Rate', 'Amount', 'Notes']
    : ['Date', 'Worker', 'Client', 'Engagement', 'Work Type', 'Task', 'Hours', 'Notes'];
  const data = rows.map((r) =>
    admin
      ? [r.work_date, r.worker, r.client, r.engagement, r.work_type, r.task, hours(r.minutes).toFixed(2), hours(r.billed_minutes).toFixed(2),
        (r.bill_rate_cents / 100).toFixed(2), (r.amount_cents / 100).toFixed(2), r.notes]
      : [r.work_date, r.worker, r.client, r.engagement, r.work_type, r.task, hours(r.minutes).toFixed(2), r.notes],
  );
  return new Response(toCsv(headers, data), {
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="time_${f.from}_to_${f.to}.csv"`,
    },
  });
});

/** Same data as JSON for other accounting software. Admins only. */
reportRoutes.get('/export/time.json', requireAdmin, async (c) => {
  const user = c.get('user');
  const settings = await getSettings(c.env.DB);
  const f = readFilters(c, user, localToday(settings.timezone));
  const rows = await fetchRows(c.env.DB, f);
  return c.json({
    from: f.from,
    to: f.to,
    entries: rows.map((r) => ({
      date: r.work_date, worker: r.worker, client: r.client, engagement: r.engagement, work_type: r.work_type, task: r.task,
      hours: hours(r.minutes), billed_hours: hours(r.billed_minutes), rate: r.bill_rate_cents / 100, amount: r.amount_cents / 100,
      pay_rate: r.pay_rate_cents / 100, cost: r.cost_cents / 100, billable: !!r.billable, status: r.status, notes: r.notes,
    })),
  });
});

/** Billed amount, contractor cost and margin per engagement per month. */
reportRoutes.get('/reports/margin', requireAdmin, async (c) => {
  const user = c.get('user');
  const settings = await getSettings(c.env.DB);
  const f = readFilters(c, user, localToday(settings.timezone));
  const rows = await fetchRows(c.env.DB, { ...f, user_id: null });
  const fees = await c.env.DB
    .prepare(`SELECT id, monthly_fee_cents FROM engagements e WHERE billing_model = 'fixed_fee'
               AND (active = 1 OR EXISTS (SELECT 1 FROM time_entries t WHERE t.engagement_id = e.id))`)
    .all<{ id: number; monthly_fee_cents: number }>();
  const feeOf = new Map(fees.results.map((e) => [e.id, e.monthly_fee_cents]));
  const map = new Map<string, { month: string; engagement_id: number; client: string; engagement: string; billing_model: string; hours: number; billed_cents: number; cost_cents: number; missing_pay_rate: boolean }>();
  for (const r of rows) {
    const month = r.work_date.slice(0, 7);
    const key = `${month}|${r.engagement_id}`;
    const g = map.get(key) ?? {
      month, engagement_id: r.engagement_id, client: r.client, engagement: r.engagement, billing_model: r.billing_model,
      hours: 0, billed_cents: r.billing_model === 'fixed_fee' ? feeOf.get(r.engagement_id) ?? 0 : 0, cost_cents: 0, missing_pay_rate: false,
    };
    g.hours += r.minutes / 60;
    if (r.billing_model === 'hourly') g.billed_cents += r.amount_cents;
    if (settings.owner_time_counts_as_cost || r.worker_role !== 'admin') g.cost_cents += r.cost_cents;
    if (!r.pay_rate_cents) g.missing_pay_rate = true;
    map.set(key, g);
  }
  // A retainer month with no time logged still earns its fee.
  for (const x of await feeMonths(c.env.DB, { ...f, user_id: null })) {
    const key = `${x.month}|${x.engagement_id}`;
    if (!map.has(key)) {
      map.set(key, { month: x.month, engagement_id: x.engagement_id, client: x.client, engagement: x.engagement, billing_model: 'fixed_fee', hours: 0, billed_cents: x.fee_cents, cost_cents: 0, missing_pay_rate: false });
    }
  }
  const out = [...map.values()]
    .map((g) => ({
      ...g,
      hours: Math.round(g.hours * 100) / 100,
      margin_cents: g.billed_cents - g.cost_cents,
      margin_pct: g.billed_cents ? Math.round(((g.billed_cents - g.cost_cents) / g.billed_cents) * 1000) / 10 : null,
    }))
    .sort((a, b) => a.month.localeCompare(b.month) || a.client.localeCompare(b.client) || a.engagement.localeCompare(b.engagement));
  return c.json({ filters: f, rows: out });
});

/**
 * Estimating: for a work type or task, how many hours did each past engagement spend,
 * in total and per active month? Includes MinuteDock history.
 */
reportRoutes.get('/reports/estimate', requireAdmin, async (c) => {
  const workTypeId = c.req.query('work_type_id') ? toInt(c.req.query('work_type_id'), 'work type') : null;
  const taskId = c.req.query('task_id') ? toInt(c.req.query('task_id'), 'task') : null;
  if (!workTypeId && !taskId) fail(422, 'Pick a work type or a task');
  const from = DATE_RE.test(c.req.query('from') ?? '') ? c.req.query('from')! : '1900-01-01';
  const to = DATE_RE.test(c.req.query('to') ?? '') ? c.req.query('to')! : '2999-12-31';
  const { results } = await c.env.DB
    .prepare(
      `SELECT e.id AS engagement_id, c.name AS client, e.name AS engagement, substr(te.work_date, 1, 7) AS month,
              SUM(te.minutes) AS minutes, COUNT(DISTINCT te.user_id) AS people
         FROM time_entries te JOIN engagements e ON e.id = te.engagement_id JOIN clients c ON c.id = e.client_id
        WHERE te.work_date BETWEEN ? AND ? AND ${taskId ? 'te.task_id = ?' : 'te.work_type_id = ?'}
        GROUP BY e.id, month ORDER BY c.name, e.name, month`,
    )
    .bind(from, to, taskId ?? workTypeId)
    .all<{ engagement_id: number; client: string; engagement: string; month: string; minutes: number; people: number }>();

  const byEng = new Map<number, { engagement_id: number; client: string; engagement: string; first_month: string; last_month: string; months: number; total_hours: number; monthly: { month: string; hours: number }[]; max_people: number }>();
  for (const r of results) {
    const g = byEng.get(r.engagement_id) ?? {
      engagement_id: r.engagement_id, client: r.client, engagement: r.engagement, first_month: r.month, last_month: r.month,
      months: 0, total_hours: 0, monthly: [], max_people: 0,
    };
    g.months++;
    g.total_hours += r.minutes / 60;
    g.last_month = r.month;
    g.max_people = Math.max(g.max_people, r.people);
    g.monthly.push({ month: r.month, hours: hours(r.minutes) });
    byEng.set(r.engagement_id, g);
  }
  const engagements = [...byEng.values()].map((g) => ({ ...g, total_hours: Math.round(g.total_hours * 100) / 100 }));
  const stats = (vals: number[]) => {
    if (!vals.length) return null;
    const s = [...vals].sort((a, b) => a - b);
    const mid = Math.floor(s.length / 2);
    const median = s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
    const r2 = (n: number) => Math.round(n * 100) / 100;
    return { count: s.length, median: r2(median), min: r2(s[0]), max: r2(s[s.length - 1]), mean: r2(s.reduce((a, b) => a + b, 0) / s.length) };
  };
  return c.json({
    engagements,
    per_engagement_total: stats(engagements.map((e) => e.total_hours)),
    per_active_month: stats(engagements.flatMap((e) => e.monthly.map((m) => m.hours))),
  });
});

/** Hours, pay, expenses and late entries per person per month. */
reportRoutes.get('/reports/contractors', requireAdmin, async (c) => {
  const settings = await getSettings(c.env.DB);
  const month = c.req.query('month') ? reqMonth(c.req.query('month')) : monthOf(localToday(settings.timezone));
  return c.json({ month, people: await contractorSummary(c.env.DB, month) });
});

export async function contractorSummary(db: D1Database, month: string) {
  const { from, to } = monthRange(month);
  const { results: lines } = await db
    .prepare(
      `SELECT te.user_id, u.name AS worker, c.name AS client, e.name AS engagement, te.pay_rate_cents,
              SUM(te.minutes) AS minutes, SUM(te.is_late) AS late
         FROM time_entries te JOIN users u ON u.id = te.user_id
         JOIN engagements e ON e.id = te.engagement_id JOIN clients c ON c.id = e.client_id
        WHERE te.work_date BETWEEN ? AND ?
        GROUP BY te.user_id, e.id, te.pay_rate_cents ORDER BY u.name, c.name, e.name`,
    )
    .bind(from, to)
    .all<{ user_id: number; worker: string; client: string; engagement: string; pay_rate_cents: number; minutes: number; late: number }>();
  const { results: exp } = await db
    .prepare('SELECT user_id, SUM(amount_cents) AS cents FROM expenses WHERE expense_date BETWEEN ? AND ? AND reimbursable = 1 GROUP BY user_id')
    .bind(from, to)
    .all<{ user_id: number; cents: number }>();
  const { results: approvals } = await db
    .prepare('SELECT ca.*, u.name AS approved_by_name FROM contractor_approvals ca JOIN users u ON u.id = ca.approved_by WHERE month = ?')
    .bind(month)
    .all<{ user_id: number; approved_at: string; approved_by_name: string; note: string; hours: number; pay_cents: number }>();
  const people = new Map<number, { user_id: number; worker: string; minutes: number; hours: number; pay_cents: number; expense_cents: number; late_entries: number; missing_pay_rate: boolean; lines: unknown[]; approval: unknown }>();
  for (const l of lines) {
    const p = people.get(l.user_id) ?? { user_id: l.user_id, worker: l.worker, minutes: 0, hours: 0, pay_cents: 0, expense_cents: 0, late_entries: 0, missing_pay_rate: false, lines: [], approval: null };
    const pay = amountCents(l.minutes, l.pay_rate_cents);
    p.minutes += l.minutes;
    p.pay_cents += pay;
    p.late_entries += l.late;
    if (!l.pay_rate_cents) p.missing_pay_rate = true;
    p.lines.push({ client: l.client, engagement: l.engagement, hours: hours(l.minutes), pay_rate_cents: l.pay_rate_cents, pay_cents: pay });
    people.set(l.user_id, p);
  }
  for (const e of exp) {
    const p = people.get(e.user_id);
    if (p) p.expense_cents = e.cents;
    else {
      const u = await db.prepare('SELECT name FROM users WHERE id = ?').bind(e.user_id).first<{ name: string }>();
      people.set(e.user_id, { user_id: e.user_id, worker: u?.name ?? 'Unknown', minutes: 0, hours: 0, pay_cents: 0, expense_cents: e.cents, late_entries: 0, missing_pay_rate: false, lines: [], approval: null });
    }
  }
  for (const p of people.values()) {
    p.hours = hours(p.minutes);
    p.approval = approvals.find((a) => a.user_id === p.user_id) ?? null;
  }
  return [...people.values()].sort((a, b) => a.worker.localeCompare(b.worker));
}
