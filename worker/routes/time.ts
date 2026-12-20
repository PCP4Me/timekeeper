/** Time entries and the running timer. */
import { Hono } from 'hono';
import { cleanDomain, learnDomainsStmts, ownDomains } from '../lib/domains';
import type { AppEnv, AppUser } from '../types';
import { getSettings, type Settings } from '../lib/settings';
import { assertCanWriteDate, assertValidCombo, isMonthClosed } from '../lib/rules';
import { resolveBillRate, resolvePayRate } from '../lib/rates';
import { audit, auditStmt } from '../lib/audit';
import { bool01, DATE_RE, fail, HHMM_RE, optInt, optStr, reqDate, toInt } from '../lib/http';
import { seriesKey, subjectKey } from './calendar';
import { addDays, daysBetween, localToday, minutesBetween, monthOf, monthRange, weekStart, zonedParts } from '../lib/time';

export const timeRoutes = new Hono<AppEnv>();

interface EntryRecord {
  id: number;
  user_id: number;
  work_date: string;
  engagement_id: number;
  work_type_id: number;
  task_id: number;
  start_time: string | null;
  end_time: string | null;
  minutes: number;
  notes: string;
  billable: number;
  bill_rate_cents: number;
  pay_rate_cents: number;
  bill_minutes_override: number | null;
  is_late: number;
  from_timer: number;
  long_timer: number;
  status: string;
  invoice_id: number | null;
  source: string;
  created_at: string;
  updated_at: string;
}

const LIST_SQL = `
  SELECT te.*, u.name AS user_name, c.id AS client_id, c.name AS client_name, e.name AS engagement_name,
         e.billing_model, w.name AS work_type_name, t.name AS task_name
    FROM time_entries te
    JOIN users u ON u.id = te.user_id
    JOIN engagements e ON e.id = te.engagement_id
    JOIN clients c ON c.id = e.client_id
    JOIN work_types w ON w.id = te.work_type_id
    JOIN tasks t ON t.id = te.task_id`;

/** Contractors never see bill rates; they do see their own pay rate. */
function shape(row: Record<string, unknown>, viewer: AppUser) {
  if (viewer.role === 'admin') return row;
  const { bill_rate_cents: _b, bill_minutes_override: _o, ...rest } = row;
  return rest;
}

/** Parse duration input: either start/end HH:MM, or minutes, or decimal hours, or "1:30". */
function parseDuration(body: Record<string, unknown>): { minutes: number; start: string | null; end: string | null } {
  const start = typeof body.start_time === 'string' && body.start_time ? body.start_time : null;
  const end = typeof body.end_time === 'string' && body.end_time ? body.end_time : null;
  if (start || end) {
    if (!start || !end || !HHMM_RE.test(start) || !HHMM_RE.test(end)) fail(422, 'Start and end times must both be HH:MM');
    const m = minutesBetween(start, end);
    if (m <= 0) fail(422, 'End time must be after start time');
    return { minutes: m, start, end };
  }
  if (body.minutes !== undefined && body.minutes !== null && body.minutes !== '') {
    const m = toInt(body.minutes, 'minutes');
    if (m <= 0 || m > 1440) fail(422, 'Duration must be between 1 minute and 24 hours');
    return { minutes: m, start: null, end: null };
  }
  if (body.hours !== undefined && body.hours !== null && body.hours !== '') {
    const raw = String(body.hours).trim();
    let m: number;
    if (/^\d{1,2}:\d{2}$/.test(raw)) {
      const [h, mm] = raw.split(':').map(Number);
      m = h * 60 + mm;
    } else {
      const h = Number(raw);
      if (!Number.isFinite(h)) fail(422, 'Hours must be a number like 1.5 or 1:30');
      m = Math.round(h * 60);
    }
    if (m <= 0 || m > 1440) fail(422, 'Duration must be between 1 minute and 24 hours');
    return { minutes: m, start: null, end: null };
  }
  fail(422, 'Enter a duration or a start and end time');
}

