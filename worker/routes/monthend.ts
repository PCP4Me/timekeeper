/** Month-end review, invoice preview, QuickBooks push and the contractor invoice check. */
import { Hono } from 'hono';
import type { AppEnv, Env } from '../types';
import { requireAdmin } from '../auth';
import { getSettings, type Settings } from '../lib/settings';
import { audit, auditStmt } from '../lib/audit';
import { fail, optStr, reqMonth, toInt } from '../lib/http';
import { buildInvoices, engagementStats, type InvoiceModel } from '../lib/billing';
import { attachFile, authorizeUrl, createInvoice, ensureCustomer, linkCustomersByName, exchangeCode, getConnection, nextInvoiceNumber, qboConfigured, qboQuery, type QboInvoiceLine } from '../lib/qbo';
import { contractorSummary } from './reports';
import { localToday, monthRange } from '../lib/time';
import { qboQty } from '../lib/money';
import { isMonthClosed } from '../lib/rules';

export const monthEndRoutes = new Hono<AppEnv>();
monthEndRoutes.use('/monthend/*', requireAdmin);

monthEndRoutes.get('/monthend/:month', async (c) => {
  const month = reqMonth(c.req.param('month'));
  const settings = await getSettings(c.env.DB);
  // Fill in missing QuickBooks customer links by name, so the list shows who still needs one.
  if (await getConnection(c.env)) await linkCustomersByName(c.env).catch((e) => console.log(`[qbo link] ${(e as Error).message}`));
  const [invoices, stats, closed, conn] = await Promise.all([
    buildInvoices(c.env.DB, month),
    engagementStats(c.env.DB, month, settings),
    isMonthClosed(c.env.DB, month),
    getConnection(c.env),
  ]);
  const overCeiling = stats.filter((s) => s.pct_of_limit !== null && s.pct_of_limit > 100);
  // Imported time MinuteDock already invoiced isn't on these drafts. Say so, so a pre-cutover
  // month doesn't look empty (and nobody re-invoices it).
  const md = await c.env.DB
    .prepare(
      `SELECT COUNT(*) AS n, COALESCE(SUM(te.minutes), 0) AS minutes,
              COALESCE(SUM(CASE WHEN te.billable = 1 AND e.billing_model = 'hourly'
                                THEN ROUND(te.bill_rate_cents * COALESCE(te.bill_minutes_override, te.minutes) / 60.0) END), 0) AS cents
         FROM time_entries te JOIN engagements e ON e.id = te.engagement_id
        WHERE te.source = 'minutedock' AND te.status = 'billed' AND substr(te.work_date, 1, 7) = ?`,
    )
    .bind(month)
    .first<{ n: number; minutes: number; cents: number }>();
  return c.json({
    month,
    minutedock_invoiced: md && md.n ? { entries: md.n, hours: Math.round(md.minutes / 6) / 10, hourly_cents: md.cents } : null,
    closed,
    qbo_connected: !!conn,
    clients: invoices.map((inv) => ({
      key: inv.key, client_id: inv.client_id, client_name: inv.client_name, engagement_id: inv.engagement_id,
      engagements: inv.sections.map((s) => s.engagement_name), hours: inv.hours_total, billed_hours: inv.billed_hours_total,
      expense_cents: inv.expense_amount_cents, total_cents: inv.total_cents, warnings: inv.warnings,
      entry_warnings: inv.sections.flatMap((s) => s.lines).filter((l) => l.warnings.length).length,
      qbo_customer_id: inv.qbo_customer_id, pushed: inv.pushed,
    })),
    over_ceiling: overCeiling.map((s) => ({ client: s.client_name, engagement: s.engagement_name, pct: s.pct_of_limit })),
  });
});

monthEndRoutes.get('/monthend/:month/invoice/:key', async (c) => {
  const month = reqMonth(c.req.param('month'));
  const key = c.req.param('key');
  const clientId = toInt(key.split('-')[1], 'client');
  const inv = (await buildInvoices(c.env.DB, month, clientId)).find((i) => i.key === key);
  if (!inv) fail(404, 'Nothing to bill for that client this month');
  const settings = await getSettings(c.env.DB);
  const { preview, problems } = qboLines(inv, settings);
  return c.json({ ...inv, qbo_lines: preview, qbo_problems: problems, qbo_txn_date: invoiceDate(inv, settings) });
});

