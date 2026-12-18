/**
 * MinuteDock history import. The browser parses the CSV export and maps its columns,
 * then sends rows here in batches. Imported entries arrive billed and in closed months.
 */
import { Hono } from 'hono';
import type { AppEnv } from '../types';
import { requireAdmin } from '../auth';
import { audit, auditStmt } from '../lib/audit';
import { getSettings } from '../lib/settings';
import { localToday } from '../lib/time';
import { DATE_RE, dollarsToCents, fail, optInt, reqDate, reqStr, toInt } from '../lib/http';

export const importRoutes = new Hono<AppEnv>();
importRoutes.use('/import/*', requireAdmin);

const UNMAPPED = 'Unmapped (MinuteDock)';

interface ImportRow {
  external_id?: string;
  date: string;
  user: string;
  client: string;
  project?: string;
  task?: string;
  minutes?: number | string;
  hours?: number | string;
  notes?: string;
  rate?: number | string;
  billable?: boolean | string;
}

async function sha(text: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
}

function normDate(raw: string): string {
  const s = raw.trim();
  if (DATE_RE.test(s)) return s;
  // MinuteDock and spreadsheets often use M/D/YYYY or D/M/YYYY; assume US month-first.
  const us = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (us) {
    const y = us[3].length === 2 ? `20${us[3]}` : us[3];
    return `${y}-${us[1].padStart(2, '0')}-${us[2].padStart(2, '0')}`;
  }
  const parsed = Date.parse(s);
  if (!Number.isNaN(parsed)) return new Date(parsed).toISOString().slice(0, 10);
  return s;
}

