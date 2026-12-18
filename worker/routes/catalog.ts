/** Clients, engagements, work types and tasks. Reads for everyone, writes for admins. */
import { Hono } from 'hono';
import type { AppEnv } from '../types';
import { requireAdmin } from '../auth';
import { audit, auditStmt } from '../lib/audit';
import { totalBudgets } from '../lib/billing';
import { cleanDomain } from '../lib/domains';
import { bool01, DATE_RE, dollarsToCents, fail, optNum, optStr, reqStr, toInt } from '../lib/http';

export const catalogRoutes = new Hono<AppEnv>();

/**
 * Everything the entry form needs. Contractors get active items only and no rate fields.
 * Admins can pass ?all=1 to include inactive items and rates for the admin screens.
 */
catalogRoutes.get('/catalog', async (c) => {
  const user = c.get('user');
  const all = user.role === 'admin' && c.req.query('all') === '1';
  const active = all ? '' : 'WHERE active = 1';
  const db = c.env.DB;
  if (user.role === 'admin') {
    const [clients, engagements, workTypes, tasks, ewt] = await db.batch([
      db.prepare(`SELECT * FROM clients ${active} ORDER BY name`),
      db.prepare(`SELECT * FROM engagements ${active} ORDER BY name`),
      db.prepare(`SELECT * FROM work_types ${active} ORDER BY name`),
      db.prepare(`SELECT * FROM tasks ${active} ORDER BY name`),
      db.prepare('SELECT * FROM engagement_work_types'),
    ]);
    return c.json({
      clients: clients.results, engagements: engagements.results, work_types: workTypes.results,
      tasks: tasks.results, engagement_work_types: ewt.results,
    });
  }
  const [clients, engagements, workTypes, tasks, ewt] = await db.batch([
    db.prepare('SELECT id, name, active, billable FROM clients WHERE active = 1 ORDER BY name'),
    db.prepare(
      `SELECT e.id, e.client_id, e.name, e.po_code, e.billing_model, e.active, e.billable FROM engagements e
         JOIN clients c ON c.id = e.client_id AND c.active = 1 WHERE e.active = 1 ORDER BY e.name`,
    ),
    db.prepare('SELECT id, name, active FROM work_types WHERE active = 1 ORDER BY name'),
    db.prepare('SELECT id, work_type_id, name, active, billable FROM tasks WHERE active = 1 ORDER BY name'),
    db.prepare('SELECT engagement_id, work_type_id FROM engagement_work_types'),
  ]);
  return c.json({
    clients: clients.results, engagements: engagements.results, work_types: workTypes.results,
    tasks: tasks.results, engagement_work_types: ewt.results,
  });
});

// ------------------------------------------------------------------ clients

/** Lifetime budgets and how much of each has been billed. */
catalogRoutes.get('/budgets/total', requireAdmin, async (c) => c.json(await totalBudgets(c.env.DB)));

const ROUNDING = [1, 6, 15];

catalogRoutes.post('/clients', requireAdmin, async (c) => {
  const user = c.get('user');
  const b = await c.req.json<Record<string, unknown>>();
  const rounding = b.rounding_minutes === undefined ? 15 : toInt(b.rounding_minutes, 'rounding');
  if (!ROUNDING.includes(rounding)) fail(422, 'Rounding must be exact, 6 or 15 minutes');
  const layout = b.invoice_layout === 'per_engagement' ? 'per_engagement' : 'combined';
  const row = await c.env.DB
    .prepare('INSERT INTO clients (name, bill_rate_cents, rounding_minutes, invoice_layout) VALUES (?, ?, ?, ?) RETURNING *')
    .bind(reqStr(b.name, 'Client name', 200), dollarsToCents(b.bill_rate, 'Bill rate') ?? 0, rounding, layout)
    .first()
    .catch((e: Error) => fail(409, e.message.includes('UNIQUE') ? 'A client with that name already exists' : e.message));
  await audit(c.env.DB, user.id, 'create', 'client', (row as { id: number }).id, null, row);
  return c.json(row, 201);
});