/** The customer message printed on one invoice. Blank resets it to the default from Settings. */
monthEndRoutes.put('/monthend/:month/invoice/:key/memo', async (c) => {
  const actor = c.get('user');
  const month = reqMonth(c.req.param('month'));
  const key = c.req.param('key');
  if (!/^client-\d+(-eng-\d+)?$/.test(key)) fail(422, 'Unknown invoice');
  const body = await c.req.json<Record<string, unknown>>();
  const memo = optStr(body.memo, 1000).trim();
  const pushed = await c.env.DB
    .prepare('SELECT 1 FROM invoices WHERE month = ? AND client_id = ? AND engagement_id IS ?')
    .bind(month, toInt(key.split('-')[1], 'client'), key.includes('-eng-') ? toInt(key.split('-')[3], 'engagement') : null)
    .first();
  if (pushed) fail(409, 'This invoice is already in QuickBooks. Change the message there.');
  if (memo) {
    await c.env.DB
      .prepare(
        `INSERT INTO invoice_memos (month, invoice_key, memo, updated_by) VALUES (?, ?, ?, ?)
         ON CONFLICT (month, invoice_key) DO UPDATE SET memo = excluded.memo, updated_by = excluded.updated_by, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
      )
      .bind(month, key, memo, actor.id)
      .run();
  } else {
    await c.env.DB.prepare('DELETE FROM invoice_memos WHERE month = ? AND invoice_key = ?').bind(month, key).run();
  }
  await audit(c.env.DB, actor.id, 'update', 'invoice_memo', `${month}:${key}`, null, { memo });
  return c.json({ ok: true });
});

monthEndRoutes.get('/monthend/:month/contractors', async (c) => {
  const month = reqMonth(c.req.param('month'));
  return c.json({ month, people: await contractorSummary(c.env.DB, month) });
});

/** Erin marks a contractor's invoice as matching the logged hours. */
monthEndRoutes.post('/monthend/:month/contractors/:userId/approve', async (c) => {
  const actor = c.get('user');
  const month = reqMonth(c.req.param('month'));
  const userId = toInt(c.req.param('userId'), 'user');
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  const p = (await contractorSummary(c.env.DB, month)).find((x) => x.user_id === userId);
  if (!p) fail(404, 'That person has no time or expenses this month');
  await c.env.DB.batch([
    c.env.DB
      .prepare(
        `INSERT INTO contractor_approvals (user_id, month, hours, pay_cents, expense_cents, note, approved_by) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id, month) DO UPDATE SET hours = excluded.hours, pay_cents = excluded.pay_cents, expense_cents = excluded.expense_cents,
           note = excluded.note, approved_by = excluded.approved_by, approved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
      )
      .bind(userId, month, p.hours, p.pay_cents, p.expense_cents, optStr(body.note, 1000), actor.id),
    auditStmt(c.env.DB, actor.id, 'approve', 'contractor_invoice', `${userId}:${month}`, null, { hours: p.hours, pay_cents: p.pay_cents }),
  ]);
  return c.json({ ok: true });
});

monthEndRoutes.delete('/monthend/:month/contractors/:userId/approve', async (c) => {
  const actor = c.get('user');
  const month = reqMonth(c.req.param('month'));
  const userId = toInt(c.req.param('userId'), 'user');
  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM contractor_approvals WHERE user_id = ? AND month = ?').bind(userId, month),
    auditStmt(c.env.DB, actor.id, 'unapprove', 'contractor_invoice', `${userId}:${month}`, null, null),
  ]);
  return c.json({ ok: true });
});

// ------------------------------------------------------------------ QuickBooks push

const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "2026-11-04" -> "4 Nov 2026", as MinuteDock wrote it. */
function mdDate(date: string): string {
  const [y, m, d] = date.split('-').map(Number);
  return `${d} ${MON[m - 1]} ${y}`;
}

export interface QboPreviewLine { description: string; item: string; qty: number; rate: number; amount: number; service_date: string | null }

/**
 * QuickBooks lines in MinuteDock's layout. Retainers are one "On Retainer" line. Hourly work is
 * one "Hours" line per entry, sorted by date then person, described as
 * "4 Nov 2026 — Ashley Graham — ACO — notes", with exact hours as the quantity and the
 * person's bill rate as the price. Rebillable expenses follow.
 */
