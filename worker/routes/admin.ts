/** Current user, people and pay rates, settings, unlocks, periods, audit log and the team screen. */
import { graphConfigured } from '../lib/graph';
import { Hono } from 'hono';
import type { AppEnv } from '../types';
import { requireAdmin } from '../auth';
import { getSettings, saveSettings, validateSettings } from '../lib/settings';
import { audit, auditStmt } from '../lib/audit';
import { bool01, dollarsToCents, fail, optInt, optStr, reqDate, reqMonth, reqStr, toInt } from '../lib/http';
import { addDays, localToday, monthOf, monthRange, weekStart } from '../lib/time';
import { engagementStats } from '../lib/billing';
import { emailConfigured } from '../lib/email';
import { getConnection, qboConfigured } from '../lib/qbo';
import { billRateSql, payRateSql } from '../lib/rates';
import { collapseRates } from '../lib/rateHistory';

export const adminRoutes = new Hono<AppEnv>();

// ------------------------------------------------------------------ me

adminRoutes.get('/me', async (c) => {
  const user = c.get('user');
  const settings = await getSettings(c.env.DB);
  const { results: payRates } = await c.env.DB
    .prepare(
      `SELECT pr.rate_cents, pr.effective_from, c.name AS client_name, e.name AS engagement_name
         FROM pay_rates pr JOIN clients c ON c.id = pr.client_id LEFT JOIN engagements e ON e.id = pr.engagement_id
        WHERE pr.user_id = ?1 AND c.active = 1
          AND NOT EXISTS (SELECT 1 FROM pay_rates later WHERE later.user_id = pr.user_id AND later.client_id = pr.client_id
                            AND later.engagement_id IS pr.engagement_id AND later.effective_from > pr.effective_from AND later.effective_from <= ?2)
        ORDER BY c.name, e.name, pr.effective_from`,
    )
    .bind(user.id, localToday(settings.timezone))
    .all();
  return c.json({
    user,
    today: localToday(settings.timezone),
    settings: {
      timezone: settings.timezone,
      entry_window_days: settings.entry_window_days,
      mileage_rate_cents: settings.mileage_rate_cents,
      long_timer_hours: settings.long_timer_hours,
    },
    pay_rates: payRates,
    calendar_enabled: graphConfigured(c.env),
    viewed_by: c.get('viewer')?.name ?? null,
  });
});

// ------------------------------------------------------------------ users & rates

/** Per-person reminder time; blank means the company setting. */
function parseReminderTime(v: unknown): string | null {
  if (v === null || v === undefined || v === '') return null;
  const s = String(v);
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(s)) fail(422, 'Reminder time must be HH:MM');
  return s;
}

/** Per-person reminder days as a JSON array of ISO weekdays; blank means the company setting. */
function parseReminderDays(v: unknown): string | null {
  if (v === null || v === undefined || v === '') return null;
  const arr = Array.isArray(v) ? v : String(v).split(',');
  const days = [...new Set(arr.map((d) => Number(d)))].sort();
  if (!days.length || days.some((d) => !Number.isInteger(d) || d < 1 || d > 7)) fail(422, 'Reminder days must be weekday numbers from 1 (Monday) to 7 (Sunday)');
  return JSON.stringify(days);
}

adminRoutes.get('/users', requireAdmin, async (c) => {
  const { results } = await c.env.DB
    .prepare(`SELECT u.*, COALESCE((SELECT rate_cents FROM default_pay_rates d WHERE d.user_id = u.id AND d.effective_from = ''), u.default_pay_rate_cents) AS default_pay_rate_cents
                FROM users u ORDER BY u.active DESC, u.name`)
    .all();
  return c.json(results);
});

adminRoutes.post('/users', requireAdmin, async (c) => {
  const actor = c.get('user');
  const b = await c.req.json<Record<string, unknown>>();
  const email = reqStr(b.email, 'Email', 200).toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) fail(422, 'Enter a valid email address');
  const role = b.role === 'admin' ? 'admin' : 'contractor';
  const row = (await c.env.DB
    .prepare('INSERT INTO users (email, name, role, reminders_enabled, default_pay_rate_cents, reminder_time, reminder_days, bills_as) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *')
    .bind(email, reqStr(b.name, 'Name', 200), role, bool01(b.reminders_enabled, 1), dollarsToCents(b.default_pay_rate, 'Default pay rate'),
      parseReminderTime(b.reminder_time), parseReminderDays(b.reminder_days), optStr(b.bills_as, 200).trim() || null)
    .first()
    .catch((e: Error) => fail(409, e.message.includes('UNIQUE') ? 'Someone with that email already exists' : e.message))) as { id: number };
  await audit(c.env.DB, actor.id, 'create', 'user', row.id, null, row);
  const startCents = dollarsToCents(b.default_pay_rate, 'Default pay rate');
  if (startCents) {
    await c.env.DB.batch([
      c.env.DB.prepare("INSERT OR REPLACE INTO default_pay_rates (user_id, effective_from, rate_cents) VALUES (?, '', ?)").bind(row.id, startCents),
      c.env.DB.prepare('UPDATE users SET default_pay_rate_cents = NULL WHERE id = ?').bind(row.id),
    ]);
  }
  return c.json(row, 201);
});

