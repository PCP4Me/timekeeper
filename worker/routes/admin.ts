/** Current user, people and pay rates, settings, unlocks, periods, audit log and the team screen. */
import { graphConfigured } from '../lib/graph';
import { Hono } from 'hono';
import type { AppEnv } from '../types';
import { requireAdmin } from '../auth';
import { getSettings, saveSettings, validateSettings } from '../lib/settings';
import { audit, auditStmt } from '../lib/audit';
import { bool01, dollarsToCents, fail, optInt, reqDate, reqMonth, reqStr, toInt } from '../lib/http';
import { addDays, localToday, monthOf, monthRange, weekStart } from '../lib/time';
import { engagementStats } from '../lib/billing';
import { emailConfigured } from '../lib/email';
import { getConnection, qboConfigured } from '../lib/qbo';

export const adminRoutes = new Hono<AppEnv>();

// ------------------------------------------------------------------ me

adminRoutes.get('/me', async (c) => {
  const user = c.get('user');
  const settings = await getSettings(c.env.DB);
  const { results: payRates } = await c.env.DB
    .prepare(
      `SELECT pr.rate_cents, c.name AS client_name, e.name AS engagement_name
         FROM pay_rates pr JOIN clients c ON c.id = pr.client_id LEFT JOIN engagements e ON e.id = pr.engagement_id
        WHERE pr.user_id = ? AND c.active = 1 ORDER BY c.name, e.name`,
    )
    .bind(user.id)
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
  const { results } = await c.env.DB.prepare('SELECT * FROM users ORDER BY active DESC, name').all();
  return c.json(results);
});

adminRoutes.post('/users', requireAdmin, async (c) => {
  const actor = c.get('user');
  const b = await c.req.json<Record<string, unknown>>();
  const email = reqStr(b.email, 'Email', 200).toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) fail(422, 'Enter a valid email address');
  const role = b.role === 'admin' ? 'admin' : 'contractor';
  const row = (await c.env.DB
    .prepare('INSERT INTO users (email, name, role, reminders_enabled, default_pay_rate_cents, reminder_time, reminder_days) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *')
    .bind(email, reqStr(b.name, 'Name', 200), role, bool01(b.reminders_enabled, 1), dollarsToCents(b.default_pay_rate, 'Default pay rate'),
      parseReminderTime(b.reminder_time), parseReminderDays(b.reminder_days))
    .first()
    .catch((e: Error) => fail(409, e.message.includes('UNIQUE') ? 'Someone with that email already exists' : e.message))) as { id: number };
  await audit(c.env.DB, actor.id, 'create', 'user', row.id, null, row);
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
  if (id === actor.id && (next.role !== 'admin' || !next.active)) fail(422, 'You cannot remove your own admin access');
  if (before.role === 'admin' && (next.role !== 'admin' || !next.active)) {
    const admins = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND active = 1").first<{ n: number }>();
    if ((admins?.n ?? 0) <= 1) fail(422, 'There must be at least one active admin');
  }
  await c.env.DB.batch([
    c.env.DB
      .prepare('UPDATE users SET name = ?, email = ?, role = ?, active = ?, reminders_enabled = ?, default_pay_rate_cents = ?, reminder_time = ?, reminder_days = ? WHERE id = ?')
      .bind(next.name, next.email, next.role, next.active, next.reminders_enabled, next.default_pay_rate_cents ?? null, next.reminder_time ?? null, next.reminder_days ?? null, id),
    auditStmt(c.env.DB, actor.id, 'update', 'user', id, before, next),
  ]);
  // A new default pay rate fills in this person's entries that have no rate yet, in months
  // that aren't closed (including this month's MinuteDock entries). Specific client rates win.
  if (next.default_pay_rate_cents && next.default_pay_rate_cents !== before.default_pay_rate_cents) {
    await c.env.DB
      .prepare(
        `UPDATE time_entries SET pay_rate_cents = ?
          WHERE user_id = ? AND COALESCE(pay_rate_cents, 0) = 0
            AND substr(work_date, 1, 7) NOT IN (SELECT month FROM periods WHERE status = 'closed')
            AND NOT EXISTS (SELECT 1 FROM pay_rates p JOIN engagements e ON e.client_id = p.client_id
                             WHERE e.id = time_entries.engagement_id AND p.user_id = time_entries.user_id
                               AND (p.engagement_id IS NULL OR p.engagement_id = e.id))`,
      )
      .bind(next.default_pay_rate_cents, id)
      .run();
  }
  return c.json(next);
});