export function qboLines(inv: InvoiceModel, settings: Settings): { lines: QboInvoiceLine[]; preview: QboPreviewLine[]; problems: string[] } {
  const problems = new Set<string>();
  const lines: QboInvoiceLine[] = [];
  const preview: QboPreviewLine[] = [];
  const money = (cents: number) => Math.round(cents) / 100;
  const itemName = (id: string | null) =>
    !id ? '(no item)'
      : id === settings.qbo_default_item_id ? settings.qbo_default_item_name ?? id
      : id === settings.qbo_fixed_fee_item_id ? settings.qbo_fixed_fee_item_name ?? id
      : id === settings.qbo_expense_item_id ? settings.qbo_expense_item_name ?? id
      : `Item ${id}`;
  const add = (description: string, item: string | null, qty: number, rateCents: number, amountCents: number, serviceDate: string | null) => {
    const text = description.slice(0, 4000);
    lines.push({
      DetailType: 'SalesItemLineDetail',
      Description: text,
      Amount: money(amountCents),
      SalesItemLineDetail: { ItemRef: { value: item ?? '' }, Qty: qty, UnitPrice: money(rateCents), ...(serviceDate ? { ServiceDate: serviceDate } : {}) },
    });
    preview.push({ description: text, item: itemName(item), qty, rate: money(rateCents), amount: money(amountCents), service_date: serviceDate });
  };

  for (const sec of inv.sections) {
    if (sec.billing_model !== 'fixed_fee' || !sec.fee_month) continue;
    const item = settings.qbo_fixed_fee_item_id ?? settings.qbo_default_item_id;
    if (!item) problems.add('Pick the QuickBooks item for retainers (e.g. "On Retainer") under Admin > Settings');
    add(sec.fee_description ?? sec.engagement_name, item, 1, sec.monthly_fee_cents ?? 0, sec.monthly_fee_cents ?? 0, null);
  }

  const hourly = inv.sections
    .filter((sec) => sec.billing_model === 'hourly')
    .flatMap((sec) => sec.lines.filter((l) => l.billable && l.billed_minutes > 0).map((l) => ({ l, sec })))
    .sort((a, b) => a.l.date.localeCompare(b.l.date) || a.l.person.localeCompare(b.l.person) || a.l.entry_id - b.l.entry_id);
  for (const { l, sec } of hourly) {
    const item = l.qbo_item_id ?? settings.qbo_default_item_id;
    if (!item) problems.add(`Pick the QuickBooks item for hours (e.g. "Hours") under Admin > Settings`);
    add(`${mdDate(l.date)} — ${l.person} — ${engPart(sec.engagement_name)}${l.notes.trim() || l.task}`, item, qboQty(l.billed_minutes), l.rate_cents, l.amount_cents, l.date);
  }

  const expenses = inv.sections.flatMap((sec) => sec.expenses.map((x) => ({ x, sec }))).sort((a, b) => a.x.date.localeCompare(b.x.date));
  for (const { x, sec } of expenses) {
    const item = settings.qbo_expense_item_id ?? settings.qbo_default_item_id;
    if (!item) problems.add('Pick a QuickBooks item for rebillable expenses under Admin > Settings');
    const category = x.category.charAt(0).toUpperCase() + x.category.slice(1);
    add(`${mdDate(x.date)} — ${x.person} — ${engPart(sec.engagement_name)}${category}${x.notes ? `: ${x.notes}` : ''}`, item, 1, x.amount_cents, x.amount_cents, x.date);
  }
  return { lines, preview, problems: [...problems] };
}

/** MinuteDock left the project out of a line when there was none; imports file those under "General". */
function engPart(name: string): string {
  return name.trim().toLowerCase() === 'general' ? '' : `${name} — `;
}

/** Hourly work and arrears fees are dated the last day of the month; an advance-only retainer invoice is dated the day it's pushed. */
function invoiceDate(inv: InvoiceModel, settings: Settings): string {
  const arrears = inv.sections.some((s) =>
    s.lines.some((l) => l.billable && l.billed_minutes > 0 && s.billing_model === 'hourly') || s.expenses.length || (s.fee_month && s.fee_month === inv.month));
  return arrears ? monthRange(inv.month).to : localToday(settings.timezone);
}