adminRoutes.patch('/users/:id', requireAdmin, async (c) => {
  const actor = c.get('user');
  const id = toInt(c.req.param('id'), 'id');
  const b = await c.req.json<Record<string, unknown>>();
  const before = await c.env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(id).first<Record<string, unknown>>();
  if (!before) fail(404, 'User not found');
  const next = { ...before };
  if (b.name !== undefined) next.name = reqStr(b.name, 'Name', 200);
  if (b.email !== undefined) next.email = reqStr(b.email, 'Email', 200).toLowerCase();
  if (b.role !== undefined) next.role = b.role === 'admin' ? 'admin' : 'contractor';
  if (b.active !== undefined) next.active = bool01(b.active, 1);
  if (b.reminders_enabled !== undefined) next.reminders_enabled = bool01(b.reminders_enabled, 1);
  if (b.default_pay_rate !== undefined) next.default_pay_rate_cents = dollarsToCents(b.default_pay_rate, 'Default pay rate');
  if (b.reminder_time !== undefined) next.reminder_time = parseReminderTime(b.reminder_time);
  if (b.reminder_days !== undefined) next.reminder_days = parseReminderDays(b.reminder_days);
  if (b.bills_as !== undefined) next.bills_as = optStr(b.bills_as, 200).trim() || null;
  if (id === actor.id && (next.role !== 'admin' || !next.active)) fail(422, 'You cannot remove your own admin access');
  if (before.role === 'admin' && (next.role !== 'admin' || !next.active)) {
    const admins = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND active = 1").first<{ n: number }>();
    if ((admins?.n ?? 0) <= 1) fail(422, 'There must be at least one active admin');
  }
  await c.env.DB.batch([
    c.env.DB
      .prepare('UPDATE users SET name = ?, email = ?, role = ?, active = ?, reminders_enabled = ?, default_pay_rate_cents = ?, reminder_time = ?, reminder_days = ?, bills_as = ? WHERE id = ?')
      .bind(next.name, next.email, next.role, next.active, next.reminders_enabled, next.default_pay_rate_cents ?? null, next.reminder_time ?? null, next.reminder_days ?? null, next.bills_as ?? null, id),
    auditStmt(c.env.DB, actor.id, 'update', 'user', id, before, next),
  ]);
  // "Default pay rate from the start" lives in default_pay_rates as the undated row, so the
  // People list shows one history per person. Pay on every entry then follows the rates.
  if (b.default_pay_rate !== undefined) {
    const cents = dollarsToCents(b.default_pay_rate, 'Default pay rate');
    if (cents) {
      await c.env.DB.prepare(`INSERT INTO default_pay_rates (user_id, effective_from, rate_cents) VALUES (?, '', ?)
                              ON CONFLICT (user_id, effective_from) DO UPDATE SET rate_cents = excluded.rate_cents`).bind(id, cents).run();
    } else {
      await c.env.DB.prepare("DELETE FROM default_pay_rates WHERE user_id = ? AND effective_from = ''").bind(id).run();
    }
    await c.env.DB.prepare('UPDATE users SET default_pay_rate_cents = NULL WHERE id = ?').bind(id).run();
    await repriceFrom(c.env.DB, 'pay', id, '', null);
    await collapseRates(c.env.DB);
  }
  return c.json(next);
});

/** '' (or blank) means "from the start"; otherwise a YYYY-MM-DD start date. */
function effectiveFrom(value: unknown): string {
  if (value === undefined || value === null || value === '') return '';
  return reqDate(value, 'Start date');
}

/**
 * After a rate change, recompute this person's entries dated on or after `from` with the full
 * rate rules, so each entry gets the rate in effect on its own date. Pay is a cost figure only,
 * so it is updated in closed months too; bill rates change only on unbilled entries in open months.
 */