function isLate(workDate: string, settings: Settings): 0 | 1 {
  return daysBetween(workDate, localToday(settings.timezone)) > settings.late_after_days ? 1 : 0;
}

async function loadEntry(db: D1Database, id: number): Promise<EntryRecord> {
  const row = await db.prepare('SELECT * FROM time_entries WHERE id = ?').bind(id).first<EntryRecord>();
  if (!row) fail(404, 'Entry not found');
  return row;
}

// ---------------------------------------------------------------- list & summary

timeRoutes.get('/time', async (c) => {
  const user = c.get('user');
  const settings = await getSettings(c.env.DB);
  const today = localToday(settings.timezone);
  const from = c.req.query('from') && DATE_RE.test(c.req.query('from')!) ? c.req.query('from')! : monthRange(monthOf(today)).from;
  const to = c.req.query('to') && DATE_RE.test(c.req.query('to')!) ? c.req.query('to')! : today;
  const where = ['te.work_date BETWEEN ? AND ?'];
  const binds: (string | number)[] = [from, to];
  if (user.role === 'admin' && c.req.query('user_id')) {
    where.push('te.user_id = ?');
    binds.push(toInt(c.req.query('user_id'), 'user_id'));
  } else if (user.role !== 'admin' || c.req.query('mine') !== '0') {
    where.push('te.user_id = ?');
    binds.push(user.id);
  }
  const limit = Math.min(Number(c.req.query('limit') ?? 500) || 500, 2000);
  const { results } = await c.env.DB
    .prepare(`${LIST_SQL} WHERE ${where.join(' AND ')} ORDER BY te.work_date DESC, te.created_at DESC LIMIT ${limit}`)
    .bind(...binds)
    .all<Record<string, unknown>>();

  // Tell the UI which rows this viewer can still change.
  const earliest = settings.entry_window_days;
  const closed = new Set(
    (await c.env.DB.prepare("SELECT month FROM periods WHERE status = 'closed'").all<{ month: string }>()).results.map((r) => r.month),
  );
  const unlocks = new Set(
    (
      await c.env.DB.prepare('SELECT work_date FROM unlocks WHERE user_id = ? AND expires_at > ?').bind(user.id, new Date().toISOString()).all<{ work_date: string }>()
    ).results.map((r) => r.work_date),
  );
  const entries = results.map((r) => {
    const date = r.work_date as string;
    // Imported MinuteDock entries are editable too while unbilled in an open month (e.g. this month).
    let editable = r.status === 'open' && !closed.has(date.slice(0, 7));
    if (editable && user.role !== 'admin') {
      editable = r.user_id === user.id && date <= today && (daysBetween(date, today) <= earliest || unlocks.has(date));
    }
    return { ...shape(r, user), editable };
  });
  return c.json({ from, to, entries });
});

timeRoutes.get('/time/summary', async (c) => {
  const user = c.get('user');
  const settings = await getSettings(c.env.DB);
  const userId = user.role === 'admin' && c.req.query('user_id') ? toInt(c.req.query('user_id'), 'user_id') : user.id;
  const today = localToday(settings.timezone);
  const week = weekStart(today);
  const month = monthRange(monthOf(today)).from;
  const row = await c.env.DB
    .prepare(
      `SELECT COALESCE(SUM(CASE WHEN work_date = ? THEN minutes END), 0) AS today_min,
              COALESCE(SUM(CASE WHEN work_date >= ? THEN minutes END), 0) AS week_min,
              COALESCE(SUM(CASE WHEN work_date >= ? THEN minutes END), 0) AS month_min,
              COALESCE(SUM(CASE WHEN work_date >= ? THEN minutes * pay_rate_cents / 60.0 END), 0) AS month_pay
         FROM time_entries WHERE user_id = ? AND work_date >= ? AND work_date <= ?`,
    )
    .bind(today, week, month, month, userId, week < month ? week : month, today)
    .first<{ today_min: number; week_min: number; month_min: number; month_pay: number }>();
  return c.json({
    today,
    today_minutes: row?.today_min ?? 0,
    week_minutes: row?.week_min ?? 0,
    month_minutes: row?.month_min ?? 0,
    month_pay_cents: Math.round(row?.month_pay ?? 0),
  });
});

