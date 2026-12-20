/**
 * Builds month-end invoice models (used by the preview screen and the QuickBooks push)
 * and per-engagement cost/margin figures (used by alerts, the dashboard and reports).
 */
import type { Settings } from './settings';
import { amountCents, billAmountCents, hours, roundUpMinutes } from './money';
import { localToday, monthRange, daysBetween, monthsInclusive, nextMonth } from './time';

export interface InvoiceLine {
  entry_id: number;
  date: string;
  person: string;
  work_type_id: number;
  work_type: string;
  qbo_item_id: string | null;
  task: string;
  notes: string;
  minutes: number;
  billed_minutes: number;
  hours: number;
  billed_hours: number;
  rate_cents: number;
  amount_cents: number;
  billable: boolean;
  written_down: boolean;
  warnings: string[];
}

export interface InvoiceExpense {
  expense_id: number;
  date: string;
  person: string;
  category: string;
  notes: string;
  amount_cents: number;
}

export interface InvoiceSection {
  engagement_id: number;
  engagement_name: string;
  po_code: string | null;
  billing_model: 'hourly' | 'fixed_fee';
  monthly_fee_cents: number | null;
  /** Month whose fixed fee this invoice carries (next month when billed in advance), or null. */
  fee_month: string | null;
  fee_description: string | null;
  rounding_minutes: number;
  lines: InvoiceLine[];
  expenses: InvoiceExpense[];
  hours_total: number;
  billed_hours_total: number;
  time_amount_cents: number;
  expense_amount_cents: number;
  total_cents: number;
}

export interface InvoiceModel {
  key: string; // "client-<id>" or "client-<id>-eng-<id>"
  client_id: number;
  client_name: string;
  engagement_id: number | null;
  qbo_customer_id: string | null;
  qbo_customer_name: string | null;
  month: string;
  sections: InvoiceSection[];
  hours_total: number;
  billed_hours_total: number;
  expense_amount_cents: number;
  total_cents: number;
  warnings: string[];
  /** Customer message printed on the QuickBooks invoice. */
  memo: string;
  pushed: { id: number; qbo_invoice_id: string | null; qbo_doc_number: string | null; pushed_at: string } | null;
}