async function repriceFrom(db: D1Database, kind: 'pay' | 'bill', userId: number, from: string, clientIds: number[] | null): Promise<number> {
  const clientFilter = clientIds ? 'AND engagement_id IN (SELECT id FROM engagements WHERE client_id IN (SELECT value FROM json_each(?3)))' : '';
  const sql = kind === 'pay'
    ? `UPDATE time_entries SET pay_rate_cents = COALESCE(${payRateSql('time_entries.user_id', 'time_entries.engagement_id', 'time_entries.work_date')}, pay_rate_cents)
        WHERE user_id = ?1 AND work_date >= ?2 ${clientFilter}`
    : `UPDATE time_entries SET bill_rate_cents = COALESCE(${billRateSql('time_entries.user_id', 'time_entries.engagement_id', 'time_entries.work_type_id', 'time_entries.work_date')}, bill_rate_cents)
        WHERE user_id = ?1 AND work_date >= ?2 AND status = 'open'
          AND substr(work_date, 1, 7) NOT IN (SELECT month FROM periods WHERE status = 'closed') ${clientFilter}`;
  const binds: unknown[] = [userId, from];
  if (clientIds) binds.push(JSON.stringify(clientIds));
  const res = await db.prepare(sql).bind(...binds).run();
  return res.meta.changes ?? 0;
}

/**
 * Pay rates (what a person is paid) and bill rates (what the client is billed for that person)
 * share one shape: per person per client, optionally narrowed to one engagement, each with a
 * start date. A contract change is a new row with a later start date.
 */
function rateRoutes(path: string, table: 'pay_rates' | 'bill_rates', kind: 'pay' | 'bill', label: string) {
  const entity = table.slice(0, -1);
  adminRoutes.get(path, requireAdmin, async (c) => {
    const { results } = await c.env.DB
      .prepare(
        `SELECT r.*, u.name AS user_name, c.name AS client_name, e.name AS engagement_name
           FROM ${table} r JOIN users u ON u.id = r.user_id JOIN clients c ON c.id = r.client_id
           LEFT JOIN engagements e ON e.id = r.engagement_id
          ORDER BY u.name, c.name, e.name, r.effective_from`,
      )
      .all();
    return c.json(results);
  });

  /**
   * Create a rate for one client, or the same rate for several (client_ids), starting on
   * effective_from (blank = from the start). With id, edit that one rate instead.
   */
  adminRoutes.put(path, requireAdmin, async (c) => {
    const actor = c.get('user');
    const b = await c.req.json<Record<string, unknown>>();
    const rate = dollarsToCents(b.rate, label);
    if (rate === null) fail(422, `Enter a ${label.toLowerCase()}`);
    const from = effectiveFrom(b.effective_from);
    // Pay always follows the rates (it's cost only); bill re-pricing stays opt-in.
    const reprice = kind === 'pay' || b.apply_to_entries === true || b.apply_to_open_entries === true;

    if (b.id !== undefined && b.id !== null) {
      const id = toInt(b.id, 'rate');
      const existing = await c.env.DB.prepare(`SELECT * FROM ${table} WHERE id = ?`).bind(id).first<{ id: number; user_id: number; client_id: number; engagement_id: number | null; effective_from: string }>();
      if (!existing) fail(404, `${label} not found`);
      const clash = await c.env.DB
        .prepare(`SELECT 1 FROM ${table} WHERE user_id = ? AND client_id = ? AND engagement_id IS ? AND effective_from = ? AND id <> ?`)
        .bind(existing.user_id, existing.client_id, existing.engagement_id, from, id)
        .first();
      if (clash) fail(409, `There is already a ${label.toLowerCase()} starting ${from || 'from the start'} for this client`);
      await c.env.DB.batch([
        c.env.DB.prepare(`UPDATE ${table} SET rate_cents = ?, effective_from = ? WHERE id = ?`).bind(rate, from, id),
        auditStmt(c.env.DB, actor.id, 'update', entity, id, existing, { ...existing, rate_cents: rate, effective_from: from }),
      ]);
      const since = [from, existing.effective_from].sort()[0];
      const repriced = reprice ? await repriceFrom(c.env.DB, kind, existing.user_id, since, [existing.client_id]) : 0;
      await collapseRates(c.env.DB);
    return c.json({ ok: true, clients: 1, repriced });
    }

    const userId = toInt(b.user_id, 'person');
    const clientIds = Array.isArray(b.client_ids) ? [...new Set(b.client_ids.map((x) => toInt(x, 'client')))] : [toInt(b.client_id, 'client')];
    if (!clientIds.length) fail(422, 'Choose at least one client');
    if (clientIds.length > 500) fail(422, 'Too many clients at once');
    const engagementId = clientIds.length === 1 ? optInt(b.engagement_id, 'engagement') : null;
    for (const clientId of clientIds) {
      const existing = await c.env.DB
        .prepare(`SELECT * FROM ${table} WHERE user_id = ? AND client_id = ? AND engagement_id IS ? AND effective_from = ?`)
        .bind(userId, clientId, engagementId, from)
        .first<{ id: number }>();
      if (existing) {
        await c.env.DB.batch([
          c.env.DB.prepare(`UPDATE ${table} SET rate_cents = ? WHERE id = ?`).bind(rate, existing.id),
          auditStmt(c.env.DB, actor.id, 'update', entity, existing.id, existing, { ...existing, rate_cents: rate }),
        ]);
      } else {
        const row = (await c.env.DB
          .prepare(`INSERT INTO ${table} (user_id, client_id, engagement_id, rate_cents, effective_from) VALUES (?, ?, ?, ?, ?) RETURNING *`)
          .bind(userId, clientId, engagementId, rate, from)
          .first()) as { id: number };
        await audit(c.env.DB, actor.id, 'create', entity, row.id, null, row);
      }
    }
    let repriced = 0;
    if (reprice) {
      repriced = await repriceFrom(c.env.DB, kind, userId, from, clientIds);
      await audit(c.env.DB, actor.id, 'reprice', 'time_entry', null, null, { kind, user_id: userId, client_ids: clientIds, engagement_id: engagementId, rate_cents: rate, from, rows: repriced });
    }
    await collapseRates(c.env.DB);
    return c.json({ ok: true, clients: clientIds.length, repriced });
  });

  adminRoutes.delete(`${path}/:id`, requireAdmin, async (c) => {
    const actor = c.get('user');
    const id = toInt(c.req.param('id'), 'id');
    const before = await c.env.DB.prepare(`SELECT * FROM ${table} WHERE id = ?`).bind(id).first();
    if (!before) fail(404, `${label} not found`);
    await c.env.DB.batch([
      c.env.DB.prepare(`DELETE FROM ${table} WHERE id = ?`).bind(id),
      auditStmt(c.env.DB, actor.id, 'delete', entity, id, before, null),
    ]);
    if (kind === 'pay') await repriceFrom(c.env.DB, 'pay', (before as { user_id: number }).user_id, '', null);
    return c.json({ ok: true });
  });
}