async function pushOne(env: Env, inv: InvoiceModel, settings: Settings, userId: number, numbers: { next: number | null }) {
  if (inv.pushed) return { key: inv.key, status: 'skipped', message: `Already pushed as #${inv.pushed.qbo_doc_number ?? inv.pushed.qbo_invoice_id}` };
  if (!inv.qbo_customer_id) return { key: inv.key, status: 'error', message: 'Link this client to a QuickBooks customer first' };
  if (inv.total_cents <= 0) return { key: inv.key, status: 'skipped', message: 'Nothing billable' };
  try {
    const { lines, problems } = qboLines(inv, settings);
    if (problems.length) return { key: inv.key, status: 'error', message: problems.join('. ') };
    const privateNote = `Timekeeper ${inv.month}${inv.engagement_id ? ` engagement ${inv.engagement_id}` : ''}`;
    if (numbers.next === null) numbers.next = await nextInvoiceNumber(env);
    const created = await createInvoice(env, inv.qbo_customer_id, invoiceDate(inv, settings), lines, privateNote, inv.memo, String(numbers.next));
    numbers.next += 1;
    const row = await env.DB
      .prepare(
        `INSERT INTO invoices (client_id, engagement_id, month, total_cents, qbo_invoice_id, qbo_doc_number, pushed_by)
         VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      )
      .bind(inv.client_id, inv.engagement_id, inv.month, inv.total_cents, created.Id, created.DocNumber ?? null, userId)
      .first<{ id: number }>();
    const entryIds = inv.sections.flatMap((s) => s.lines.map((l) => l.entry_id));
    const expenseIds = inv.sections.flatMap((s) => s.expenses.map((x) => x.expense_id));
    const stmts: D1PreparedStatement[] = [];
    // Mark every entry on the invoice billed (and locked), in chunks to stay under SQLite's variable limit.
    for (let i = 0; i < entryIds.length; i += 90) {
      const chunk = entryIds.slice(i, i + 90);
      stmts.push(env.DB.prepare(`UPDATE time_entries SET status = 'billed', invoice_id = ? WHERE id IN (${chunk.map(() => '?').join(',')})`).bind(row!.id, ...chunk));
    }
    for (let i = 0; i < expenseIds.length; i += 90) {
      const chunk = expenseIds.slice(i, i + 90);
      stmts.push(env.DB.prepare(`UPDATE expenses SET status = 'billed', invoice_id = ? WHERE id IN (${chunk.map(() => '?').join(',')})`).bind(row!.id, ...chunk));
    }
    stmts.push(auditStmt(env.DB, userId, 'push_invoice', 'invoice', row!.id, null, { key: inv.key, qbo_invoice_id: created.Id, doc: created.DocNumber, total_cents: inv.total_cents }));
    await env.DB.batch(stmts);
    // Receipts for the expenses on this invoice go along as QuickBooks attachments. A failed
    // attachment doesn't undo the invoice; it's reported so someone can add it by hand.
    let attachNote = '';
    if (expenseIds.length) {
      const { results: receipts } = await env.DB
        .prepare(`SELECT id, receipt_key, receipt_name, expense_date FROM expenses WHERE invoice_id = ? AND receipt_key IS NOT NULL`)
        .bind(row!.id)
        .all<{ id: number; receipt_key: string; receipt_name: string | null; expense_date: string }>();
      let failed = 0;
      for (const r of receipts) {
        try {
          const obj = await env.FILES.get(r.receipt_key);
          if (!obj) { failed++; continue; }
          await attachFile(env, { type: 'Invoice', id: created.Id }, r.receipt_name || `receipt-${r.expense_date}`,
            obj.httpMetadata?.contentType ?? 'application/octet-stream', await obj.arrayBuffer());
        } catch (err) {
          failed++;
          console.log(`[qbo attach] expense ${r.id}: ${(err as Error).message}`);
        }
      }
      if (receipts.length) attachNote = failed ? `${receipts.length - failed} of ${receipts.length} receipts attached` : `${receipts.length} receipt${receipts.length === 1 ? '' : 's'} attached`;
    }
    return { key: inv.key, status: 'pushed', qbo_invoice_id: created.Id, doc_number: created.DocNumber ?? null, total: created.TotalAmt, ...(attachNote ? { message: attachNote } : {}) };
  } catch (e) {
    return { key: inv.key, status: 'error', message: (e as Error).message };
  }
}

/** Push draft invoices for the month. Body: { keys?: string[] } (default: all clients). */
monthEndRoutes.post('/monthend/:month/push', async (c) => {
  const actor = c.get('user');
  const month = reqMonth(c.req.param('month'));
  if (!(await isMonthClosed(c.env.DB, month))) fail(409, `Close ${month} before pushing invoices, so nothing changes after billing.`);
  if (!(await getConnection(c.env))) fail(409, 'Connect QuickBooks under Admin > Settings first');
  const body = await c.req.json<{ keys?: string[] }>().catch(() => ({} as { keys?: string[] }));
  const settings = await getSettings(c.env.DB);
  await linkCustomersByName(c.env);
  const all = await buildInvoices(c.env.DB, month);
  const targets = body.keys?.length ? all.filter((i) => body.keys!.includes(i.key)) : all;
  const results = [];
  const numbers = { next: null as number | null };
  for (const inv of targets) results.push(await pushOne(c.env, inv, settings, actor.id, numbers));
  return c.json({ results });
});

// ------------------------------------------------------------------ QuickBooks connection & mapping

/**
 * One small invoice to a "Timekeeper Test" customer, numbered TK-TEST so the real number
 * sequence has no gap, with a small text file attached to prove receipts come across.
 * Marc looks at it in QuickBooks and deletes it.
 */
monthEndRoutes.post('/qbo/test-invoice', requireAdmin, async (c) => {
  const settings = await getSettings(c.env.DB);
  const item = settings.qbo_default_item_id;
  if (!item) fail(409, 'Pick the Item for hours in Settings first');
  try {
    const customerId = await ensureCustomer(c.env, 'Timekeeper Test');
    const next = await nextInvoiceNumber(c.env);
    const today = localToday(settings.timezone);
    const created = await createInvoice(c.env, customerId, today, [{
      DetailType: 'SalesItemLineDetail',
      Description: `${today} — Timekeeper — Test line. Delete this invoice. (Real invoices will start at #${next}.)`,
      Amount: 1,
      SalesItemLineDetail: { ItemRef: { value: item! }, Qty: 0.1, UnitPrice: 10, ServiceDate: today },
    }], 'Timekeeper test invoice', settings.invoice_customer_memo, 'TK-TEST');
    const bytes = new TextEncoder().encode('Timekeeper test receipt. If you can read this in QuickBooks, receipts come across.\n');
    let attached = true;
    try { await attachFile(c.env, { type: 'Invoice', id: created.Id }, 'timekeeper-test-receipt.txt', 'text/plain', bytes.buffer as ArrayBuffer); } catch (err) {
      attached = false;
      console.error('[qbo test attach]', (err as Error).message);
    }
    await audit(c.env.DB, c.get('user').id, 'test_invoice', 'quickbooks', created.Id, null, { doc: created.DocNumber });
    return c.json({ ok: true, id: created.Id, doc_number: created.DocNumber, total: created.TotalAmt, attached, next_number: next });
  } catch (err) {
    fail(502, (err as Error).message);
  }
});

