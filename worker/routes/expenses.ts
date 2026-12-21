/** Expenses with optional receipt images stored in R2. */
import { Hono } from 'hono';
import type { AppEnv, AppUser } from '../types';
import { getSettings } from '../lib/settings';
import { assertActiveEngagement, assertCanWriteDate, isMonthClosed } from '../lib/rules';
import { audit, auditStmt } from '../lib/audit';
import { bool01, DATE_RE, dollarsToCents, fail, optNum, optStr, reqDate, toInt } from '../lib/http';
import { localToday, monthOf, monthRange } from '../lib/time';

export const expenseRoutes = new Hono<AppEnv>();

const CATEGORIES = ['mileage', 'airfare', 'lodging', 'meals', 'other'] as const;
const MAX_RECEIPT_BYTES = 10 * 1024 * 1024;
const RECEIPT_TYPES = ['image/jpeg', 'image/png', 'image/heic', 'image/webp', 'application/pdf'];

interface ExpenseRow {
  id: number;
  user_id: number;
  expense_date: string;
  engagement_id: number;
  category: string;
  amount_cents: number;
  miles: number | null;
  mileage_rate_cents: number | null;
  receipt_key: string | null;
  receipt_name: string | null;
  rebillable: number;
  reimbursable: number;
  notes: string;
  status: string;
  invoice_id: number | null;
}

async function load(db: D1Database, id: number): Promise<ExpenseRow> {
  const row = await db.prepare('SELECT * FROM expenses WHERE id = ?').bind(id).first<ExpenseRow>();
  if (!row) fail(404, 'Expense not found');
  return row;
}

function assertOwnerOrAdmin(user: AppUser, row: ExpenseRow) {
  if (user.role !== 'admin' && row.user_id !== user.id) fail(403, 'You can only see your own expenses');
}

/**
 * Expenses accept JSON or multipart form data (when a receipt is attached).
 * Mileage amounts are computed from miles x the company mileage rate.
 */
async function readBody(req: Request): Promise<{ fields: Record<string, unknown>; file: File | null }> {
  const type = req.headers.get('content-type') ?? '';
  if (type.includes('multipart/form-data')) {
    const form = await req.formData();
    const fields: Record<string, unknown> = {};
    let file: File | null = null;
    for (const [k, v] of form.entries()) {
      if (k === 'receipt_b64') continue;
      if (typeof v === 'string') fields[k] = v;
      else if (k === 'receipt' && (v as File).size > 0) file = v as File;
    }
    // The app sends receipts base64-encoded: Cloudflare's WAF blocks raw binary
    // inside multipart bodies (it returned an HTML 403 for real PDFs).
    const b64 = form.get('receipt_b64');
    if (!file && typeof b64 === 'string' && b64.length > 0) {
      if (b64.length > Math.ceil(MAX_RECEIPT_BYTES / 3) * 4 + 4) fail(422, 'Receipts must be under 10 MB');
      let bin: string;
      try { bin = atob(b64); } catch { fail(422, 'The receipt file could not be read. Please attach it again.'); }
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const name = String(form.get('receipt_name') ?? 'receipt');
      const type = String(form.get('receipt_type') ?? '');
      file = new File([bytes], name, { type });
    }
    return { fields, file };
  }
  return { fields: await req.json<Record<string, unknown>>(), file: null };
}

async function storeReceipt(env: AppEnv['Bindings'], userId: number, file: File): Promise<{ key: string; name: string }> {
  if (file.size > MAX_RECEIPT_BYTES) fail(422, 'Receipts must be under 10 MB');
  if (!RECEIPT_TYPES.includes(file.type)) fail(422, 'Receipts must be a photo (JPG, PNG, HEIC, WebP) or a PDF');
  const key = `receipts/${userId}/${crypto.randomUUID()}`;
  await env.FILES.put(key, file.stream(), { httpMetadata: { contentType: file.type } });
  return { key, name: file.name.slice(0, 200) };
}