/** Dated changes to a person's default (all-clients) pay rate. */
adminRoutes.get('/default-pay-rates', requireAdmin, async (c) => {
  const { results } = await c.env.DB.prepare('SELECT * FROM default_pay_rates ORDER BY user_id, effective_from').all();
  return c.json(results);
});

adminRoutes.put('/default-pay-rates', requireAdmin, async (c) => {
  const actor = c.get('user');
  const b = await c.req.json<Record<string, unknown>>();
  const userId = toInt(b.user_id, 'person');
  const rate = dollarsToCents(b.rate, 'Default pay rate');
  if (rate === null) fail(422, 'Enter a default pay rate');
  const from = effectiveFrom(b.effective_from);
  const before = await c.env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(userId).first<Record<string, unknown>>();
  if (!before) fail(404, 'Person not found');
  let oldFrom = from;
  if (!from) {
    // From the start: this is the person's base default.
    await c.env.DB.batch([
      c.env.DB.prepare('UPDATE users SET default_pay_rate_cents = ? WHERE id = ?').bind(rate, userId),
      auditStmt(c.env.DB, actor.id, 'update', 'user', userId, before, { ...before, default_pay_rate_cents: rate }),
    ]);
  } else if (b.id !== undefined && b.id !== null) {
    const id = toInt(b.id, 'rate');
    const existing = await c.env.DB.prepare('SELECT * FROM default_pay_rates WHERE id = ? AND user_id = ?').bind(id, userId).first<{ effective_from: string }>();
    if (!existing) fail(404, 'Default pay rate not found');
    const clash = await c.env.DB.prepare('SELECT 1 FROM default_pay_rates WHERE user_id = ? AND effective_from = ? AND id <> ?').bind(userId, from, id).first();
    if (clash) fail(409, `There is already a default pay rate starting ${from}`);
    oldFrom = [from, existing.effective_from].sort()[0];
    await c.env.DB.batch([
      c.env.DB.prepare('UPDATE default_pay_rates SET rate_cents = ?, effective_from = ? WHERE id = ?').bind(rate, from, id),
      auditStmt(c.env.DB, actor.id, 'update', 'default_pay_rate', id, existing, { ...existing, rate_cents: rate, effective_from: from }),
    ]);
  } else {
    const row = (await c.env.DB
      .prepare(`INSERT INTO default_pay_rates (user_id, effective_from, rate_cents) VALUES (?, ?, ?)
                ON CONFLICT (user_id, effective_from) DO UPDATE SET rate_cents = excluded.rate_cents RETURNING *`)
      .bind(userId, from, rate)
      .first()) as { id: number };
    await audit(c.env.DB, actor.id, 'create', 'default_pay_rate', row.id, null, row);
  }
  const repriced = await repriceFrom(c.env.DB, 'pay', userId, oldFrom, null);
  await collapseRates(c.env.DB);
  return c.json({ ok: true, repriced });
});