/** The person's last few distinct combinations, offered first on the entry form. */
timeRoutes.get('/time/recent-combos', async (c) => {
  const user = c.get('user');
  const { results } = await c.env.DB
    .prepare(
      `SELECT te.engagement_id, te.work_type_id, te.task_id, MAX(te.created_at) AS last_used,
              c.id AS client_id, c.name AS client_name, e.name AS engagement_name, w.name AS work_type_name, t.name AS task_name
         FROM time_entries te
         JOIN engagements e ON e.id = te.engagement_id AND e.active = 1
         JOIN clients c ON c.id = e.client_id AND c.active = 1
         JOIN work_types w ON w.id = te.work_type_id AND w.active = 1
         JOIN tasks t ON t.id = te.task_id AND t.active = 1
        WHERE te.user_id = ? AND te.source = 'app'
        GROUP BY te.engagement_id, te.work_type_id, te.task_id
        ORDER BY last_used DESC
        LIMIT 6`,
    )
    .bind(user.id)
    .all();
  return c.json(results);
});

/**
 * Which dates in a range the viewer can write their own time on, and why not. Drives the
 * weekly grid so locked days are read-only before anyone types into them.
 */
timeRoutes.get('/time/days', async (c) => {
  const user = c.get('user');
  const settings = await getSettings(c.env.DB);
  const from = c.req.query('from') ?? '';
  const to = c.req.query('to') ?? '';
  if (!DATE_RE.test(from) || !DATE_RE.test(to) || to < from || daysBetween(from, to) > 62) fail(422, 'Give a from and to date no more than 62 days apart');
  const today = localToday(settings.timezone);
  const earliest = addDays(today, -settings.entry_window_days);
  const closed = new Set(
    (await c.env.DB.prepare("SELECT month FROM periods WHERE status = 'closed'").all<{ month: string }>()).results.map((r) => r.month),
  );
  const unlocked = new Set(
    (
      await c.env.DB.prepare('SELECT work_date FROM unlocks WHERE user_id = ? AND expires_at > ? AND work_date BETWEEN ? AND ?')
        .bind(user.id, new Date().toISOString(), from, to)
        .all<{ work_date: string }>()
    ).results.map((r) => r.work_date),
  );
  const billed = new Set(
    (
      await c.env.DB.prepare("SELECT month FROM contractor_bills WHERE user_id = ? AND status IN ('submitted', 'approved')")
        .bind(user.id)
        .all<{ month: string }>()
    ).results.map((r) => r.month),
  );
  const days: { date: string; writable: boolean; reason: string | null }[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    let reason: string | null = null;
    if (closed.has(monthOf(d))) reason = `${monthOf(d)} is closed`;
    else if (billed.has(monthOf(d))) reason = `Your ${monthOf(d)} bill is in`;
    else if (user.role !== 'admin' && d > today) reason = 'Future date';
    else if (user.role !== 'admin' && d < earliest && !unlocked.has(d)) reason = `Older than ${settings.entry_window_days} days. Ask an admin to unlock it.`;
    days.push({ date: d, writable: !reason, reason });
  }
  return c.json({ today, days });
});

// ---------------------------------------------------------------- create / update / delete

async function defaultBillable(db: D1Database, engagementId: number, taskId: number): Promise<0 | 1> {
  const row = await db
    .prepare(
      `SELECT c.billable * e.billable * COALESCE((SELECT billable FROM tasks WHERE id = ?), 1) AS b
         FROM engagements e JOIN clients c ON c.id = e.client_id WHERE e.id = ?`,
    )
    .bind(taskId, engagementId)
    .first<{ b: number }>();
  return row?.b === 0 ? 0 : 1;
}