catalogRoutes.patch('/clients/:id', requireAdmin, async (c) => {
  const user = c.get('user');
  const id = toInt(c.req.param('id'), 'id');
  const b = await c.req.json<Record<string, unknown>>();
  const before = await c.env.DB.prepare('SELECT * FROM clients WHERE id = ?').bind(id).first<Record<string, unknown>>();
  if (!before) fail(404, 'Client not found');
  const next = { ...before };
  if (b.name !== undefined) next.name = reqStr(b.name, 'Client name', 200);
  if (b.bill_rate !== undefined) next.bill_rate_cents = dollarsToCents(b.bill_rate, 'Bill rate') ?? 0;
  if (b.rounding_minutes !== undefined) {
    const r = toInt(b.rounding_minutes, 'rounding');
    if (!ROUNDING.includes(r)) fail(422, 'Rounding must be exact, 6 or 15 minutes');
    next.rounding_minutes = r;
  }
  if (b.invoice_layout !== undefined) next.invoice_layout = b.invoice_layout === 'per_engagement' ? 'per_engagement' : 'combined';
  if (b.qbo_customer_id !== undefined) next.qbo_customer_id = b.qbo_customer_id ? String(b.qbo_customer_id) : null;
  if (b.qbo_customer_name !== undefined) next.qbo_customer_name = b.qbo_customer_name ? String(b.qbo_customer_name) : null;
  if (b.active !== undefined) next.active = bool01(b.active, 1);
  if (b.billable !== undefined) next.billable = bool01(b.billable, 1);
  if (b.billing_email !== undefined) next.billing_email = optStr(b.billing_email, 500) || null;
  if (b.billing_reference !== undefined) next.billing_reference = optStr(b.billing_reference, 200) || null;
  if (b.budget_total !== undefined) next.budget_total_cents = dollarsToCents(b.budget_total, 'Total budget');
  await c.env.DB.batch([
    c.env.DB
      .prepare(
        `UPDATE clients SET name = ?, bill_rate_cents = ?, rounding_minutes = ?, invoice_layout = ?, qbo_customer_id = ?, qbo_customer_name = ?, active = ?,
                            billable = ?, billing_email = ?, billing_reference = ?, budget_total_cents = ? WHERE id = ?`,
      )
      .bind(next.name, next.bill_rate_cents, next.rounding_minutes, next.invoice_layout, next.qbo_customer_id, next.qbo_customer_name, next.active,
        next.billable, next.billing_email, next.billing_reference, next.budget_total_cents, id),
    auditStmt(c.env.DB, user.id, 'update', 'client', id, before, next),
  ]);
  return c.json(next);
});

/** Email domains that suggest this client for Outlook meetings. */
catalogRoutes.get('/clients/:id/domains', requireAdmin, async (c) => {
  const id = toInt(c.req.param('id'), 'id');
  const { results } = await c.env.DB
    .prepare('SELECT domain, source, hits FROM client_domains WHERE client_id = ? ORDER BY hits DESC, domain')
    .bind(id)
    .all();
  return c.json(results);
});

/** Replace the list. Domains typed by an admin outrank anything learned. */
catalogRoutes.put('/clients/:id/domains', requireAdmin, async (c) => {
  const user = c.get('user');
  const id = toInt(c.req.param('id'), 'id');
  const b = await c.req.json<{ domains?: unknown }>();
  if (!Array.isArray(b.domains)) fail(422, 'Send a list of domains');
  const domains = [...new Set(b.domains.map((d) => cleanDomain(String(d))).filter((d): d is string => !!d))].slice(0, 50);
  const db = c.env.DB;
  const before = (await db.prepare('SELECT domain, source, hits FROM client_domains WHERE client_id = ?').bind(id).all()).results;
  const keep = new Set(domains);
  const stmts: D1PreparedStatement[] = [];
  for (const r of before as { domain: string }[]) {
    if (!keep.has(r.domain.toLowerCase())) stmts.push(db.prepare('DELETE FROM client_domains WHERE client_id = ? AND domain = ?').bind(id, r.domain));
  }
  for (const d of domains) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO client_domains (domain, client_id, source, hits) VALUES (?, ?, 'manual', 1000)
           ON CONFLICT (domain, client_id) DO UPDATE SET source = 'manual', hits = MAX(hits, 1000), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
        )
        .bind(d, id),
    );
  }
  stmts.push(auditStmt(db, user.id, 'update', 'client_domains', id, before, domains));
  await db.batch(stmts);
  return c.json({ domains });
});

// ------------------------------------------------------------------ engagements