monthEndRoutes.get('/qbo/connect', requireAdmin, async (c) => {
  if (!qboConfigured(c.env)) fail(409, 'Set the QBO_CLIENT_ID and QBO_CLIENT_SECRET secrets first');
  const state = crypto.randomUUID();
  await c.env.DB.prepare('DELETE FROM oauth_states WHERE created_at < ?').bind(new Date(Date.now() - 3_600_000).toISOString()).run();
  await c.env.DB.prepare('INSERT INTO oauth_states (state, user_id) VALUES (?, ?)').bind(state, c.get('user').id).run();
  return c.redirect(authorizeUrl(c.env, state));
});

monthEndRoutes.get('/qbo/callback', requireAdmin, async (c) => {
  const state = c.req.query('state') ?? '';
  const code = c.req.query('code');
  const realm = c.req.query('realmId');
  const row = await c.env.DB.prepare('DELETE FROM oauth_states WHERE state = ? RETURNING user_id').bind(state).first<{ user_id: number }>();
  if (!row || row.user_id !== c.get('user').id) fail(400, 'This QuickBooks sign-in link expired. Start again from Admin > Settings.');
  if (!code || !realm) fail(400, c.req.query('error') ?? 'QuickBooks did not return an authorization code');
  await exchangeCode(c.env, code, realm, row.user_id);
  await audit(c.env.DB, row.user_id, 'connect', 'quickbooks', realm, null, { realm });
  return c.redirect('/#/admin/settings?qbo=connected');
});

monthEndRoutes.delete('/qbo/connection', requireAdmin, async (c) => {
  await c.env.DB.prepare('DELETE FROM qbo_connection WHERE id = 1').run();
  await audit(c.env.DB, c.get('user').id, 'disconnect', 'quickbooks', null, null, null);
  return c.json({ ok: true });
});

monthEndRoutes.get('/qbo/customers', requireAdmin, async (c) => {
  try {
    const rows = await qboQuery<{ Id: string; DisplayName: string; Active: boolean }>(c.env, 'Customer', 'Active = true');
    return c.json(rows.map((r) => ({ id: r.Id, name: r.DisplayName })).sort((a, b) => a.name.localeCompare(b.name)));
  } catch (e) {
    fail(502, (e as Error).message);
  }
});

monthEndRoutes.get('/qbo/items', requireAdmin, async (c) => {
  try {
    const rows = await qboQuery<{ Id: string; Name: string; Type: string; Active: boolean }>(c.env, 'Item', 'Active = true');
    return c.json(rows.filter((r) => r.Type === 'Service' || r.Type === 'NonInventory').map((r) => ({ id: r.Id, name: r.Name, type: r.Type })).sort((a, b) => a.name.localeCompare(b.name)));
  } catch (e) {
    fail(502, (e as Error).message);
  }
});