timeRoutes.post('/time', async (c) => {
  const user = c.get('user');
  const body = await c.req.json<Record<string, unknown>>();
  const settings = await getSettings(c.env.DB);
  const ownerId = user.role === 'admin' && body.user_id ? toInt(body.user_id, 'user_id') : user.id;
  const workDate = reqDate(body.work_date, 'Date');
  const engagementId = toInt(body.engagement_id, 'engagement');
  const workTypeId = toInt(body.work_type_id, 'work type');
  const taskId = toInt(body.task_id, 'task');
  const { minutes, start, end } = parseDuration(body);
  const notes = optStr(body.notes, 5000);
  // Entries made from an Outlook meeting carry its id, so the same meeting is not logged twice.
  const calendarEventId = typeof body.calendar_event_id === 'string' && body.calendar_event_id ? body.calendar_event_id.slice(0, 1000) : null;

  await assertCanWriteDate(c.env.DB, user, ownerId, workDate, settings);
  await assertValidCombo(c.env.DB, engagementId, workTypeId, taskId);
  if (calendarEventId) {
    if (ownerId !== user.id) fail(422, 'Meetings can only be logged to your own time');
    const dup = await c.env.DB.prepare('SELECT 1 FROM time_entries WHERE user_id = ? AND calendar_event_id = ?').bind(ownerId, calendarEventId).first();
    if (dup) fail(409, 'That meeting is already logged');
  }
  const billRate = await resolveBillRate(c.env.DB, engagementId, workTypeId, ownerId, workDate);
  const payRate = await resolvePayRate(c.env.DB, ownerId, engagementId, workDate);
  // Unless the entry says otherwise, it's billable only if its client, engagement and task are.
  // Only admins decide billing; a contractor's entry always follows the defaults.
  const billable = user.role === 'admin' && body.billable !== undefined ? bool01(body.billable, 1) : await defaultBillable(c.env.DB, engagementId, taskId);

  const row = await c.env.DB
    .prepare(
      `INSERT INTO time_entries (user_id, work_date, engagement_id, work_type_id, task_id, start_time, end_time, minutes, notes,
                                 billable, bill_rate_cents, pay_rate_cents, is_late, calendar_event_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
    )
    .bind(ownerId, workDate, engagementId, workTypeId, taskId, start, end, minutes, notes, billable, billRate, payRate,
      isLate(workDate, settings), calendarEventId)
    .first<EntryRecord>();
  await audit(c.env.DB, user.id, 'create', 'time_entry', row!.id, null, row, calendarEventId ? 'From Outlook meeting' : null);

  // Remember the meeting's client and task for next time (by series, and by title for one-offs).
  if (calendarEventId && body.remember !== false) {
    const keys = [seriesKey(optStr(body.calendar_series_id, 1000) || null), subjectKey(optStr(body.calendar_subject, 500))].filter((k): k is string => !!k);
    if (keys.length) {
      await c.env.DB.batch(
        keys.map((k) =>
          c.env.DB
            .prepare(
              `INSERT INTO calendar_mappings (user_id, match_key, engagement_id, work_type_id, task_id) VALUES (?, ?, ?, ?, ?)
               ON CONFLICT (user_id, match_key) DO UPDATE SET engagement_id = excluded.engagement_id, work_type_id = excluded.work_type_id,
                 task_id = excluded.task_id, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
            )
            .bind(ownerId, k, engagementId, workTypeId, taskId),
        ),
      );
    }
  }
  // The meeting's outside email domains now point to this client (queens.org -> Queen's).
  if (calendarEventId && Array.isArray(body.calendar_domains)) {
    const own = await ownDomains(c.env);
    const domains = (body.calendar_domains as unknown[]).map((d) => cleanDomain(String(d))).filter((d): d is string => !!d && !own.has(d));
    const client = await c.env.DB.prepare('SELECT client_id FROM engagements WHERE id = ?').bind(engagementId).first<{ client_id: number }>();
    if (client && domains.length) await c.env.DB.batch(learnDomainsStmts(c.env.DB, client.client_id, domains));
  }
  return c.json(shape(row as unknown as Record<string, unknown>, user), 201);
});

