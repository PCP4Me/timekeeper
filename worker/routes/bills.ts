/**
 * Contractor bills. A contractor submits a month: the app adds up their time at exact minutes
 * and their pay rates, plus reimbursable expenses, emails the bill to the admins, and locks the
 * month for them. An admin approves it (which also marks it matched on Month end) or sends it
 * back with a reason, which unlocks the month again.
 */
import { Hono } from 'hono';
import type { AppEnv, Env } from '../types';
import { requireAdmin } from '../auth';
import { audit } from '../lib/audit';
import { fail, optStr, reqMonth, toInt } from '../lib/http';
import { amountCents, hours } from '../lib/money';
import { escapeHtml, sendOnce } from '../lib/email';
import { getSettings } from '../lib/settings';
import { localToday, monthOf, monthRange, nowIso } from '../lib/time';

export const billRoutes = new Hono<AppEnv>();

export interface BillTimeLine {
  date: string; client: string; engagement: string; work_type: string; task: string; notes: string;
  minutes: number; hours: number; pay_rate_cents: number; amount_cents: number;
}
export interface BillExpenseLine { date: string; client: string; engagement: string; category: string; notes: string; amount_cents: number }
export interface BillSummaryLine { client: string; engagement: string; pay_rate_cents: number; minutes: number; hours: number; amount_cents: number }
export interface BillModel {
  user_id: number; name: string; email: string; bills_as: string; month: string;
  time: BillTimeLine[]; expenses: BillExpenseLine[]; summary: BillSummaryLine[];
  minutes: number; hours: number; pay_cents: number; expense_cents: number; total_cents: number; missing_pay_rate: boolean;
}

export interface BillRecord {
  id: number; user_id: number; month: string; bills_as: string; minutes: number; pay_cents: number; expense_cents: number;
  total_cents: number; snapshot: string; note: string; status: 'submitted' | 'approved' | 'returned'; submitted_at: string;
  reviewed_by: number | null; reviewed_at: string | null; return_reason: string | null;
}

/** The bill as it stands now, built from the person's entries. Pay is exact minutes, never rounded. */
export async function buildBill(db: D1Database, userId: number, month: string): Promise<BillModel> {
  const u = await db.prepare('SELECT id, name, email, bills_as FROM users WHERE id = ?').bind(userId).first<{ id: number; name: string; email: string; bills_as: string | null }>();
  if (!u) fail(404, 'Person not found');
  const { from, to } = monthRange(month);
  const { results: rows } = await db
    .prepare(
      `SELECT te.work_date AS date, c.name AS client, e.name AS engagement, w.name AS work_type, t.name AS task, te.notes,
              te.minutes, te.pay_rate_cents
         FROM time_entries te
         JOIN engagements e ON e.id = te.engagement_id JOIN clients c ON c.id = e.client_id
         JOIN work_types w ON w.id = te.work_type_id JOIN tasks t ON t.id = te.task_id
        WHERE te.user_id = ? AND te.work_date BETWEEN ? AND ?
        ORDER BY te.work_date, te.id`,
    )
    .bind(userId, from, to)
    .all<{ date: string; client: string; engagement: string; work_type: string; task: string; notes: string; minutes: number; pay_rate_cents: number }>();
  const { results: exp } = await db
    .prepare(
      `SELECT x.expense_date AS date, c.name AS client, e.name AS engagement, x.category, x.notes, x.amount_cents
         FROM expenses x JOIN engagements e ON e.id = x.engagement_id JOIN clients c ON c.id = e.client_id
        WHERE x.user_id = ? AND x.reimbursable = 1 AND x.expense_date BETWEEN ? AND ?
        ORDER BY x.expense_date, x.id`,
    )
    .bind(userId, from, to)
    .all<BillExpenseLine>();

  const time: BillTimeLine[] = rows.map((r) => ({ ...r, hours: hours(r.minutes), amount_cents: amountCents(r.minutes, r.pay_rate_cents) }));
  const groups = new Map<string, BillSummaryLine>();
  for (const l of time) {
    const key = `${l.client}\u0000${l.engagement}\u0000${l.pay_rate_cents}`;
    const g = groups.get(key) ?? { client: l.client, engagement: l.engagement, pay_rate_cents: l.pay_rate_cents, minutes: 0, hours: 0, amount_cents: 0 };
    g.minutes += l.minutes;
    groups.set(key, g);
  }
  // Each summary line is priced on its total minutes, so the bill's lines add up exactly.
  const summary = [...groups.values()].map((g) => ({ ...g, hours: hours(g.minutes), amount_cents: amountCents(g.minutes, g.pay_rate_cents) }))
    .sort((a, b) => a.client.localeCompare(b.client) || a.engagement.localeCompare(b.engagement) || b.pay_rate_cents - a.pay_rate_cents);
  const minutes = time.reduce((s, l) => s + l.minutes, 0);
  const pay = summary.reduce((s, g) => s + g.amount_cents, 0);
  const expenseCents = exp.reduce((s, x) => s + x.amount_cents, 0);
  return {
    user_id: u.id, name: u.name, email: u.email, bills_as: u.bills_as?.trim() || u.name, month,
    time, expenses: exp, summary, minutes, hours: hours(minutes), pay_cents: pay, expense_cents: expenseCents,
    total_cents: pay + expenseCents, missing_pay_rate: time.some((l) => !l.pay_rate_cents),
  };
}