function engagementFields(b: Record<string, unknown>, base: Record<string, unknown>) {
  const next = { ...base };
  if (b.client_id !== undefined) next.client_id = toInt(b.client_id, 'client');
  if (b.name !== undefined) next.name = reqStr(b.name, 'Engagement name', 200);
  if (b.po_code !== undefined) next.po_code = optStr(b.po_code, 100) || null;
  if (b.billing_model !== undefined) {
    if (b.billing_model !== 'hourly' && b.billing_model !== 'fixed_fee') fail(422, 'Billing model must be hourly or fixed fee');
    next.billing_model = b.billing_model;
  }
  if (b.bill_rate !== undefined) next.bill_rate_cents = dollarsToCents(b.bill_rate, 'Bill rate');
  if (b.rounding_minutes !== undefined) {
    const r = b.rounding_minutes === null || b.rounding_minutes === '' ? null : toInt(b.rounding_minutes, 'rounding');
    if (r !== null && !ROUNDING.includes(r)) fail(422, 'Rounding must be exact, 6 or 15 minutes');
    next.rounding_minutes = r;
  }
  if (b.monthly_fee !== undefined) next.monthly_fee_cents = dollarsToCents(b.monthly_fee, 'Monthly fee');
  if (b.target_margin_pct !== undefined) {
    const m = optNum(b.target_margin_pct, 'Target margin');
    if (m !== null && (m < 0 || m >= 100)) fail(422, 'Target margin must be between 0 and 99 percent');
    next.target_margin_pct = m;
  }
  if (b.shadow_rate !== undefined) next.shadow_rate_cents = dollarsToCents(b.shadow_rate, 'Shadow rate');
  if (b.budget_hours !== undefined) next.budget_hours = optNum(b.budget_hours, 'Budget hours');
  if (b.budget !== undefined) next.budget_cents = dollarsToCents(b.budget, 'Budget');
  if (b.budget_total !== undefined) next.budget_total_cents = dollarsToCents(b.budget_total, 'Total budget');
  if (b.billable !== undefined) next.billable = bool01(b.billable, 1);
  for (const k of ['start_date', 'end_date'] as const) {
    if (b[k] !== undefined) {
      const v = b[k] ? String(b[k]) : null;
      if (v && !DATE_RE.test(v)) fail(422, 'Dates must be YYYY-MM-DD');
      next[k] = v;
    }
  }
  if (b.fee_timing !== undefined) {
    if (b.fee_timing !== 'advance' && b.fee_timing !== 'arrears') fail(422, 'Fee timing must be in advance or in arrears');
    next.fee_timing = b.fee_timing;
  }
  if (b.active !== undefined) next.active = bool01(b.active, 1);
  if (next.billing_model === 'fixed_fee' && !next.monthly_fee_cents) fail(422, 'A fixed-fee engagement needs a monthly fee');
  return next;
}

const ENGAGEMENT_DEFAULTS = {
  po_code: null, billing_model: 'hourly', bill_rate_cents: null, rounding_minutes: null, monthly_fee_cents: null,
  target_margin_pct: null, shadow_rate_cents: null, budget_hours: null, budget_cents: null, start_date: null, end_date: null, fee_timing: 'advance', active: 1,
  budget_total_cents: null, billable: 1,
};

async function writeEngagement(db: D1Database, id: number | null, e: Record<string, unknown>) {
  const cols = ['client_id', 'name', 'po_code', 'billing_model', 'bill_rate_cents', 'rounding_minutes', 'monthly_fee_cents',
    'target_margin_pct', 'shadow_rate_cents', 'budget_hours', 'budget_cents', 'start_date', 'end_date', 'active',
    'budget_total_cents', 'billable'];
  const vals = cols.map((k) => e[k] ?? null);
  if (id === null) {
    return db.prepare(`INSERT INTO engagements (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')}) RETURNING *`).bind(...vals).first();
  }
  return db.prepare(`UPDATE engagements SET ${cols.map((k) => `${k} = ?`).join(', ')} WHERE id = ? RETURNING *`).bind(...vals, id).first();
}