expenseRoutes.get('/expenses', async (c) => {
  const user = c.get('user');
  const settings = await getSettings(c.env.DB);
  const today = localToday(settings.timezone);
  const from = DATE_RE.test(c.req.query('from') ?? '') ? c.req.query('from')! : monthRange(monthOf(today)).from;
  const to = DATE_RE.test(c.req.query('to') ?? '') ? c.req.query('to')! : today;
  const where = ['x.expense_date BETWEEN ? AND ?'];
  const binds: (string | number)[] = [from, to];
  if (user.role !== 'admin') {
    where.push('x.user_id = ?');
    binds.push(user.id);
  } else if (c.req.query('user_id')) {
    where.push('x.user_id = ?');
    binds.push(toInt(c.req.query('user_id'), 'user_id'));
  } else if (c.req.query('mine') !== '0') {
    where.push('x.user_id = ?');
    binds.push(user.id);
  }
  const { results } = await c.env.DB
    .prepare(
      `SELECT x.*, u.name AS user_name, c.id AS client_id, c.name AS client_name, e.name AS engagement_name
         FROM expenses x
         JOIN users u ON u.id = x.user_id
         JOIN engagements e ON e.id = x.engagement_id
         JOIN clients c ON c.id = e.client_id
        WHERE ${where.join(' AND ')}
        ORDER BY x.expense_date DESC, x.id DESC`,
    )
    .bind(...binds)
    .all();
  return c.json({ from, to, expenses: results, mileage_rate_cents: settings.mileage_rate_cents });
});