timeRoutes.patch('/time/:id', async (c) => {
  const user = c.get('user');
  const id = toInt(c.req.param('id'), 'id');
  const body = await c.req.json<Record<string, unknown>>();
  const settings = await getSettings(c.env.DB);
  const before = await loadEntry(c.env.DB, id);
  if (before.status === 'billed') fail(409, 'This entry is already on an invoice and cannot change');

  const closed = await isMonthClosed(c.env.DB, monthOf(before.work_date));
  const billingOnlyKeys = ['billable', 'bill_minutes_override', 'notes'];
  const keys = Object.keys(body).filter((k) => body[k] !== undefined && k !== 'reason');

  // In a closed month an admin may still make billing adjustments during month-end review
  // (non-billable, write-down, note cleanup). Anything else needs the month reopened.
  if (closed) {
    if (user.role !== 'admin' || keys.some((k) => !billingOnlyKeys.includes(k))) {
      fail(409, `${monthOf(before.work_date)} is closed. An admin has to reopen the month to change hours, dates or categories.`);
    }
  } else {
    await assertCanWriteDate(c.env.DB, user, before.user_id, before.work_date, settings);
  }

  const next = { ...before };
  if (body.work_date !== undefined) next.work_date = reqDate(body.work_date, 'Date');
  if (body.engagement_id !== undefined) next.engagement_id = toInt(body.engagement_id, 'engagement');
  if (body.work_type_id !== undefined) next.work_type_id = toInt(body.work_type_id, 'work type');
  if (body.task_id !== undefined) next.task_id = toInt(body.task_id, 'task');
  if (body.notes !== undefined) next.notes = optStr(body.notes, 5000);
  if (['minutes', 'hours', 'start_time', 'end_time'].some((k) => body[k] !== undefined)) {
    const d = parseDuration(body);
    next.minutes = d.minutes;
    next.start_time = d.start;
    next.end_time = d.end;
  }
  if (user.role === 'admin') {
    if (body.billable !== undefined) next.billable = bool01(body.billable, 1);
    if (body.bill_minutes_override !== undefined) {
      const o = optInt(body.bill_minutes_override, 'billed minutes');
      if (o !== null && (o < 0 || o > 1440)) fail(422, 'Billed minutes must be between 0 and 1440');
      next.bill_minutes_override = o;
    }
    if (body.user_id !== undefined) next.user_id = toInt(body.user_id, 'user');
  }

  if (next.work_date !== before.work_date || next.user_id !== before.user_id) {
    await assertCanWriteDate(c.env.DB, user, next.user_id, next.work_date, settings);
  }
  const comboChanged =
    next.engagement_id !== before.engagement_id || next.work_type_id !== before.work_type_id || next.task_id !== before.task_id;
  if (comboChanged) await assertValidCombo(c.env.DB, next.engagement_id, next.work_type_id, next.task_id);
  // A new client, engagement or task brings its own billable default, unless an admin set it here.
  if (comboChanged && !(user.role === 'admin' && body.billable !== undefined)) {
    next.billable = await defaultBillable(c.env.DB, next.engagement_id, next.task_id);
  }
  // Rates can change by date, so moving an entry to another date re-prices it too.
  if (comboChanged || next.user_id !== before.user_id || next.work_date !== before.work_date) {
    next.bill_rate_cents = await resolveBillRate(c.env.DB, next.engagement_id, next.work_type_id, next.user_id, next.work_date);
    next.pay_rate_cents = await resolvePayRate(c.env.DB, next.user_id, next.engagement_id, next.work_date);
  }

  const reason = typeof body.reason === 'string' ? body.reason : null;
  const [, , res] = await c.env.DB.batch([
    c.env.DB
      .prepare(
        `UPDATE time_entries SET user_id = ?, work_date = ?, engagement_id = ?, work_type_id = ?, task_id = ?, start_time = ?, end_time = ?,
                minutes = ?, notes = ?, billable = ?, bill_rate_cents = ?, pay_rate_cents = ?, bill_minutes_override = ?,
                updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
          WHERE id = ?`,
      )
      .bind(next.user_id, next.work_date, next.engagement_id, next.work_type_id, next.task_id, next.start_time, next.end_time,
        next.minutes, next.notes, next.billable, next.bill_rate_cents, next.pay_rate_cents, next.bill_minutes_override, id),
    auditStmt(c.env.DB, user.id, closed ? 'adjust_closed' : 'update', 'time_entry', id, before, next, reason),
    c.env.DB.prepare('SELECT * FROM time_entries WHERE id = ?').bind(id),
  ]);
  const updated = (res.results as Record<string, unknown>[])[0];
  return c.json(shape(updated, user));
});