catalogRoutes.post('/engagements', requireAdmin, async (c) => {
  const user = c.get('user');
  const b = await c.req.json<Record<string, unknown>>();
  if (b.client_id === undefined || b.name === undefined) fail(422, 'Client and name are required');
  const e = engagementFields(b, { ...ENGAGEMENT_DEFAULTS });
  const row = (await writeEngagement(c.env.DB, null, e).catch((err: Error) =>
    fail(409, err.message.includes('UNIQUE') ? 'That client already has an engagement with this name' : err.message),
  )) as { id: number };
  // New engagements offer every active work type until an admin narrows the list.
  await c.env.DB
    .prepare('INSERT INTO engagement_work_types (engagement_id, work_type_id) SELECT ?, id FROM work_types WHERE active = 1')
    .bind(row.id)
    .run();
  await audit(c.env.DB, user.id, 'create', 'engagement', row.id, null, row);
  return c.json(row, 201);
});

catalogRoutes.patch('/engagements/:id', requireAdmin, async (c) => {
  const user = c.get('user');
  const id = toInt(c.req.param('id'), 'id');
  const before = await c.env.DB.prepare('SELECT * FROM engagements WHERE id = ?').bind(id).first<Record<string, unknown>>();
  if (!before) fail(404, 'Engagement not found');
  const next = engagementFields(await c.req.json<Record<string, unknown>>(), before);
  const row = await writeEngagement(c.env.DB, id, next);
  await audit(c.env.DB, user.id, 'update', 'engagement', id, before, row);
  return c.json(row);
});

/** Delete an engagement that was never used (no time, expenses, invoices or running timer). */
catalogRoutes.delete('/engagements/:id', requireAdmin, async (c) => {
  const user = c.get('user');
  const id = toInt(c.req.param('id'), 'id');
  const before = await c.env.DB.prepare('SELECT * FROM engagements WHERE id = ?').bind(id).first();
  if (!before) fail(404, 'Engagement not found');
  const used = await c.env.DB
    .prepare(
      `SELECT (SELECT COUNT(*) FROM time_entries WHERE engagement_id = ?1) + (SELECT COUNT(*) FROM expenses WHERE engagement_id = ?1)
            + (SELECT COUNT(*) FROM invoices WHERE engagement_id = ?1) + (SELECT COUNT(*) FROM timers WHERE engagement_id = ?1) AS n`,
    )
    .bind(id)
    .first<{ n: number }>();
  if ((used?.n ?? 0) > 0) fail(409, 'This engagement has time, expenses or invoices on it, so it can only be turned off');
  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM engagement_work_types WHERE engagement_id = ?').bind(id),
    c.env.DB.prepare('DELETE FROM pay_rates WHERE engagement_id = ?').bind(id),
    c.env.DB.prepare('DELETE FROM bill_rates WHERE engagement_id = ?').bind(id),
    c.env.DB.prepare('DELETE FROM calendar_mappings WHERE engagement_id = ?').bind(id),
    c.env.DB.prepare('DELETE FROM engagements WHERE id = ?').bind(id),
    auditStmt(c.env.DB, user.id, 'delete', 'engagement', id, before, null),
  ]);
  return c.json({ ok: true });
});

/** Replace the work types offered on an engagement, with optional bill rate overrides. */
catalogRoutes.put('/engagements/:id/work-types', requireAdmin, async (c) => {
  const user = c.get('user');
  const id = toInt(c.req.param('id'), 'id');
  const items = await c.req.json<{ work_type_id: number; bill_rate?: string | number | null }[]>();
  if (!Array.isArray(items)) fail(422, 'Send a list of work types');
  const before = (await c.env.DB.prepare('SELECT * FROM engagement_work_types WHERE engagement_id = ?').bind(id).all()).results;
  const stmts = [c.env.DB.prepare('DELETE FROM engagement_work_types WHERE engagement_id = ?').bind(id)];
  for (const it of items) {
    stmts.push(
      c.env.DB
        .prepare('INSERT INTO engagement_work_types (engagement_id, work_type_id, bill_rate_cents) VALUES (?, ?, ?)')
        .bind(id, toInt(it.work_type_id, 'work type'), dollarsToCents(it.bill_rate, 'Bill rate')),
    );
  }
  stmts.push(auditStmt(c.env.DB, user.id, 'update', 'engagement_work_types', id, before, items));
  await c.env.DB.batch(stmts);
  return c.json({ ok: true });
});

// ------------------------------------------------------------------ work types & tasks