importRoutes.post('/import/minutedock', async (c) => {
  const actor = c.get('user');
  const body = await c.req.json<{ rows: ImportRow[] }>();
  if (!Array.isArray(body.rows) || !body.rows.length) fail(422, 'No rows to import');
  if (body.rows.length > 500) fail(422, 'Send at most 500 rows per batch');
  const db = c.env.DB;

  const users = new Map<string, number>();
  for (const u of (await db.prepare('SELECT id, name, email FROM users').all<{ id: number; name: string; email: string }>()).results) {
    users.set(u.name.toLowerCase(), u.id);
    users.set(u.email.toLowerCase(), u.id);
  }
  const clients = new Map<string, number>();
  for (const r of (await db.prepare('SELECT id, name FROM clients').all<{ id: number; name: string }>()).results) clients.set(r.name.toLowerCase(), r.id);
  const engagements = new Map<string, number>();
  for (const r of (await db.prepare('SELECT id, client_id, name FROM engagements').all<{ id: number; client_id: number; name: string }>()).results) {
    engagements.set(`${r.client_id}|${r.name.toLowerCase()}`, r.id);
  }
  const taskMap = new Map<string, number | null>();
  for (const r of (await db.prepare('SELECT md_task_name, work_type_id FROM import_task_map').all<{ md_task_name: string; work_type_id: number | null }>()).results) {
    taskMap.set(r.md_task_name.toLowerCase(), r.work_type_id);
  }
  const tasks = new Map<string, number>();
  for (const r of (await db.prepare('SELECT id, work_type_id, name FROM tasks').all<{ id: number; work_type_id: number; name: string }>()).results) {
    tasks.set(`${r.work_type_id}|${r.name.toLowerCase()}`, r.id);
  }
  let unmappedId = (await db.prepare('SELECT id FROM work_types WHERE name = ?').bind(UNMAPPED).first<{ id: number }>())?.id;
  if (!unmappedId) {
    unmappedId = (await db.prepare('INSERT INTO work_types (name, active) VALUES (?, 0) RETURNING id').bind(UNMAPPED).first<{ id: number }>())!.id;
  }

  const created = { users: 0, clients: 0, engagements: 0, tasks: 0 };
  const errors: { row: number; message: string }[] = [];
  const inserts: D1PreparedStatement[] = [];
  const months = new Set<string>();

  for (let i = 0; i < body.rows.length; i++) {
    const r = body.rows[i];
    try {
      const date = reqDate(normDate(String(r.date ?? '')), 'Date');
      const userName = reqStr(r.user, 'User', 200);
      const clientName = reqStr(r.client, 'Contact', 200);
      const projectName = (r.project ?? '').toString().trim() || 'General';
      const taskName = (r.task ?? '').toString().trim() || 'General';
      let minutes: number;
      if (r.minutes !== undefined && r.minutes !== '') minutes = Math.round(Number(r.minutes));
      else minutes = Math.round(Number(String(r.hours ?? '').replace(',', '.')) * 60);
      if (!Number.isFinite(minutes) || minutes <= 0) throw new Error('Duration is missing or zero');
      minutes = Math.min(minutes, 1440);

      let userId = users.get(userName.toLowerCase());
      if (!userId) {
        const slug = userName.toLowerCase().replace(/[^a-z0-9]+/g, '.').replace(/^\.|\.$/g, '') || 'user';
        const email = `${slug}@minutedock-import.local`;
        userId = (await db
          .prepare("INSERT INTO users (email, name, role, active, reminders_enabled) VALUES (?, ?, 'contractor', 0, 0) ON CONFLICT(email) DO UPDATE SET name = name RETURNING id")
          .bind(email, userName)
          .first<{ id: number }>())!.id;
        users.set(userName.toLowerCase(), userId);
        created.users++;
      }
      let clientId = clients.get(clientName.toLowerCase());
      if (!clientId) {
        clientId = (await db.prepare('INSERT INTO clients (name, rounding_minutes) VALUES (?, 1) RETURNING id').bind(clientName).first<{ id: number }>())!.id;
        clients.set(clientName.toLowerCase(), clientId);
        created.clients++;
      }
      const engKey = `${clientId}|${projectName.toLowerCase()}`;
      let engagementId = engagements.get(engKey);
      if (!engagementId) {
        engagementId = (await db.prepare("INSERT INTO engagements (client_id, name, billing_model) VALUES (?, ?, 'hourly') RETURNING id").bind(clientId, projectName).first<{ id: number }>())!.id;
        engagements.set(engKey, engagementId);
        created.engagements++;
      }
      if (!taskMap.has(taskName.toLowerCase())) {
        await db.prepare('INSERT OR IGNORE INTO import_task_map (md_task_name, work_type_id) VALUES (?, NULL)').bind(taskName).run();
        taskMap.set(taskName.toLowerCase(), null);
      }
      const workTypeId = taskMap.get(taskName.toLowerCase()) ?? unmappedId;
      const taskKey = `${workTypeId}|${taskName.toLowerCase()}`;
      let taskId = tasks.get(taskKey);
      if (!taskId) {
        taskId = (await db.prepare('INSERT INTO tasks (work_type_id, name) VALUES (?, ?) RETURNING id').bind(workTypeId, taskName).first<{ id: number }>())!.id;
        tasks.set(taskKey, taskId);
        created.tasks++;
      }
      const rate = dollarsToCents(r.rate, 'Rate') ?? 0;
      const billable = r.billable === undefined || r.billable === '' ? rate > 0 : r.billable === true || /^(1|true|yes|y)$/i.test(String(r.billable));
      const notes = (r.notes ?? '').toString().slice(0, 5000);
      const key = 'md:' + (r.external_id ? String(r.external_id) : await sha([date, userName, clientName, projectName, taskName, minutes, notes].join('|')));
      inserts.push(
        db
          .prepare(
            `INSERT OR IGNORE INTO time_entries (user_id, work_date, engagement_id, work_type_id, task_id, minutes, notes, billable,
                                                 bill_rate_cents, pay_rate_cents, bill_minutes_override, status, source, import_key, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'billed', 'minutedock', ?, ?, ?)`,
          )
          .bind(userId, date, engagementId, workTypeId, taskId, minutes, notes, billable ? 1 : 0, rate, minutes, key, `${date}T12:00:00.000Z`, `${date}T12:00:00.000Z`),
      );
      months.add(date.slice(0, 7));
    } catch (e) {
      errors.push({ row: i, message: (e as Error).message });
    }
  }

  let imported = 0;
  if (inserts.length) {
    const res = await db.batch(inserts);
    imported = res.reduce((n, r) => n + (r.meta.changes ?? 0), 0);
  }
  // History months are closed so nobody edits them by accident. The current month stays
  // open: during the parallel run people may still be logging it.
  const thisMonth = localToday((await getSettings(db)).timezone).slice(0, 7);
  const pastMonths = [...months].filter((m) => m < thisMonth);
  if (pastMonths.length) {
    await db.batch(pastMonths.map((m) => db.prepare("INSERT OR IGNORE INTO periods (month, status, closed_by, closed_at) VALUES (?, 'closed', ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))").bind(m, actor.id)));
  }
  await audit(db, actor.id, 'import', 'minutedock', null, null, { received: body.rows.length, imported, duplicates: inserts.length - imported, errors: errors.length, created });
  return c.json({ received: body.rows.length, imported, duplicates: inserts.length - imported, errors, created });
});