adminRoutes.delete('/default-pay-rates/:id', requireAdmin, async (c) => {
  const actor = c.get('user');
  const id = toInt(c.req.param('id'), 'id');
  const before = await c.env.DB.prepare('SELECT * FROM default_pay_rates WHERE id = ?').bind(id).first();
  if (!before) fail(404, 'Default pay rate not found');
  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM default_pay_rates WHERE id = ?').bind(id),
    auditStmt(c.env.DB, actor.id, 'delete', 'default_pay_rate', id, before, null),
  ]);
  await repriceFrom(c.env.DB, 'pay', (before as { user_id: number }).user_id, '', null);
  return c.json({ ok: true });
});

// ------------------------------------------------------------------ roles

/** Roles with their rate cards, and everyone's dated role assignments. */
adminRoutes.get('/roles', requireAdmin, async (c) => {
  const [roles, rates, assignments] = await c.env.DB.batch([
    c.env.DB.prepare('SELECT * FROM roles ORDER BY active DESC, sort_order, name'),
    c.env.DB.prepare(`SELECT rr.*, c.name AS client_name FROM role_rates rr LEFT JOIN clients c ON c.id = rr.client_id
                       ORDER BY rr.role_id, rr.kind, c.name IS NOT NULL, c.name, rr.effective_from`),
    c.env.DB.prepare(`SELECT ur.*, r.name AS role_name FROM user_roles ur LEFT JOIN roles r ON r.id = ur.role_id
                       ORDER BY ur.user_id, ur.effective_from`),
  ]);
  return c.json({ roles: roles.results, rates: rates.results, assignments: assignments.results });
});

adminRoutes.post('/roles', requireAdmin, async (c) => {
  const actor = c.get('user');
  const b = await c.req.json<Record<string, unknown>>();
  const name = reqStr(b.name, 'Role name', 100);
  const dup = await c.env.DB.prepare('SELECT 1 FROM roles WHERE name = ?').bind(name).first();
  if (dup) fail(409, `There is already a role called ${name}`);
  const row = (await c.env.DB
    .prepare('INSERT INTO roles (name, sort_order) VALUES (?, (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM roles)) RETURNING *')
    .bind(name)
    .first()) as { id: number };
  await audit(c.env.DB, actor.id, 'create', 'role', row.id, null, row);
  return c.json(row);
});

adminRoutes.patch('/roles/:id', requireAdmin, async (c) => {
  const actor = c.get('user');
  const id = toInt(c.req.param('id'), 'id');
  const b = await c.req.json<Record<string, unknown>>();
  const before = await c.env.DB.prepare('SELECT * FROM roles WHERE id = ?').bind(id).first<Record<string, unknown>>();
  if (!before) fail(404, 'Role not found');
  const next = { ...before };
  if (b.name !== undefined) next.name = reqStr(b.name, 'Role name', 100);
  if (b.active !== undefined) next.active = bool01(b.active, 1);
  const dup = await c.env.DB.prepare('SELECT 1 FROM roles WHERE name = ? AND id <> ?').bind(next.name, id).first();
  if (dup) fail(409, `There is already a role called ${next.name}`);
  await c.env.DB.batch([
    c.env.DB.prepare('UPDATE roles SET name = ?, active = ? WHERE id = ?').bind(next.name, next.active, id),
    auditStmt(c.env.DB, actor.id, 'update', 'role', id, before, next),
  ]);
  return c.json(next);
});

/** Everyone who held the role at any point, for re-pricing after a role rate changes. */
async function roleHolders(db: D1Database, roleId: number): Promise<number[]> {
  const { results } = await db.prepare('SELECT DISTINCT user_id FROM user_roles WHERE role_id = ?').bind(roleId).all<{ user_id: number }>();
  return results.map((r) => r.user_id);
}