timeRoutes.delete('/time/:id', async (c) => {
  const user = c.get('user');
  const id = toInt(c.req.param('id'), 'id');
  const settings = await getSettings(c.env.DB);
  const before = await loadEntry(c.env.DB, id);
  if (before.status === 'billed') fail(409, 'This entry is already on an invoice and cannot be deleted');
  await assertCanWriteDate(c.env.DB, user, before.user_id, before.work_date, settings);
  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM time_entries WHERE id = ?').bind(id),
    auditStmt(c.env.DB, user.id, 'delete', 'time_entry', id, before, null),
  ]);
  return c.json({ ok: true });
});

// ---------------------------------------------------------------- timer

interface TimerRow {
  user_id: number;
  engagement_id: number;
  work_type_id: number;
  task_id: number;
  notes: string;
  started_at: string;
  long_alert_sent: number;
}

async function timerView(db: D1Database, userId: number) {
  return db
    .prepare(
      `SELECT tm.*, c.id AS client_id, c.name AS client_name, e.name AS engagement_name, w.name AS work_type_name, t.name AS task_name
         FROM timers tm
         JOIN engagements e ON e.id = tm.engagement_id
         JOIN clients c ON c.id = e.client_id
         JOIN work_types w ON w.id = tm.work_type_id
         JOIN tasks t ON t.id = tm.task_id
        WHERE tm.user_id = ?`,
    )
    .bind(userId)
    .first();
}

/** Turn a running timer into a time entry. Returns the new entry, or null when under a minute. */
async function stopTimer(db: D1Database, user: AppUser, settings: Settings, notesOverride?: string) {
  const timer = await db.prepare('SELECT * FROM timers WHERE user_id = ?').bind(user.id).first<TimerRow>();
  if (!timer) fail(404, 'No timer is running');
  const started = new Date(timer.started_at);
  const now = new Date();
  const elapsedMin = Math.round((now.getTime() - started.getTime()) / 60_000);
  const startLocal = zonedParts(started, settings.timezone);
  const endLocal = zonedParts(now, settings.timezone);
  const workDate = startLocal.date;
  const notes = notesOverride ?? timer.notes;

  if (elapsedMin < 1) {
    await db.prepare('DELETE FROM timers WHERE user_id = ?').bind(user.id).run();
    return null;
  }
  const minutes = Math.min(elapsedMin, 1440);
  await assertCanWriteDate(db, user, user.id, workDate, settings);
  const billRate = await resolveBillRate(db, timer.engagement_id, timer.work_type_id, user.id, workDate);
  const payRate = await resolvePayRate(db, user.id, timer.engagement_id, workDate);
  const billable = await defaultBillable(db, timer.engagement_id, timer.task_id);
  const sameDay = startLocal.date === endLocal.date;
  const longTimer = minutes > settings.long_timer_hours * 60 ? 1 : 0;

  const [entryRes] = await db.batch([
    db
      .prepare(
        `INSERT INTO time_entries (user_id, work_date, engagement_id, work_type_id, task_id, start_time, end_time, minutes, notes,
                                   billable, bill_rate_cents, pay_rate_cents, is_late, from_timer, long_timer)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?) RETURNING *`,
      )
      .bind(user.id, workDate, timer.engagement_id, timer.work_type_id, timer.task_id,
        sameDay ? startLocal.time : null, sameDay ? endLocal.time : null, minutes, notes, billable, billRate, payRate, longTimer),
    db.prepare('DELETE FROM timers WHERE user_id = ?').bind(user.id),
  ]);
  const entry = (entryRes.results as EntryRecord[])[0];
  await audit(db, user.id, 'create', 'time_entry', entry.id, null, entry, 'Timer stopped');
  return entry;
}