/** MinuteDock task names and the work type each is assigned to. */
importRoutes.get('/import/task-map', async (c) => {
  const { results } = await c.env.DB
    .prepare(
      `SELECT m.md_task_name, m.work_type_id, w.name AS work_type_name,
              (SELECT COUNT(*) FROM time_entries te JOIN tasks t ON t.id = te.task_id WHERE t.name = m.md_task_name COLLATE NOCASE AND te.source = 'minutedock') AS entries
         FROM import_task_map m LEFT JOIN work_types w ON w.id = m.work_type_id
        ORDER BY m.work_type_id IS NOT NULL, m.md_task_name`,
    )
    .all();
  return c.json(results);
});

/** Assign a MinuteDock task to a work type. Moves the task and its imported entries. */
importRoutes.put('/import/task-map', async (c) => {
  const actor = c.get('user');
  const b = await c.req.json<Record<string, unknown>>();
  const name = reqStr(b.md_task_name, 'Task name', 200);
  const workTypeId = toInt(b.work_type_id, 'work type');
  const db = c.env.DB;
  const wt = await db.prepare('SELECT id FROM work_types WHERE id = ?').bind(workTypeId).first();
  if (!wt) fail(404, 'Work type not found');
  const before = await db.prepare('SELECT * FROM import_task_map WHERE md_task_name = ?').bind(name).first<{ work_type_id: number | null }>();
  if (!before) fail(404, 'That MinuteDock task is not in the import');
  const unmappedId = (await db.prepare('SELECT id FROM work_types WHERE name = ?').bind(UNMAPPED).first<{ id: number }>())?.id ?? -1;
  const fromWt = before.work_type_id ?? unmappedId;
  const source = await db.prepare('SELECT id FROM tasks WHERE work_type_id = ? AND name = ? COLLATE NOCASE').bind(fromWt, name).first<{ id: number }>();
  const target = await db.prepare('SELECT id FROM tasks WHERE work_type_id = ? AND name = ? COLLATE NOCASE').bind(workTypeId, name).first<{ id: number }>();
  const stmts: D1PreparedStatement[] = [db.prepare('UPDATE import_task_map SET work_type_id = ? WHERE md_task_name = ?').bind(workTypeId, name)];
  if (source && target && source.id !== target.id) {
    // The target work type already has a task with this name: merge into it.
    stmts.push(db.prepare("UPDATE time_entries SET task_id = ?, work_type_id = ? WHERE task_id = ? AND source = 'minutedock'").bind(target.id, workTypeId, source.id));
    stmts.push(db.prepare("UPDATE tasks SET active = 0 WHERE id = ? AND NOT EXISTS (SELECT 1 FROM time_entries WHERE task_id = ?)").bind(source.id, source.id));
  } else if (source) {
    stmts.push(db.prepare('UPDATE tasks SET work_type_id = ? WHERE id = ?').bind(workTypeId, source.id));
    stmts.push(db.prepare('UPDATE time_entries SET work_type_id = ? WHERE task_id = ?').bind(workTypeId, source.id));
  }
  stmts.push(auditStmt(db, actor.id, 'map_task', 'import_task_map', name, before, { work_type_id: workTypeId }));
  await db.batch(stmts);
  return c.json({ ok: true });
});

/** Set a historical pay rate on imported entries so margin history is available. */
importRoutes.post('/import/pay-rate', async (c) => {
  const actor = c.get('user');
  const b = await c.req.json<Record<string, unknown>>();
  const userId = toInt(b.user_id, 'person');
  const clientId = toInt(b.client_id, 'client');
  const engagementId = optInt(b.engagement_id, 'engagement');
  const from = reqDate(b.from, 'From');
  const to = reqDate(b.to, 'To');
  const rate = dollarsToCents(b.rate, 'Pay rate');
  if (rate === null) fail(422, 'Enter a pay rate');
  const res = await c.env.DB
    .prepare(
      `UPDATE time_entries SET pay_rate_cents = ?
        WHERE source = 'minutedock' AND user_id = ? AND work_date BETWEEN ? AND ?
          AND engagement_id IN (SELECT id FROM engagements WHERE client_id = ? AND (? IS NULL OR id = ?))`,
    )
    .bind(rate, userId, from, to, clientId, engagementId, engagementId)
    .run();
  await audit(c.env.DB, actor.id, 'history_pay_rate', 'time_entry', null, null, { userId, clientId, engagementId, from, to, rate, rows: res.meta.changes });
  return c.json({ updated: res.meta.changes });
});