/** Set a role's pay or bill rate for every client (client_ids empty or "all") or chosen clients, from a date. */
adminRoutes.put('/role-rates', requireAdmin, async (c) => {
  const actor = c.get('user');
  const b = await c.req.json<Record<string, unknown>>();
  const kind = b.kind === 'pay' ? 'pay' : b.kind === 'bill' ? 'bill' : fail(422, 'Choose pay or bill');
  const rate = dollarsToCents(b.rate, 'Rate');
  if (rate === null) fail(422, 'Enter a rate');
  const from = effectiveFrom(b.effective_from);
  const reprice = kind === 'pay' || b.apply_to_entries === true;

  if (b.id !== undefined && b.id !== null) {
    const id = toInt(b.id, 'rate');
    const existing = await c.env.DB.prepare('SELECT * FROM role_rates WHERE id = ?').bind(id).first<{ id: number; role_id: number; kind: string; client_id: number | null; effective_from: string }>();
    if (!existing) fail(404, 'Role rate not found');
    const clash = await c.env.DB
      .prepare('SELECT 1 FROM role_rates WHERE role_id = ? AND kind = ? AND client_id IS ? AND effective_from = ? AND id <> ?')
      .bind(existing.role_id, existing.kind, existing.client_id, from, id)
      .first();
    if (clash) fail(409, `That role already has a rate starting ${from || 'from the start'} there`);
    await c.env.DB.batch([
      c.env.DB.prepare('UPDATE role_rates SET rate_cents = ?, effective_from = ? WHERE id = ?').bind(rate, from, id),
      auditStmt(c.env.DB, actor.id, 'update', 'role_rate', id, existing, { ...existing, rate_cents: rate, effective_from: from }),
    ]);
    let repriced = 0;
    if (reprice) {
      const since = [from, existing.effective_from].sort()[0];
      for (const u of await roleHolders(c.env.DB, existing.role_id)) repriced += await repriceFrom(c.env.DB, existing.kind as 'pay' | 'bill', u, since, existing.client_id ? [existing.client_id] : null);
    }
    await collapseRates(c.env.DB);
    return c.json({ ok: true, repriced });
  }

  const roleId = toInt(b.role_id, 'role');
  const clientIds: (number | null)[] = Array.isArray(b.client_ids) && b.client_ids.length
    ? [...new Set(b.client_ids.map((x) => toInt(x, 'client')))]
    : [null];
  if (clientIds.length > 500) fail(422, 'Too many clients at once');
  for (const clientId of clientIds) {
    const existing = await c.env.DB
      .prepare('SELECT * FROM role_rates WHERE role_id = ? AND kind = ? AND client_id IS ? AND effective_from = ?')
      .bind(roleId, kind, clientId, from)
      .first<{ id: number }>();
    if (existing) {
      await c.env.DB.batch([
        c.env.DB.prepare('UPDATE role_rates SET rate_cents = ? WHERE id = ?').bind(rate, existing.id),
        auditStmt(c.env.DB, actor.id, 'update', 'role_rate', existing.id, existing, { ...existing, rate_cents: rate }),
      ]);
    } else {
      const row = (await c.env.DB
        .prepare('INSERT INTO role_rates (role_id, kind, client_id, rate_cents, effective_from) VALUES (?, ?, ?, ?, ?) RETURNING *')
        .bind(roleId, kind, clientId, rate, from)
        .first()) as { id: number };
      await audit(c.env.DB, actor.id, 'create', 'role_rate', row.id, null, row);
    }
  }
  let repriced = 0;
  if (reprice) {
    const ids = clientIds[0] === null ? null : (clientIds as number[]);
    for (const u of await roleHolders(c.env.DB, roleId)) repriced += await repriceFrom(c.env.DB, kind, u, from, ids);
  }
  await collapseRates(c.env.DB);
  return c.json({ ok: true, repriced });
});

adminRoutes.delete('/role-rates/:id', requireAdmin, async (c) => {
  const actor = c.get('user');
  const id = toInt(c.req.param('id'), 'id');
  const before = await c.env.DB.prepare('SELECT * FROM role_rates WHERE id = ?').bind(id).first();
  if (!before) fail(404, 'Role rate not found');
  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM role_rates WHERE id = ?').bind(id),
    auditStmt(c.env.DB, actor.id, 'delete', 'role_rate', id, before, null),
  ]);
  const rr = before as { role_id: number; kind: string };
  if (rr.kind === 'pay') for (const u of await roleHolders(c.env.DB, rr.role_id)) await repriceFrom(c.env.DB, 'pay', u, '', null);
  return c.json({ ok: true });
});

/** Give a person a role (or no role) from a date. Same date again replaces that change. */
adminRoutes.put('/user-roles', requireAdmin, async (c) => {
  const actor = c.get('user');
  const b = await c.req.json<Record<string, unknown>>();
  const userId = toInt(b.user_id, 'person');
  const roleId = optInt(b.role_id, 'role');
  const from = effectiveFrom(b.effective_from);
  const row = (await c.env.DB
    .prepare(`INSERT INTO user_roles (user_id, role_id, effective_from) VALUES (?, ?, ?)
              ON CONFLICT (user_id, effective_from) DO UPDATE SET role_id = excluded.role_id RETURNING *`)
    .bind(userId, roleId, from)
    .first()) as { id: number };
  await audit(c.env.DB, actor.id, 'update', 'user_role', row.id, null, row);
  const repriced = await repriceFrom(c.env.DB, 'pay', userId, from, null);
  if (b.apply_to_entries === true) await repriceFrom(c.env.DB, 'bill', userId, from, null);
  return c.json({ ok: true, repriced });
});