export async function getBillRecord(db: D1Database, userId: number, month: string): Promise<BillRecord | null> {
  return db.prepare('SELECT * FROM contractor_bills WHERE user_id = ? AND month = ?').bind(userId, month).first<BillRecord>();
}

/** True when the person's bill for this month is in and the month is locked for them. */
export async function billLocks(db: D1Database, userId: number, month: string): Promise<boolean> {
  const row = await db
    .prepare("SELECT 1 AS ok FROM contractor_bills WHERE user_id = ? AND month = ? AND status IN ('submitted', 'approved')")
    .bind(userId, month)
    .first();
  return !!row;
}

const MON = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const monthName = (m: string) => `${MON[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}`;
const usd = (cents: number) => (cents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' });

export function billEmailHtml(b: BillModel, note: string, appUrl: string): string {
  const td = 'style="padding:4px 8px;border-bottom:1px solid #e7e5e4;vertical-align:top"';
  const tdr = 'style="padding:4px 8px;border-bottom:1px solid #e7e5e4;text-align:right;white-space:nowrap"';
  const th = 'style="padding:4px 8px;text-align:left;background:#f5f5f4"';
  const thr = 'style="padding:4px 8px;text-align:right;background:#f5f5f4"';
  const summary = b.summary.map((g) =>
    `<tr><td ${td}>${escapeHtml(g.client)} / ${escapeHtml(g.engagement)}</td><td ${tdr}>${g.hours.toFixed(2)}</td><td ${tdr}>${usd(g.pay_rate_cents)}</td><td ${tdr}>${usd(g.amount_cents)}</td></tr>`).join('');
  const expenses = b.expenses.map((x) =>
    `<tr><td ${td}>${x.date}</td><td ${td}>${escapeHtml(x.client)} / ${escapeHtml(x.engagement)}</td><td ${td}>${escapeHtml(x.category)}${x.notes ? `: ${escapeHtml(x.notes)}` : ''}</td><td ${tdr}>${usd(x.amount_cents)}</td></tr>`).join('');
  const detail = b.time.map((l) =>
    `<tr><td ${td}>${l.date}</td><td ${td}>${escapeHtml(l.client)} / ${escapeHtml(l.engagement)}</td><td ${td}>${escapeHtml(l.work_type)} / ${escapeHtml(l.task)}${l.notes ? `<br><span style="color:#57534e">${escapeHtml(l.notes)}</span>` : ''}</td><td ${tdr}>${l.hours.toFixed(2)}</td><td ${tdr}>${usd(l.pay_rate_cents)}</td><td ${tdr}>${usd(l.amount_cents)}</td></tr>`).join('');
  return `<div style="font-family:Segoe UI,Arial,sans-serif;font-size:14px;color:#1f2937;max-width:820px">
  <h2 style="font-size:18px;margin:0 0 4px">Bill from ${escapeHtml(b.bills_as)} for ${monthName(b.month)}</h2>
  <p style="margin:0 0 12px;color:#57534e">Submitted by ${escapeHtml(b.name)} in Timekeeper. Hours are exact minutes as logged.</p>
  <table style="border-collapse:collapse;margin-bottom:12px">
    <tr><td style="padding:2px 12px 2px 0">Time</td><td style="text-align:right">${b.hours.toFixed(2)} h = ${usd(b.pay_cents)}</td></tr>
    <tr><td style="padding:2px 12px 2px 0">Expenses</td><td style="text-align:right">${usd(b.expense_cents)}</td></tr>
    <tr><td style="padding:2px 12px 2px 0"><b>Total due</b></td><td style="text-align:right"><b>${usd(b.total_cents)}</b></td></tr>
  </table>
  ${note ? `<p><b>Note:</b> ${escapeHtml(note)}</p>` : ''}
  ${b.missing_pay_rate ? '<p style="color:#b45309"><b>Some entries have no pay rate.</b> Set the rate in People before approving.</p>' : ''}
  <h3 style="font-size:15px;margin:16px 0 6px">By client</h3>
  <table style="border-collapse:collapse;width:100%"><tr><th ${th}>Client / engagement</th><th ${thr}>Hours</th><th ${thr}>Rate</th><th ${thr}>Amount</th></tr>${summary}</table>
  ${b.expenses.length ? `<h3 style="font-size:15px;margin:16px 0 6px">Expenses</h3><table style="border-collapse:collapse;width:100%"><tr><th ${th}>Date</th><th ${th}>Client / engagement</th><th ${th}>What</th><th ${thr}>Amount</th></tr>${expenses}</table>` : ''}
  <h3 style="font-size:15px;margin:16px 0 6px">Every entry</h3>
  <table style="border-collapse:collapse;width:100%;font-size:13px"><tr><th ${th}>Date</th><th ${th}>Client / engagement</th><th ${th}>Work</th><th ${thr}>Hours</th><th ${thr}>Rate</th><th ${thr}>Amount</th></tr>${detail}</table>
  <p style="margin-top:20px"><a href="${escapeHtml(appUrl)}/#/monthend?month=${b.month}&tab=contractors" style="background:#0f766e;color:#fff;padding:8px 14px;border-radius:6px;text-decoration:none">Review in Timekeeper</a></p>
</div>`;
}

async function adminEmails(db: D1Database): Promise<string[]> {
  const { results } = await db.prepare("SELECT email FROM users WHERE role = 'admin' AND active = 1").all<{ email: string }>();
  return results.map((r) => r.email);
}

function targetUser(c: { get: (k: 'user') => { id: number; role: string } }, raw: string | undefined): number {
  const me = c.get('user');
  if (!raw) return me.id;
  const id = toInt(raw, 'user');
  if (id !== me.id && me.role !== 'admin') fail(403, 'You can only see your own bill');
  return id;
}

/** Bill preview plus its submitted record, for the person (or an admin looking at someone). */
billRoutes.get('/bills/:month', async (c) => {
  const month = reqMonth(c.req.param('month'));
  const userId = targetUser(c, c.req.query('user'));
  const [bill, record] = await Promise.all([buildBill(c.env.DB, userId, month), getBillRecord(c.env.DB, userId, month)]);
  // Once submitted, show what was sent; flag it if entries changed since (only admins can change them).
  const submitted = record && record.status !== 'returned' ? (JSON.parse(record.snapshot) as BillModel) : null;
  const changed = !!submitted && (submitted.minutes !== bill.minutes || submitted.total_cents !== bill.total_cents);
  return c.json({ bill: submitted ?? bill, current: bill, record: record ? { ...record, snapshot: undefined } : null, changed });
});

billRoutes.post('/bills/:month/submit', async (c) => {
  const me = c.get('user');
  const month = reqMonth(c.req.param('month'));
  const settings = await getSettings(c.env.DB);
  if (month > monthOf(localToday(settings.timezone))) fail(422, 'You can only bill a month that has started');
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  const note = optStr(body.note, 2000);
  const existing = await getBillRecord(c.env.DB, me.id, month);
  if (existing && existing.status !== 'returned') fail(409, `Your ${monthName(month)} bill is already in. Ask Marc or Erin to send it back if something needs to change.`);
  const bill = await buildBill(c.env.DB, me.id, month);
  if (!bill.time.length && !bill.expenses.length) fail(422, `You have no time or expenses in ${monthName(month)}`);
  const at = nowIso();
  await c.env.DB
    .prepare(
      `INSERT INTO contractor_bills (user_id, month, bills_as, minutes, pay_cents, expense_cents, total_cents, snapshot, note, status, submitted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'submitted', ?)
       ON CONFLICT (user_id, month) DO UPDATE SET bills_as = excluded.bills_as, minutes = excluded.minutes, pay_cents = excluded.pay_cents,
         expense_cents = excluded.expense_cents, total_cents = excluded.total_cents, snapshot = excluded.snapshot, note = excluded.note,
         status = 'submitted', submitted_at = excluded.submitted_at, reviewed_by = NULL, reviewed_at = NULL, return_reason = NULL`,
    )
    .bind(me.id, month, bill.bills_as, bill.minutes, bill.pay_cents, bill.expense_cents, bill.total_cents, JSON.stringify(bill), note, at)
    .run();
  await audit(c.env.DB, me.id, 'submit', 'contractor_bill', `${me.id}:${month}`, null, { minutes: bill.minutes, total_cents: bill.total_cents });
  // Admins can run a test submit that emails only themselves (Marc, 2026-12-20).
  const test = body.test === true && me.role === 'admin';
  const status = await notify(c.env, `bill:${me.id}:${month}:${at}`, test ? [me.email] : await adminEmails(c.env.DB),
    `${test ? '[Test] ' : ''}Bill from ${bill.bills_as}: ${monthName(month)}, ${usd(bill.total_cents)}`, billEmailHtml(bill, note, c.env.APP_URL));
  return c.json({ ok: true, emailed: status });
});

async function notify(env: Env, key: string, to: string[], subject: string, html: string): Promise<boolean> {
  try {
    return await sendOnce(env, 'contractor_bill', key, to, subject, html);
  } catch (e) {
    console.log(`[bill email] ${(e as Error).message}`);
    return false;
  }
}

// ---------------------------------------------------------------- admin review

billRoutes.get('/admin/bills', requireAdmin, async (c) => {
  const month = reqMonth(c.req.query('month'));
  const { results } = await c.env.DB
    .prepare(
      `SELECT b.id, b.user_id, u.name, b.month, b.bills_as, b.minutes, b.pay_cents, b.expense_cents, b.total_cents, b.note, b.status,
              b.submitted_at, b.reviewed_at, b.return_reason, r.name AS reviewed_by_name
         FROM contractor_bills b JOIN users u ON u.id = b.user_id LEFT JOIN users r ON r.id = b.reviewed_by
        WHERE b.month = ? ORDER BY u.name`,
    )
    .bind(month)
    .all();
  return c.json(results);
});

billRoutes.post('/admin/bills/:userId/:month/approve', requireAdmin, async (c) => {
  const actor = c.get('user');
  const userId = toInt(c.req.param('userId'), 'user');
  const month = reqMonth(c.req.param('month'));
  const rec = await getBillRecord(c.env.DB, userId, month);
  if (!rec || rec.status === 'returned') fail(404, 'No bill is waiting for that person and month');
  const at = nowIso();
  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE contractor_bills SET status = 'approved', reviewed_by = ?, reviewed_at = ? WHERE id = ?").bind(actor.id, at, rec.id),
    // Approving the bill is also Month end's "matched" check for this person.
    c.env.DB
      .prepare(
        `INSERT INTO contractor_approvals (user_id, month, hours, pay_cents, expense_cents, note, approved_by) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id, month) DO UPDATE SET hours = excluded.hours, pay_cents = excluded.pay_cents, expense_cents = excluded.expense_cents,
           note = excluded.note, approved_by = excluded.approved_by, approved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
      )
      .bind(userId, month, hours(rec.minutes), rec.pay_cents, rec.expense_cents, `Bill from ${rec.bills_as} approved`, actor.id),
  ]);
  await audit(c.env.DB, actor.id, 'approve', 'contractor_bill', `${userId}:${month}`, null, { total_cents: rec.total_cents });
  return c.json({ ok: true });
});

billRoutes.post('/admin/bills/:userId/:month/return', requireAdmin, async (c) => {
  const actor = c.get('user');
  const userId = toInt(c.req.param('userId'), 'user');
  const month = reqMonth(c.req.param('month'));
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  const reason = optStr(body.reason, 2000);
  const rec = await getBillRecord(c.env.DB, userId, month);
  if (!rec) fail(404, 'No bill for that person and month');
  const at = nowIso();
  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE contractor_bills SET status = 'returned', reviewed_by = ?, reviewed_at = ?, return_reason = ? WHERE id = ?").bind(actor.id, at, reason, rec.id),
    c.env.DB.prepare('DELETE FROM contractor_approvals WHERE user_id = ? AND month = ?').bind(userId, month),
  ]);
  await audit(c.env.DB, actor.id, 'return', 'contractor_bill', `${userId}:${month}`, null, { reason });
  const u = await c.env.DB.prepare('SELECT name, email FROM users WHERE id = ?').bind(userId).first<{ name: string; email: string }>();
  if (u) {
    await notify(c.env, `bill-return:${userId}:${month}:${at}`, [u.email], `Your ${monthName(month)} bill needs a change`,
      `<div style="font-family:Segoe UI,Arial,sans-serif;font-size:14px;color:#1f2937;max-width:560px">
        <p>Hi ${escapeHtml(u.name.split(' ')[0])},</p>
        <p>${escapeHtml(actor.name)} sent your ${monthName(month)} bill back so you can make a change.${reason ? ` Reason: ${escapeHtml(reason)}` : ''}</p>
        <p>Your ${monthName(month)} time is unlocked. Fix it, then submit the bill again from My bill.</p>
        <p style="margin-top:20px"><a href="${escapeHtml(c.env.APP_URL)}/#/bill?month=${month}" style="background:#0f766e;color:#fff;padding:8px 14px;border-radius:6px;text-decoration:none">Open my bill</a></p>
      </div>`);
  }
  return c.json({ ok: true });
});