catalogRoutes.post('/work-types', requireAdmin, async (c) => {
  const user = c.get('user');
  const b = await c.req.json<Record<string, unknown>>();
  const row = (await c.env.DB
    .prepare('INSERT INTO work_types (name) VALUES (?) RETURNING *')
    .bind(reqStr(b.name, 'Work type name', 200))
    .first()
    .catch((e: Error) => fail(409, e.message.includes('UNIQUE') ? 'That work type already exists' : e.message))) as { id: number };
  if (b.add_to_all_engagements !== false) {
    await c.env.DB.prepare('INSERT OR IGNORE INTO engagement_work_types (engagement_id, work_type_id) SELECT id, ? FROM engagements').bind(row.id).run();
  }
  await audit(c.env.DB, user.id, 'create', 'work_type', row.id, null, row);
  return c.json(row, 201);
});

catalogRoutes.patch('/work-types/:id', requireAdmin, async (c) => {
  const user = c.get('user');
  const id = toInt(c.req.param('id'), 'id');
  const b = await c.req.json<Record<string, unknown>>();
  const before = await c.env.DB.prepare('SELECT * FROM work_types WHERE id = ?').bind(id).first<Record<string, unknown>>();
  if (!before) fail(404, 'Work type not found');
  const next = { ...before };
  if (b.name !== undefined) next.name = reqStr(b.name, 'Work type name', 200);
  if (b.qbo_item_id !== undefined) next.qbo_item_id = b.qbo_item_id ? String(b.qbo_item_id) : null;
  if (b.qbo_item_name !== undefined) next.qbo_item_name = b.qbo_item_name ? String(b.qbo_item_name) : null;
  if (b.active !== undefined) next.active = bool01(b.active, 1);
  await c.env.DB.batch([
    c.env.DB.prepare('UPDATE work_types SET name = ?, qbo_item_id = ?, qbo_item_name = ?, active = ? WHERE id = ?')
      .bind(next.name, next.qbo_item_id, next.qbo_item_name, next.active, id),
    auditStmt(c.env.DB, user.id, 'update', 'work_type', id, before, next),
  ]);
  return c.json(next);
});

catalogRoutes.post('/tasks', requireAdmin, async (c) => {
  const user = c.get('user');
  const b = await c.req.json<Record<string, unknown>>();
  const row = (await c.env.DB
    .prepare('INSERT INTO tasks (work_type_id, name) VALUES (?, ?) RETURNING *')
    .bind(toInt(b.work_type_id, 'work type'), reqStr(b.name, 'Task name', 200))
    .first()
    .catch((e: Error) => fail(409, e.message.includes('UNIQUE') ? 'That task already exists under this work type' : e.message))) as { id: number };
  await audit(c.env.DB, user.id, 'create', 'task', row.id, null, row);
  return c.json(row, 201);
});

catalogRoutes.patch('/tasks/:id', requireAdmin, async (c) => {
  const user = c.get('user');
  const id = toInt(c.req.param('id'), 'id');
  const b = await c.req.json<Record<string, unknown>>();
  const before = await c.env.DB.prepare('SELECT * FROM tasks WHERE id = ?').bind(id).first<Record<string, unknown>>();
  if (!before) fail(404, 'Task not found');
  const next = { ...before };
  if (b.name !== undefined) next.name = reqStr(b.name, 'Task name', 200);
  if (b.active !== undefined) next.active = bool01(b.active, 1);
  if (b.billable !== undefined) next.billable = bool01(b.billable, 1);
  const stmts = [
    c.env.DB.prepare('UPDATE tasks SET name = ?, work_type_id = ?, active = ?, billable = ? WHERE id = ?'),
  ];
  if (b.work_type_id !== undefined) next.work_type_id = toInt(b.work_type_id, 'work type');
  stmts[0] = stmts[0].bind(next.name, next.work_type_id, next.active, next.billable, id);
  // Moving a task to another work type moves its open entries with it, so reports stay consistent.
  if (next.work_type_id !== before.work_type_id) {
    stmts.push(c.env.DB.prepare("UPDATE time_entries SET work_type_id = ? WHERE task_id = ? AND status = 'open'").bind(next.work_type_id, id));
  }
  stmts.push(auditStmt(c.env.DB, user.id, 'update', 'task', id, before, next));
  await c.env.DB.batch(stmts);
  return c.json(next);
});