adminRoutes.delete('/user-roles/:id', requireAdmin, async (c) => {
  const actor = c.get('user');
  const id = toInt(c.req.param('id'), 'id');
  const before = await c.env.DB.prepare('SELECT * FROM user_roles WHERE id = ?').bind(id).first();
  if (!before) fail(404, 'Role change not found');
  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM user_roles WHERE id = ?').bind(id),
    auditStmt(c.env.DB, actor.id, 'delete', 'user_role', id, before, null),
  ]);
  await repriceFrom(c.env.DB, 'pay', (before as { user_id: number }).user_id, '', null);
  return c.json({ ok: true });
});

rateRoutes('/pay-rates', 'pay_rates', 'pay', 'Pay rate');
rateRoutes('/bill-rates', 'bill_rates', 'bill', 'Bill rate');

// ------------------------------------------------------------------ settings

adminRoutes.get('/settings', requireAdmin, async (c) => {
  const conn = await getConnection(c.env);
  return c.json({
    settings: await getSettings(c.env.DB),
    email_configured: emailConfigured(c.env),
    mail_from: c.env.MAIL_FROM,
    qbo: {
      configured: qboConfigured(c.env),
      environment: c.env.QBO_ENVIRONMENT,
      connected: !!conn,
      company_name: conn?.company_name ?? null,
      connected_at: conn?.connected_at ?? null,
      refresh_expires_at: conn?.refresh_expires_at ?? null,
    },
  });
});

adminRoutes.patch('/settings', requireAdmin, async (c) => {
  const actor = c.get('user');
  const before = await getSettings(c.env.DB);
  let values;
  try {
    values = validateSettings(await c.req.json<Record<string, unknown>>());
  } catch (e) {
    fail(422, (e as Error).message);
  }
  await saveSettings(c.env.DB, values);
  await audit(c.env.DB, actor.id, 'update', 'settings', null, before, values);
  return c.json(await getSettings(c.env.DB));
});

// ------------------------------------------------------------------ unlocks

adminRoutes.get('/unlocks', requireAdmin, async (c) => {
  const { results } = await c.env.DB
    .prepare(
      `SELECT ul.*, u.name AS user_name, cb.name AS created_by_name FROM unlocks ul
         JOIN users u ON u.id = ul.user_id JOIN users cb ON cb.id = ul.created_by
        WHERE ul.expires_at > ? ORDER BY ul.created_at DESC`,
    )
    .bind(new Date().toISOString())
    .all();
  return c.json(results);
});

/** Let one person edit one date (or a run of dates) outside the entry window for a few days. */
adminRoutes.post('/unlocks', requireAdmin, async (c) => {
  const actor = c.get('user');
  const b = await c.req.json<Record<string, unknown>>();
  const userId = toInt(b.user_id, 'person');
  const from = reqDate(b.from_date ?? b.work_date, 'Date');
  const to = b.to_date ? reqDate(b.to_date, 'End date') : from;
  if (to < from) fail(422, 'End date must be after start date');
  const reason = reqStr(b.reason, 'Reason', 500);
  const days = Math.min(Math.max(Number(b.expires_in_days ?? 3) || 3, 1), 30);
  const expires = new Date(Date.now() + days * 86_400_000).toISOString();
  const stmts: D1PreparedStatement[] = [];
  let count = 0;
  for (let d = from; d <= to && count < 62; d = addDays(d, 1), count++) {
    stmts.push(
      c.env.DB.prepare('INSERT INTO unlocks (user_id, work_date, reason, expires_at, created_by) VALUES (?, ?, ?, ?, ?)')
        .bind(userId, d, reason, expires, actor.id),
    );
  }
  stmts.push(auditStmt(c.env.DB, actor.id, 'unlock', 'user', userId, null, { from, to, expires }, reason));
  await c.env.DB.batch(stmts);
  return c.json({ ok: true, dates: count, expires_at: expires }, 201);
});

adminRoutes.delete('/unlocks/:id', requireAdmin, async (c) => {
  const actor = c.get('user');
  const id = toInt(c.req.param('id'), 'id');
  const before = await c.env.DB.prepare('SELECT * FROM unlocks WHERE id = ?').bind(id).first();
  if (!before) fail(404, 'Unlock not found');
  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM unlocks WHERE id = ?').bind(id),
    auditStmt(c.env.DB, actor.id, 'relock', 'unlock', id, before, null),
  ]);
  return c.json({ ok: true });
});

// ------------------------------------------------------------------ periods

adminRoutes.get('/periods', requireAdmin, async (c) => {
  const { results } = await c.env.DB
    .prepare(
      `SELECT p.*, cb.name AS closed_by_name, rb.name AS reopened_by_name FROM periods p
         LEFT JOIN users cb ON cb.id = p.closed_by LEFT JOIN users rb ON rb.id = p.reopened_by
        ORDER BY p.month DESC LIMIT 36`,
    )
    .all();
  return c.json(results);
});