interface EntryRow {
  id: number;
  work_date: string;
  user_name: string;
  client_id: number;
  client_name: string;
  qbo_customer_id: string | null;
  qbo_customer_name: string | null;
  invoice_layout: 'combined' | 'per_engagement';
  engagement_id: number;
  engagement_name: string;
  po_code: string | null;
  billing_model: 'hourly' | 'fixed_fee';
  monthly_fee_cents: number | null;
  rounding_minutes: number;
  work_type_id: number;
  work_type: string;
  qbo_item_id: string | null;
  task: string;
  notes: string;
  minutes: number;
  billable: number;
  bill_rate_cents: number;
  bill_minutes_override: number | null;
  is_late: number;
  long_timer: number;
  status: string;
  invoice_id: number | null;
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/**
 * MinuteDock's retainer line: "Managed Care Contracting - SOW effective 9/1/2026 - December 2026 - month 4/12".
 * The month counter starts at the engagement start date; the term runs to the end date when one is set.
 */
export function feeDescription(name: string, start: string | null, end: string | null, feeMonth: string): string {
  const [y, m] = feeMonth.split('-').map(Number);
  const parts = [name];
  if (start) {
    const [sy, sm, sd] = start.split('-').map(Number);
    parts.push(`SOW effective ${sm}/${sd}/${sy}`);
  }
  parts.push(`${MONTHS[m - 1]} ${y}`);
  if (start) {
    const n = monthsInclusive(start.slice(0, 7), feeMonth);
    parts.push(end ? `month ${n}/${monthsInclusive(start.slice(0, 7), end.slice(0, 7))}` : `month ${n}`);
  }
  return parts.join(' - ');
}

/** Build one invoice model per client (or per engagement when the client is set that way). */
export async function buildInvoices(db: D1Database, month: string, clientId?: number): Promise<InvoiceModel[]> {
  const { from, to } = monthRange(month);
  const clientFilter = clientId ? 'AND c.id = ?' : '';
  const binds: (string | number)[] = clientId ? [from, to, clientId] : [from, to];

  const entries = await db
    .prepare(
      `SELECT te.id, te.work_date, u.name AS user_name,
              c.id AS client_id, c.name AS client_name, c.qbo_customer_id, c.qbo_customer_name, c.invoice_layout,
              e.id AS engagement_id, e.name AS engagement_name, e.po_code, e.billing_model, e.monthly_fee_cents,
              COALESCE(e.rounding_minutes, c.rounding_minutes) AS rounding_minutes,
              w.id AS work_type_id, w.name AS work_type, w.qbo_item_id, t.name AS task,
              te.notes, te.minutes, te.billable, te.bill_rate_cents, te.bill_minutes_override,
              te.is_late, te.long_timer, te.status, te.invoice_id
         FROM time_entries te
         JOIN users u ON u.id = te.user_id
         JOIN engagements e ON e.id = te.engagement_id
         JOIN clients c ON c.id = e.client_id
         JOIN work_types w ON w.id = te.work_type_id
         JOIN tasks t ON t.id = te.task_id
        WHERE te.work_date BETWEEN ? AND ? AND (te.source = 'app' OR (te.status = 'open' AND te.invoice_id IS NULL)) ${clientFilter}
        ORDER BY c.name, e.name, te.work_date, u.name, te.id`,
    )
    .bind(...binds)
    .all<EntryRow>();

  const expenses = await db
    .prepare(
      `SELECT x.id, x.expense_date, u.name AS user_name, x.category, x.notes, x.amount_cents,
              e.id AS engagement_id, c.id AS client_id
         FROM expenses x
         JOIN users u ON u.id = x.user_id
         JOIN engagements e ON e.id = x.engagement_id
         JOIN clients c ON c.id = e.client_id
        WHERE x.expense_date BETWEEN ? AND ? AND x.rebillable = 1 ${clientFilter}
        ORDER BY x.expense_date, x.id`,
    )
    .bind(...binds)
    .all<{ id: number; expense_date: string; user_name: string; category: string; notes: string; amount_cents: number; engagement_id: number; client_id: number }>();

  // Fixed-fee engagements bill their fee even in a month with no entries. A fee billed in advance
  // goes out with the previous month's invoices (December's retainer with November's hours).
  const next = nextMonth(month);
  const fixedFeeAll = await db
    .prepare(
      `SELECT c.id AS client_id, c.name AS client_name, c.qbo_customer_id, c.qbo_customer_name, c.invoice_layout,
              e.id AS engagement_id, e.name AS engagement_name, e.po_code, e.monthly_fee_cents, e.fee_timing, e.start_date, e.end_date,
              COALESCE(e.rounding_minutes, c.rounding_minutes) AS rounding_minutes
         FROM engagements e JOIN clients c ON c.id = e.client_id
        WHERE e.billing_model = 'fixed_fee' AND e.active = 1 ${clientFilter}`,
    )
    .bind(...(clientId ? [clientId] : []))
    .all<Omit<EntryRow, 'id'> & { fee_timing: 'advance' | 'arrears'; start_date: string | null; end_date: string | null }>();
  const fixedFee = fixedFeeAll.results
    .map((f) => ({ ...f, fee_month: f.fee_timing === 'arrears' ? month : next }))
    .filter((f) => {
      const r = monthRange(f.fee_month);
      return (!f.start_date || f.start_date <= r.to) && (!f.end_date || f.end_date >= r.from);
    });

  const memos = await db
    .prepare('SELECT invoice_key, memo FROM invoice_memos WHERE month = ?')
    .bind(month)
    .all<{ invoice_key: string; memo: string }>();
  const defaultMemo = await db.prepare("SELECT value FROM settings WHERE key = 'invoice_customer_memo'").first<{ value: string }>();
  const memoFor = (key: string) => {
    const m = memos.results.find((x) => x.invoice_key === key);
    if (m) return m.memo;
    try { return defaultMemo ? (JSON.parse(defaultMemo.value) as string) : ''; } catch { return ''; }
  };

  const pushed = await db
    .prepare('SELECT id, client_id, engagement_id, qbo_invoice_id, qbo_doc_number, pushed_at FROM invoices WHERE month = ? AND source = ?')
    .bind(month, 'app')
    .all<{ id: number; client_id: number; engagement_id: number | null; qbo_invoice_id: string | null; qbo_doc_number: string | null; pushed_at: string }>();

  const invoices = new Map<string, InvoiceModel>();
  const sectionOf = new Map<number, InvoiceSection>();

  const ensure = (r: {
    client_id: number; client_name: string; qbo_customer_id: string | null; qbo_customer_name: string | null;
    invoice_layout: string; engagement_id: number; engagement_name: string; po_code: string | null;
    billing_model: 'hourly' | 'fixed_fee'; monthly_fee_cents: number | null; rounding_minutes: number;
  }): InvoiceSection => {
    const perEng = r.invoice_layout === 'per_engagement';
    const key = perEng ? `client-${r.client_id}-eng-${r.engagement_id}` : `client-${r.client_id}`;
    let inv = invoices.get(key);
    if (!inv) {
      const p = pushed.results.find((x) => x.client_id === r.client_id && (perEng ? x.engagement_id === r.engagement_id : x.engagement_id === null));
      inv = {
        key, client_id: r.client_id, client_name: r.client_name, engagement_id: perEng ? r.engagement_id : null,
        qbo_customer_id: r.qbo_customer_id, qbo_customer_name: r.qbo_customer_name, month, sections: [],
        hours_total: 0, billed_hours_total: 0, expense_amount_cents: 0, total_cents: 0, warnings: [], memo: memoFor(key),
        pushed: p ? { id: p.id, qbo_invoice_id: p.qbo_invoice_id, qbo_doc_number: p.qbo_doc_number, pushed_at: p.pushed_at } : null,
      };
      invoices.set(key, inv);
    }
    let sec = sectionOf.get(r.engagement_id);
    if (!sec) {
      sec = {
        engagement_id: r.engagement_id, engagement_name: r.engagement_name, po_code: r.po_code,
        billing_model: r.billing_model, monthly_fee_cents: r.monthly_fee_cents, fee_month: null, fee_description: null,
        rounding_minutes: r.rounding_minutes, lines: [], expenses: [], hours_total: 0, billed_hours_total: 0, time_amount_cents: 0, expense_amount_cents: 0, total_cents: 0,
      };
      sectionOf.set(r.engagement_id, sec);
      inv.sections.push(sec);
    }
    return sec;
  };

  for (const f of fixedFee) {
    const sec = ensure({ ...f, billing_model: 'fixed_fee' });
    sec.fee_month = f.fee_month;
    sec.fee_description = feeDescription(f.engagement_name, f.start_date, f.end_date, f.fee_month);
  }

  for (const r of entries.results) {
    const sec = ensure(r);
    const billedMinutes = r.bill_minutes_override ?? roundUpMinutes(r.minutes, r.rounding_minutes);
    const billable = r.billable === 1;
    const amount = billable && r.billing_model === 'hourly' ? billAmountCents(billedMinutes, r.bill_rate_cents) : 0;
    const warnings: string[] = [];
    if (!r.notes.trim()) warnings.push('No notes');
    if (r.is_late) warnings.push('Entered late');
    if (r.long_timer) warnings.push('Timer ran long');
    if (billable && r.billing_model === 'hourly' && r.bill_rate_cents === 0) warnings.push('No bill rate');
    sec.lines.push({
      entry_id: r.id, date: r.work_date, person: r.user_name, work_type_id: r.work_type_id, work_type: r.work_type,
      qbo_item_id: r.qbo_item_id, task: r.task, notes: r.notes, minutes: r.minutes, billed_minutes: billable ? billedMinutes : 0,
      hours: hours(r.minutes), billed_hours: billable ? hours(billedMinutes) : 0, rate_cents: r.bill_rate_cents,
      amount_cents: amount, billable, written_down: r.bill_minutes_override !== null, warnings,
    });
  }

  for (const x of expenses.results) {
    const sec = sectionOf.get(x.engagement_id);
    if (!sec) {
      // Engagement with expenses but no time this month.
      const meta = await db
        .prepare(
          `SELECT c.id AS client_id, c.name AS client_name, c.qbo_customer_id, c.qbo_customer_name, c.invoice_layout,
                  e.id AS engagement_id, e.name AS engagement_name, e.po_code, e.billing_model, e.monthly_fee_cents,
                  COALESCE(e.rounding_minutes, c.rounding_minutes) AS rounding_minutes
             FROM engagements e JOIN clients c ON c.id = e.client_id WHERE e.id = ?`,
        )
        .bind(x.engagement_id)
        .first<Omit<EntryRow, 'id'>>();
      if (!meta) continue;
      ensure(meta);
    }
    sectionOf.get(x.engagement_id)!.expenses.push({
      expense_id: x.id, date: x.expense_date, person: x.user_name, category: x.category, notes: x.notes, amount_cents: x.amount_cents,
    });
  }

  for (const inv of invoices.values()) {
    for (const sec of inv.sections) {
      sec.hours_total = hours(sec.lines.reduce((s, l) => s + l.minutes, 0));
      sec.billed_hours_total = hours(sec.lines.reduce((s, l) => s + l.billed_minutes, 0));
      sec.time_amount_cents = sec.billing_model === 'fixed_fee'
        ? (sec.fee_month ? sec.monthly_fee_cents ?? 0 : 0)
        : sec.lines.reduce((s, l) => s + l.amount_cents, 0);
      sec.expense_amount_cents = sec.expenses.reduce((s, x) => s + x.amount_cents, 0);
      sec.total_cents = sec.time_amount_cents + sec.expense_amount_cents;
      inv.hours_total += sec.hours_total;
      inv.billed_hours_total += sec.billed_hours_total;
      inv.expense_amount_cents += sec.expense_amount_cents;
      inv.total_cents += sec.total_cents;
    }
    inv.hours_total = Math.round(inv.hours_total * 100) / 100;
    inv.billed_hours_total = Math.round(inv.billed_hours_total * 100) / 100;
    if (!inv.qbo_customer_id) inv.warnings.push('Not linked to a QuickBooks customer');
    const lineWarnings = inv.sections.flatMap((s) => s.lines).filter((l) => l.warnings.length).length;
    if (lineWarnings) inv.warnings.push(`${lineWarnings} ${lineWarnings === 1 ? 'entry needs' : 'entries need'} a look`);
  }

  return [...invoices.values()].sort((a, b) => a.client_name.localeCompare(b.client_name));
}

export interface EngagementStats {
  engagement_id: number;
  engagement_name: string;
  client_id: number;
  client_name: string;
  billing_model: 'hourly' | 'fixed_fee';
  minutes: number;
  hours: number;
  cost_cents: number;
  owner_cost_cents: number; // part of cost_cents from admins' own time (Marc at his rate)
  billed_cents: number;
  missing_pay_rate_minutes: number;
  monthly_fee_cents: number | null;
  target_margin_pct: number | null;
  ceiling_cents: number | null;
  shadow_rate_cents: number | null;
  shadow_hours_available: number | null;
  budget_hours: number | null;
  budget_cents: number | null;
  pct_of_limit: number | null; // cost vs ceiling (fixed fee) or usage vs budget (hourly)
  projected_cents: number | null; // projected month-end cost (fixed fee) or billed amount (hourly)
  projected_pct: number | null;
  margin_cents: number;
  margin_pct: number | null;
}

/** Cost, billing and limit usage for every engagement with activity or a limit in a month. */
export async function engagementStats(db: D1Database, month: string, settings: Settings): Promise<EngagementStats[]> {
  const { from, to, days } = monthRange(month);
  const ownerFilter = settings.owner_time_counts_as_cost ? '1' : "u.role <> 'admin'";
  const { results } = await db
    .prepare(
      `SELECT e.id AS engagement_id, e.name AS engagement_name, c.id AS client_id, c.name AS client_name,
              e.billing_model, e.monthly_fee_cents, e.target_margin_pct, e.shadow_rate_cents, e.budget_hours, e.budget_cents,
              COALESCE(e.rounding_minutes, c.rounding_minutes) AS rounding_minutes,
              te.minutes, te.billable, te.bill_rate_cents, te.pay_rate_cents, te.bill_minutes_override,
              CASE WHEN te.id IS NULL THEN 0 WHEN ${ownerFilter} THEN 1 ELSE 0 END AS counts_as_cost,
              CASE WHEN u.role = 'admin' THEN 1 ELSE 0 END AS is_owner
         FROM engagements e
         JOIN clients c ON c.id = e.client_id
         LEFT JOIN time_entries te ON te.engagement_id = e.id AND te.work_date BETWEEN ? AND ?
         LEFT JOIN users u ON u.id = te.user_id
        WHERE te.id IS NOT NULL
           OR (e.active = 1 AND (e.billing_model = 'fixed_fee' OR e.budget_hours IS NOT NULL OR e.budget_cents IS NOT NULL))`,
    )
    .bind(from, to)
    .all<{
      engagement_id: number; engagement_name: string; client_id: number; client_name: string;
      billing_model: 'hourly' | 'fixed_fee'; monthly_fee_cents: number | null; target_margin_pct: number | null;
      shadow_rate_cents: number | null; budget_hours: number | null; budget_cents: number | null; rounding_minutes: number;
      minutes: number | null; billable: number | null; bill_rate_cents: number | null; pay_rate_cents: number | null;
      bill_minutes_override: number | null; counts_as_cost: number; is_owner: number;
    }>();

  const map = new Map<number, EngagementStats>();
  for (const r of results) {
    let s = map.get(r.engagement_id);
    if (!s) {
      const ceiling = r.billing_model === 'fixed_fee' && r.monthly_fee_cents !== null
        ? Math.round(r.monthly_fee_cents * (1 - (r.target_margin_pct ?? 0) / 100))
        : null;
      s = {
        engagement_id: r.engagement_id, engagement_name: r.engagement_name, client_id: r.client_id, client_name: r.client_name,
        billing_model: r.billing_model, minutes: 0, hours: 0, cost_cents: 0, owner_cost_cents: 0, billed_cents: 0, missing_pay_rate_minutes: 0,
        monthly_fee_cents: r.monthly_fee_cents, target_margin_pct: r.target_margin_pct, ceiling_cents: ceiling,
        shadow_rate_cents: r.shadow_rate_cents,
        shadow_hours_available: r.monthly_fee_cents && r.shadow_rate_cents ? Math.round((r.monthly_fee_cents / r.shadow_rate_cents) * 100) / 100 : null,
        budget_hours: r.budget_hours, budget_cents: r.budget_cents,
        pct_of_limit: null, projected_cents: null, projected_pct: null, margin_cents: 0, margin_pct: null,
      };
      map.set(r.engagement_id, s);
    }
    if (r.minutes === null) continue;
    s.minutes += r.minutes;
    if (r.counts_as_cost) {
      const cost = amountCents(r.minutes, r.pay_rate_cents ?? 0);
      s.cost_cents += cost;
      if (r.is_owner) s.owner_cost_cents += cost;
      if (!r.pay_rate_cents) s.missing_pay_rate_minutes += r.minutes;
    }
    if (r.billing_model === 'hourly' && r.billable) {
      const billed = r.bill_minutes_override ?? roundUpMinutes(r.minutes, r.rounding_minutes);
      s.billed_cents += billAmountCents(billed, r.bill_rate_cents ?? 0);
    }
  }

  // How far through the month we are, for pace projections.
  const today = localToday(settings.timezone);
  const elapsed = today < from ? 0 : today > to ? days : daysBetween(from, today) + 1;

  for (const s of map.values()) {
    s.hours = hours(s.minutes);
    if (s.billing_model === 'fixed_fee') s.billed_cents = s.monthly_fee_cents ?? 0;
    s.margin_cents = s.billed_cents - s.cost_cents;
    s.margin_pct = s.billed_cents ? Math.round((s.margin_cents / s.billed_cents) * 1000) / 10 : null;
    const scale = elapsed > 0 ? days / elapsed : 0;
    if (s.billing_model === 'fixed_fee' && s.ceiling_cents) {
      s.pct_of_limit = Math.round((s.cost_cents / s.ceiling_cents) * 1000) / 10;
      s.projected_cents = Math.round(s.cost_cents * scale);
      s.projected_pct = Math.round((s.projected_cents / s.ceiling_cents) * 1000) / 10;
    } else if (s.budget_cents) {
      s.pct_of_limit = Math.round((s.billed_cents / s.budget_cents) * 1000) / 10;
      s.projected_cents = Math.round(s.billed_cents * scale);
      s.projected_pct = Math.round((s.projected_cents / s.budget_cents) * 1000) / 10;
    } else if (s.budget_hours) {
      s.pct_of_limit = Math.round((s.hours / s.budget_hours) * 1000) / 10;
      s.projected_pct = Math.round(((s.hours * scale) / s.budget_hours) * 1000) / 10;
    }
  }
  return [...map.values()].sort((a, b) => a.client_name.localeCompare(b.client_name) || a.engagement_name.localeCompare(b.engagement_name));
}

export interface TotalBudget {
  scope: 'client' | 'engagement';
  id: number;
  client_name: string;
  engagement_name: string | null;
  budget_cents: number;
  used_cents: number;
  pct: number;
}

/**
 * Lifetime budgets (MinuteDock's "total" budgets): everything billed hourly so far on a
 * client or engagement against its budget, the way MinuteDock showed "budget progress".
 */
export async function totalBudgets(db: D1Database): Promise<TotalBudget[]> {
  const billed = `CAST(ROUND(COALESCE(te.bill_minutes_override,
                     ((te.minutes + COALESCE(e.rounding_minutes, c.rounding_minutes) - 1) / COALESCE(e.rounding_minutes, c.rounding_minutes))
                       * COALESCE(e.rounding_minutes, c.rounding_minutes)) * te.bill_rate_cents / 60.0) AS INTEGER)`;
  const { results } = await db
    .prepare(
      `SELECT 'engagement' AS scope, e.id, c.name AS client_name, e.name AS engagement_name, e.budget_total_cents AS budget_cents,
              COALESCE((SELECT SUM(${billed}) FROM time_entries te WHERE te.engagement_id = e.id AND te.billable = 1), 0) AS used_cents
         FROM engagements e JOIN clients c ON c.id = e.client_id
        WHERE e.budget_total_cents > 0 AND e.billing_model = 'hourly'
       UNION ALL
       SELECT 'client', c.id, c.name, NULL, c.budget_total_cents,
              COALESCE((SELECT SUM(${billed}) FROM time_entries te JOIN engagements e ON e.id = te.engagement_id
                         WHERE e.client_id = c.id AND te.billable = 1 AND e.billing_model = 'hourly'), 0)
         FROM clients c
        WHERE c.budget_total_cents > 0`,
    )
    .all<Omit<TotalBudget, 'pct'>>();
  return results
    .map((r) => ({ ...r, pct: Math.round((r.used_cents / r.budget_cents) * 1000) / 10 }))
    .sort((a, b) => b.pct - a.pct);
}