/**
 * Pay rates (what a person is paid) and bill rates (what the client is billed for that person)
 * share one shape: per person per client, optionally narrowed to one engagement.
 */
function rateRoutes(path: string, table: 'pay_rates' | 'bill_rates', entryColumn: 'pay_rate_cents' | 'bill_rate_cents', label: string) {
  const entity = table.slice(0, -1);
  adminRoutes.get(path, requireAdmin, async (c) => {
    const { results } = await c.env.DB
      .prepare(
        `SELECT r.*, u.name AS user_name, c.name AS client_name, e.name AS engagement_name
           FROM ${table} r JOIN users u ON u.id = r.user_id JOIN clients c ON c.id = r.client_id
           LEFT JOIN engagements e ON e.id = r.engagement_id
          ORDER BY u.name, c.name, e.name`,
      )
      .all();
    return c.json(results);
  });

  /**
   * Create or update a rate for one client, or the same rate for several (client_ids).
   * Applies to new entries; past entries keep their snapshot unless asked.
   */
  adminRoutes.put(path, requireAdmin, async (c) => {
    const actor = c.get('user');
    const b = await c.req.json<Record<string, unknown>>();
    const userId = toInt(b.user_id, 'person');
    const clientIds = Array.isArray(b.client_ids) ? [...new Set(b.client_ids.map((x) => toInt(x, 'client')))] : [toInt(b.client_id, 'client')];
    if (!clientIds.length) fail(422, 'Choose at least one client');
    if (clientIds.length > 500) fail(422, 'Too many clients at once');
    const engagementId = clientIds.length === 1 ? optInt(b.engagement_id, 'engagement') : null;
    const rate = dollarsToCents(b.rate, label);
    if (rate === null) fail(422, `Enter a ${label.toLowerCase()}`);
    let repriced = 0;
    for (const clientId of clientIds) {
      const existing = await c.env.DB
        .prepare(`SELECT * FROM ${table} WHERE user_id = ? AND client_id = ? AND engagement_id IS ?`)
        .bind(userId, clientId, engagementId)
        .first<{ id: number }>();
      if (existing) {
        await c.env.DB.batch([
          c.env.DB.prepare(`UPDATE ${table} SET rate_cents = ? WHERE id = ?`).bind(rate, existing.id),
          auditStmt(c.env.DB, actor.id, 'update', entity, existing.id, existing, { ...existing, rate_cents: rate }),
        ]);
      } else {
        const row = (await c.env.DB
          .prepare(`INSERT INTO ${table} (user_id, client_id, engagement_id, rate_cents) VALUES (?, ?, ?, ?) RETURNING *`)
          .bind(userId, clientId, engagementId, rate)
          .first()) as { id: number };
        await audit(c.env.DB, actor.id, 'create', entity, row.id, null, row);
      }
      // Optionally re-price this person's unbilled entries in open months (e.g. a rate set late).
      if (b.apply_to_open_entries === true) {
        const res = await c.env.DB
          .prepare(
            `UPDATE time_entries SET ${entryColumn} = ?
              WHERE user_id = ? AND status = 'open' AND source = 'app'
                AND substr(work_date, 1, 7) NOT IN (SELECT month FROM periods WHERE status = 'closed')
                AND engagement_id IN (SELECT id FROM engagements WHERE client_id = ? AND (? IS NULL OR id = ?))
                ${engagementId === null ? `AND engagement_id NOT IN (SELECT engagement_id FROM ${table} WHERE user_id = ? AND engagement_id IS NOT NULL)` : ''}`,
          )
          .bind(...(engagementId === null ? [rate, userId, clientId, null, null, userId] : [rate, userId, clientId, engagementId, engagementId]))
          .run();
        repriced += res.meta.changes ?? 0;
      }
    }
    if (b.apply_to_open_entries === true) {
      await audit(c.env.DB, actor.id, 'reprice', 'time_entry', null, null, { kind: entryColumn, user_id: userId, client_ids: clientIds, engagement_id: engagementId, rate_cents: rate, rows: repriced });
    }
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
    return c.json({ ok: true });
  });
}

rateRoutes('/pay-rates', 'pay_rates', 'pay_rate_cents', 'Pay rate');
rateRoutes('/bill-rates', 'bill_rates', 'bill_rate_cents', 'Bill rate');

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