expenseRoutes.post('/expenses', async (c) => {
  const user = c.get('user');
  const settings = await getSettings(c.env.DB);
  const { fields, file } = await readBody(c.req.raw);
  const ownerId = user.role === 'admin' && fields.user_id ? toInt(fields.user_id, 'user') : user.id;
  const date = reqDate(fields.expense_date, 'Date');
  const engagementId = toInt(fields.engagement_id, 'engagement');
  const category = String(fields.category ?? '');
  if (!CATEGORIES.includes(category as (typeof CATEGORIES)[number])) fail(422, 'Pick an expense category');
  await assertCanWriteDate(c.env.DB, user, ownerId, date, settings);
  await assertActiveEngagement(c.env.DB, engagementId);

  let amount: number;
  let miles: number | null = null;
  let mileageRate: number | null = null;
  if (category === 'mileage') {
    miles = optNum(fields.miles, 'miles');
    if (!miles || miles <= 0) fail(422, 'Enter the miles driven');
    mileageRate = settings.mileage_rate_cents;
    amount = Math.round(miles * mileageRate);
  } else {
    const cents = dollarsToCents(fields.amount, 'Amount');
    if (cents === null || cents <= 0) fail(422, 'Enter the amount');
    amount = cents;
  }
  const receipt = file ? await storeReceipt(c.env, ownerId, file) : null;
  const row = await c.env.DB
    .prepare(
      `INSERT INTO expenses (user_id, expense_date, engagement_id, category, amount_cents, miles, mileage_rate_cents,
                             receipt_key, receipt_name, rebillable, reimbursable, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
    )
    .bind(ownerId, date, engagementId, category, amount, miles, mileageRate, receipt?.key ?? null, receipt?.name ?? null,
      bool01(fields.rebillable, 1), bool01(fields.reimbursable, 1), optStr(fields.notes, 2000))
    .first<ExpenseRow>();
  await audit(c.env.DB, user.id, 'create', 'expense', row!.id, null, row);
  return c.json(row, 201);
});

expenseRoutes.patch('/expenses/:id', async (c) => {
  const user = c.get('user');
  const settings = await getSettings(c.env.DB);
  const id = toInt(c.req.param('id'), 'id');
  const before = await load(c.env.DB, id);
  assertOwnerOrAdmin(user, before);
  if (before.status === 'billed') fail(409, 'This expense is already on an invoice');
  await assertCanWriteDate(c.env.DB, user, before.user_id, before.expense_date, settings);
  const { fields, file } = await readBody(c.req.raw);
  const next = { ...before };
  if (fields.expense_date !== undefined) next.expense_date = reqDate(fields.expense_date, 'Date');
  if (fields.engagement_id !== undefined) {
    next.engagement_id = toInt(fields.engagement_id, 'engagement');
    await assertActiveEngagement(c.env.DB, next.engagement_id);
  }
  if (fields.category !== undefined) {
    if (!CATEGORIES.includes(String(fields.category) as (typeof CATEGORIES)[number])) fail(422, 'Pick an expense category');
    next.category = String(fields.category);
  }
  if (fields.notes !== undefined) next.notes = optStr(fields.notes, 2000);
  if (fields.rebillable !== undefined) next.rebillable = bool01(fields.rebillable, 1);
  if (fields.reimbursable !== undefined) next.reimbursable = bool01(fields.reimbursable, 1);
  if (next.category === 'mileage') {
    if (fields.miles !== undefined) next.miles = optNum(fields.miles, 'miles');
    if (!next.miles || next.miles <= 0) fail(422, 'Enter the miles driven');
    next.mileage_rate_cents = next.mileage_rate_cents ?? settings.mileage_rate_cents;
    next.amount_cents = Math.round(next.miles * next.mileage_rate_cents);
  } else {
    next.miles = null;
    next.mileage_rate_cents = null;
    if (fields.amount !== undefined) {
      const cents = dollarsToCents(fields.amount, 'Amount');
      if (cents === null || cents <= 0) fail(422, 'Enter the amount');
      next.amount_cents = cents;
    }
  }
  if (next.expense_date !== before.expense_date) await assertCanWriteDate(c.env.DB, user, before.user_id, next.expense_date, settings);
  if (file) {
    const r = await storeReceipt(c.env, before.user_id, file);
    if (before.receipt_key) await c.env.FILES.delete(before.receipt_key);
    next.receipt_key = r.key;
    next.receipt_name = r.name;
  }
  await c.env.DB.batch([
    c.env.DB
      .prepare(
        `UPDATE expenses SET expense_date = ?, engagement_id = ?, category = ?, amount_cents = ?, miles = ?, mileage_rate_cents = ?,
                receipt_key = ?, receipt_name = ?, rebillable = ?, reimbursable = ?, notes = ?,
                updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?`,
      )
      .bind(next.expense_date, next.engagement_id, next.category, next.amount_cents, next.miles, next.mileage_rate_cents,
        next.receipt_key, next.receipt_name, next.rebillable, next.reimbursable, next.notes, id),
    auditStmt(c.env.DB, user.id, 'update', 'expense', id, before, next),
  ]);
  return c.json(next);
});

expenseRoutes.delete('/expenses/:id', async (c) => {
  const user = c.get('user');
  const settings = await getSettings(c.env.DB);
  const id = toInt(c.req.param('id'), 'id');
  const before = await load(c.env.DB, id);
  assertOwnerOrAdmin(user, before);
  if (before.status === 'billed') fail(409, 'This expense is already on an invoice');
  if (await isMonthClosed(c.env.DB, monthOf(before.expense_date))) fail(409, 'That month is closed');
  await assertCanWriteDate(c.env.DB, user, before.user_id, before.expense_date, settings);
  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM expenses WHERE id = ?').bind(id),
    auditStmt(c.env.DB, user.id, 'delete', 'expense', id, before, null),
  ]);
  if (before.receipt_key) await c.env.FILES.delete(before.receipt_key);
  return c.json({ ok: true });
});

expenseRoutes.get('/expenses/:id/receipt', async (c) => {
  const user = c.get('user');
  const row = await load(c.env.DB, toInt(c.req.param('id'), 'id'));
  assertOwnerOrAdmin(user, row);
  if (!row.receipt_key) fail(404, 'No receipt attached');
  const obj = await c.env.FILES.get(row.receipt_key);
  if (!obj) fail(404, 'Receipt file is missing');
  return new Response(obj.body, {
    headers: {
      'content-type': obj.httpMetadata?.contentType ?? 'application/octet-stream',
      'content-disposition': `inline; filename="${(row.receipt_name ?? 'receipt').replace(/"/g, '')}"`,
      'cache-control': 'private, max-age=300',
    },
  });
});