timeRoutes.get('/timer', async (c) => {
  const user = c.get('user');
  return c.json({ timer: await timerView(c.env.DB, user.id), server_now: new Date().toISOString() });
});

timeRoutes.post('/timer/start', async (c) => {
  const user = c.get('user');
  const body = await c.req.json<Record<string, unknown>>();
  const settings = await getSettings(c.env.DB);
  const engagementId = toInt(body.engagement_id, 'engagement');
  const workTypeId = toInt(body.work_type_id, 'work type');
  const taskId = toInt(body.task_id, 'task');
  await assertValidCombo(c.env.DB, engagementId, workTypeId, taskId);
  await assertCanWriteDate(c.env.DB, user, user.id, localToday(settings.timezone), settings);

  // Starting a new timer saves the one already running.
  let saved = null;
  const existing = await c.env.DB.prepare('SELECT 1 FROM timers WHERE user_id = ?').bind(user.id).first();
  if (existing) saved = await stopTimer(c.env.DB, user, settings);

  await c.env.DB
    .prepare('INSERT INTO timers (user_id, engagement_id, work_type_id, task_id, notes, started_at) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(user.id, engagementId, workTypeId, taskId, optStr(body.notes, 5000), new Date().toISOString())
    .run();
  return c.json({ timer: await timerView(c.env.DB, user.id), saved_entry: saved, server_now: new Date().toISOString() });
});

/** Change the note or category while the timer runs. */
timeRoutes.patch('/timer', async (c) => {
  const user = c.get('user');
  const body = await c.req.json<Record<string, unknown>>();
  const timer = await c.env.DB.prepare('SELECT * FROM timers WHERE user_id = ?').bind(user.id).first<TimerRow>();
  if (!timer) fail(404, 'No timer is running');
  const next = { ...timer };
  if (body.notes !== undefined) next.notes = optStr(body.notes, 5000);
  if (body.engagement_id !== undefined) next.engagement_id = toInt(body.engagement_id, 'engagement');
  if (body.work_type_id !== undefined) next.work_type_id = toInt(body.work_type_id, 'work type');
  if (body.task_id !== undefined) next.task_id = toInt(body.task_id, 'task');
  if (next.engagement_id !== timer.engagement_id || next.work_type_id !== timer.work_type_id || next.task_id !== timer.task_id) {
    await assertValidCombo(c.env.DB, next.engagement_id, next.work_type_id, next.task_id);
  }
  await c.env.DB
    .prepare('UPDATE timers SET engagement_id = ?, work_type_id = ?, task_id = ?, notes = ? WHERE user_id = ?')
    .bind(next.engagement_id, next.work_type_id, next.task_id, next.notes, user.id)
    .run();
  return c.json({ timer: await timerView(c.env.DB, user.id), server_now: new Date().toISOString() });
});

timeRoutes.post('/timer/stop', async (c) => {
  const user = c.get('user');
  const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  const settings = await getSettings(c.env.DB);
  const notes = body.notes !== undefined ? optStr(body.notes, 5000) : undefined;
  const entry = await stopTimer(c.env.DB, user, settings, notes);
  return c.json({ entry: entry ? shape(entry as unknown as Record<string, unknown>, user) : null });
});

timeRoutes.delete('/timer', async (c) => {
  const user = c.get('user');
  await c.env.DB.prepare('DELETE FROM timers WHERE user_id = ?').bind(user.id).run();
  return c.json({ ok: true });
});