adminRoutes.post('/periods/:month/close', requireAdmin, async (c) => {
  const actor = c.get('user');
  const month = reqMonth(c.req.param('month'));
  const before = await c.env.DB.prepare('SELECT * FROM periods WHERE month = ?').bind(month).first();
  await c.env.DB.batch([
    c.env.DB
      .prepare(
        `INSERT INTO periods (month, status, closed_by, closed_at) VALUES (?, 'closed', ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
         ON CONFLICT(month) DO UPDATE SET status = 'closed', closed_by = excluded.closed_by, closed_at = excluded.closed_at`,
      )
      .bind(month, actor.id),
    auditStmt(c.env.DB, actor.id, 'close', 'period', month, before, { status: 'closed' }),
  ]);
  return c.json({ ok: true });
});

adminRoutes.post('/periods/:month/reopen', requireAdmin, async (c) => {
  const actor = c.get('user');
  const month = reqMonth(c.req.param('month'));
  const b = await c.req.json<Record<string, unknown>>();
  const reason = reqStr(b.reason, 'Reason', 500);
  const before = await c.env.DB.prepare('SELECT * FROM periods WHERE month = ?').bind(month).first();
  await c.env.DB.batch([
    c.env.DB
      .prepare(
        `INSERT INTO periods (month, status, reopened_by, reopened_at, reopen_reason) VALUES (?, 'open', ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), ?)
         ON CONFLICT(month) DO UPDATE SET status = 'open', reopened_by = excluded.reopened_by, reopened_at = excluded.reopened_at, reopen_reason = excluded.reopen_reason`,
      )
      .bind(month, actor.id, reason),
    auditStmt(c.env.DB, actor.id, 'reopen', 'period', month, before, { status: 'open' }, reason),
  ]);
  return c.json({ ok: true });
});

// ------------------------------------------------------------------ audit log

adminRoutes.get('/audit', requireAdmin, async (c) => {
  const where: string[] = [];
  const binds: (string | number)[] = [];
  if (c.req.query('entity')) { where.push('a.entity = ?'); binds.push(c.req.query('entity')!); }
  if (c.req.query('entity_id')) { where.push('a.entity_id = ?'); binds.push(c.req.query('entity_id')!); }
  if (c.req.query('user_id')) { where.push('a.user_id = ?'); binds.push(toInt(c.req.query('user_id'), 'user')); }
  const before = c.req.query('before_id') ? toInt(c.req.query('before_id'), 'before_id') : null;
  if (before) { where.push('a.id < ?'); binds.push(before); }
  const { results } = await c.env.DB
    .prepare(
      `SELECT a.*, u.name AS user_name FROM audit_log a LEFT JOIN users u ON u.id = a.user_id
        ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY a.id DESC LIMIT 200`,
    )
    .bind(...binds)
    .all();
  return c.json(results);
});

// ------------------------------------------------------------------ team & dashboard

/** Each person's last entry, hours this week, and late entries this month. */
adminRoutes.get('/team', requireAdmin, async (c) => {
  const settings = await getSettings(c.env.DB);
  const today = localToday(settings.timezone);
  const week = weekStart(today);
  const { from } = monthRange(monthOf(today));
  const { results } = await c.env.DB
    .prepare(
      `SELECT u.id, u.name, u.email, u.role, u.reminders_enabled,
              (SELECT MAX(work_date) FROM time_entries WHERE user_id = u.id AND source = 'app') AS last_entry_date,
              (SELECT MAX(created_at) FROM time_entries WHERE user_id = u.id AND source = 'app') AS last_saved_at,
              (SELECT COALESCE(SUM(minutes), 0) FROM time_entries WHERE user_id = u.id AND work_date BETWEEN ? AND ?) AS week_minutes,
              (SELECT COALESCE(SUM(minutes), 0) FROM time_entries WHERE user_id = u.id AND work_date BETWEEN ? AND ?) AS month_minutes,
              (SELECT COUNT(*) FROM time_entries WHERE user_id = u.id AND is_late = 1 AND work_date >= ?) AS late_this_month,
              (SELECT COUNT(*) FROM time_entries WHERE user_id = u.id AND work_date >= ?) AS entries_this_month,
              (SELECT started_at FROM timers WHERE user_id = u.id) AS timer_started_at
         FROM users u WHERE u.active = 1 ORDER BY u.name`,
    )
    .bind(week, today, from, today, from, from)
    .all();
  return c.json({ today, week_start: week, late_after_days: settings.late_after_days, people: results });
});

adminRoutes.get('/dashboard', requireAdmin, async (c) => {
  const settings = await getSettings(c.env.DB);
  const month = c.req.query('month') ? reqMonth(c.req.query('month')) : monthOf(localToday(settings.timezone));
  return c.json({ month, thresholds: settings.alert_thresholds, engagements: await engagementStats(c.env.DB, month, settings) });
});
