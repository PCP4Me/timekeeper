/**
 * MinuteDock history import. The browser parses the CSV export and maps its columns,
 * then sends rows here in batches. Imported entries arrive billed and in closed months.
 */
import { Hono } from 'hono';
import type { AppEnv } from '../types';
import { requireAdmin } from '../auth';
import { audit, auditStmt } from '../lib/audit';
import { getSettings } from '../lib/settings';
import { seedBillingDomains } from '../lib/domains';
import { localToday } from '../lib/time';
import { payRateSql } from '../lib/rates';
import { tidyImports } from '../lib/tidyImports';
import { DATE_RE, dollarsToCents, fail, optInt, reqDate, reqStr, toInt } from '../lib/http';

export const importRoutes = new Hono<AppEnv>();
importRoutes.use('/import/*', requireAdmin);

const UNMAPPED = 'Unmapped (MinuteDock)';

/**
 * The last month MinuteDock invoiced. Anything after it is billed from Timekeeper, so it must
 * stay open however late the import runs (Marc, 2026-12-20: MinuteDock retires 12/31/2026 and
 * December is the first month closed in Timekeeper).
 */
export const MD_LAST_INVOICED_MONTH = '2026-11';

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

  const lastInvoiced = MD_LAST_INVOICED_MONTH;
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
        // Two-tag combinations and "General" (no task in MinuteDock) are kept for history only.
        const historyOnly = taskName.includes(' + ') || taskName === 'General' ? 0 : 1;
        taskId = (await db.prepare('INSERT INTO tasks (work_type_id, name, active) VALUES (?, ?, ?) RETURNING id').bind(workTypeId, taskName, historyOnly).first<{ id: number }>())!.id;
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
            `INSERT INTO time_entries (user_id, work_date, engagement_id, work_type_id, task_id, minutes, notes, billable,
                                       bill_rate_cents, pay_rate_cents, bill_minutes_override, status, source, import_key, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 'minutedock', ?, ?, ?)
             -- Re-imports pick up edits made in MinuteDock, but only on entries nobody has billed yet.
             ON CONFLICT (import_key) DO UPDATE SET
               user_id = excluded.user_id, work_date = excluded.work_date, engagement_id = excluded.engagement_id,
               work_type_id = excluded.work_type_id, task_id = excluded.task_id,
               minutes = excluded.minutes, notes = excluded.notes, bill_rate_cents = excluded.bill_rate_cents,
               bill_minutes_override = excluded.bill_minutes_override, pay_rate_cents = 0,
               updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
             WHERE time_entries.status = 'open' AND time_entries.invoice_id IS NULL
               AND (time_entries.user_id <> excluded.user_id OR time_entries.work_date <> excluded.work_date
                    OR time_entries.engagement_id <> excluded.engagement_id OR time_entries.minutes <> excluded.minutes
                    OR COALESCE(time_entries.bill_minutes_override, -1) <> COALESCE(excluded.bill_minutes_override, -1)
                    OR time_entries.notes <> excluded.notes OR COALESCE(time_entries.bill_rate_cents, -1) <> COALESCE(excluded.bill_rate_cents, -1))`,
          )
          // Months MinuteDock invoiced arrive billed. Later ones stay open for Timekeeper's invoice run.
          .bind(userId, date, engagementId, workTypeId, taskId, minutes, notes, billable ? 1 : 0, rate, minutes, date.slice(0, 7) <= lastInvoiced ? 'billed' : 'open', key, `${date}T12:00:00.000Z`, `${date}T12:00:00.000Z`),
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
  // Imported entries carry no pay rate; fill it from the rates set in People (by work date).
  if (imported) {
    await tidyImports(db);
    await db
      .prepare(
        `UPDATE time_entries SET pay_rate_cents = COALESCE(${payRateSql('time_entries.user_id', 'time_entries.engagement_id', 'time_entries.work_date')}, 0)
          WHERE source = 'minutedock' AND COALESCE(pay_rate_cents, 0) = 0`,
      )
      .run();
  }
  // Months MinuteDock invoiced are closed so nobody edits them by accident. Later months stay
  // open: they're closed at month end in Timekeeper.
  const pastMonths = [...months].filter((m) => m <= lastInvoiced);
  if (pastMonths.length) {
    await db.batch(pastMonths.map((m) => db.prepare("INSERT OR IGNORE INTO periods (month, status, closed_by, closed_at) VALUES (?, 'closed', ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))").bind(m, actor.id)));
  }
  await audit(db, actor.id, 'import', 'minutedock', null, null, { received: body.rows.length, imported, duplicates: inserts.length - imported, errors: errors.length, created });
  return c.json({ received: body.rows.length, imported, duplicates: inserts.length - imported, errors, created });
});

/**
 * After a full re-read of one person's MinuteDock entries, remove the open (unbilled) imported
 * entries in months after MD_LAST_INVOICED_MONTH that MinuteDock no longer has: they were deleted there.
 */
importRoutes.post('/import/minutedock/prune', async (c) => {
  const actor = c.get('user');
  const body = await c.req.json<{ user: string; to: string; ids: (string | number)[] }>();
  const who = reqStr(body.user, 'User', 200).toLowerCase();
  const to = reqDate(String(body.to ?? ''), 'Through');
  if (!Array.isArray(body.ids)) fail(422, 'ids must be a list');
  const db = c.env.DB;
  const u = await db.prepare('SELECT id FROM users WHERE lower(email) = ? OR lower(name) = ?').bind(who, who).first<{ id: number }>();
  if (!u) return c.json({ removed: 0 });
  const keep = new Set(body.ids.map((x) => `md:${x}`));
  const from = `${MD_LAST_INVOICED_MONTH}-31`;
  const { results } = await db
    .prepare(
      `SELECT id, import_key FROM time_entries
        WHERE source = 'minutedock' AND user_id = ? AND work_date > ? AND work_date <= ?
          AND status = 'open' AND invoice_id IS NULL AND import_key LIKE 'md:%'`,
    )
    .bind(u.id, from, to)
    .all<{ id: number; import_key: string }>();
  const gone = results.filter((r) => !keep.has(r.import_key)).map((r) => r.id);
  for (let i = 0; i < gone.length; i += 50) {
    const chunk = gone.slice(i, i + 50);
    await db.prepare(`DELETE FROM time_entries WHERE id IN (${chunk.map(() => '?').join(',')})`).bind(...chunk).run();
  }
  if (gone.length) await audit(db, actor.id, 'prune', 'minutedock', String(u.id), null, { removed: gone.length, ids: gone.slice(0, 200) });
  return c.json({ removed: gone.length });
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

type CsvRow = Record<string, string>;

/** "200.00" -> 20000; blank -> null. */
function csvCents(v: string | undefined): number | null {
  const s = (v ?? '').replace(/[$,\s]/g, '');
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}
const csvBool = (v: string | undefined) => (v ?? '').trim().toLowerCase() !== 'false';

/** Per-person rate columns, e.g. "Contact Billing Rate: Ashley Graham" -> [["Ashley Graham", 22000]]. */
function personRates(row: CsvRow, prefix: string): [string, number][] {
  const out: [string, number][] = [];
  for (const [k, v] of Object.entries(row)) {
    if (!k.startsWith(prefix)) continue;
    const cents = csvCents(v);
    if (cents !== null) out.push([k.slice(prefix.length).trim(), cents]);
  }
  return out;
}

/**
 * MinuteDock's Contacts, Projects and Tasks exports carry settings its API doesn't:
 * QuickBooks customer IDs, billing emails and references, budgets, per-person rates and
 * billable flags. Applied on top of the history import; MinuteDock's settings win.
 */
importRoutes.post('/import/minutedock-settings', async (c) => {
  const actor = c.get('user');
  const b = await c.req.json<{ contacts?: CsvRow[]; projects?: CsvRow[]; tasks?: CsvRow[] }>();
  const db = c.env.DB;
  const notes: string[] = [];
  const counts = { clients: 0, engagements: 0, tasks: 0, rates: 0 };

  const clients = new Map(
    (await db.prepare('SELECT id, name FROM clients').all<{ id: number; name: string }>()).results.map((r) => [r.name.trim().toLowerCase(), r.id]),
  );
  const engagements = new Map(
    (await db.prepare('SELECT id, client_id, name FROM engagements').all<{ id: number; client_id: number; name: string }>()).results.map((r) => [
      `${r.client_id}|${r.name.trim().toLowerCase()}`,
      r.id,
    ]),
  );
  const users = new Map(
    (await db.prepare('SELECT id, name FROM users').all<{ id: number; name: string }>()).results.map((r) => [r.name.trim().toLowerCase(), r.id]),
  );
  const stmts: D1PreparedStatement[] = [];
  const unknownPeople = new Set<string>();

  const rate = (userName: string, clientId: number, engagementId: number | null, cents: number) => {
    const userId = users.get(userName.toLowerCase());
    if (!userId) return void unknownPeople.add(userName);
    stmts.push(
      engagementId === null
        ? db.prepare(
            `INSERT INTO bill_rates (user_id, client_id, engagement_id, rate_cents, effective_from) VALUES (?, ?, NULL, ?, '')
             ON CONFLICT (user_id, client_id, effective_from) WHERE engagement_id IS NULL DO UPDATE SET rate_cents = excluded.rate_cents`,
          ).bind(userId, clientId, cents)
        : db.prepare(
            `INSERT INTO bill_rates (user_id, client_id, engagement_id, rate_cents, effective_from) VALUES (?, ?, ?, ?, '')
             ON CONFLICT (user_id, client_id, engagement_id, effective_from) WHERE engagement_id IS NOT NULL DO UPDATE SET rate_cents = excluded.rate_cents`,
          ).bind(userId, clientId, engagementId, cents),
    );
    counts.rates++;
  };

  for (const r of b.contacts ?? []) {
    const name = (r['Contact Name'] ?? '').trim();
    const clientId = clients.get(name.toLowerCase());
    if (!clientId) {
      if (name) notes.push(`Client "${name}" isn't in Timekeeper, so its settings were skipped.`);
      continue;
    }
    const budget = csvCents(r['Contact Budget']);
    const budgetKind = `${r['Contact Budget Type'] ?? ''}/${r['Contact Budget Frequency'] ?? ''}`;
    if (budget && budgetKind !== 'billable/total') notes.push(`${name}: a ${budgetKind} budget isn't supported for clients, so it wasn't brought in.`);
    stmts.push(
      db
        .prepare(
          `UPDATE clients SET
             qbo_customer_name = CASE WHEN qbo_customer_id IS NULL AND NULLIF(?, '') IS NOT NULL THEN name ELSE qbo_customer_name END,
             qbo_customer_id   = COALESCE(NULLIF(?, ''), qbo_customer_id),
             billing_email     = COALESCE(NULLIF(?, ''), billing_email),
             billing_reference = COALESCE(NULLIF(?, ''), billing_reference),
             bill_rate_cents   = COALESCE(?, bill_rate_cents),
             budget_total_cents = COALESCE(?, budget_total_cents),
             billable = ?
           WHERE id = ?`,
        )
        .bind(
          (r['Contact QuickBooks ID'] ?? '').trim(),
          (r['Contact QuickBooks ID'] ?? '').trim(),
          (r['Contact Email'] ?? '').trim(),
          (r['Contact Billing Reference'] ?? '').trim(),
          csvCents(r['Contact Billing Rate']),
          budgetKind === 'billable/total' ? budget : null,
          csvBool(r['Contact Billable?']) ? 1 : 0,
          clientId,
        ),
    );
    counts.clients++;
    for (const [person, cents] of personRates(r, 'Contact Billing Rate:')) rate(person, clientId, null, cents);
  }

  for (const r of b.projects ?? []) {
    const clientName = (r['Contact Name'] ?? '').trim();
    const projectName = (r['Project Name'] ?? '').trim();
    const clientId = clients.get(clientName.toLowerCase());
    const engagementId = clientId ? engagements.get(`${clientId}|${projectName.toLowerCase()}`) : undefined;
    if (!clientId || !engagementId) {
      if (projectName) notes.push(`Project "${clientName} / ${projectName}" isn't in Timekeeper, so its settings were skipped.`);
      continue;
    }
    const budget = r['Project Budget'] ? Number(r['Project Budget']) : null;
    const kind = `${r['Project Budget Type'] ?? ''}/${r['Project Budget Frequency'] ?? ''}`;
    let hoursMonthly: number | null = null;
    let centsMonthly: number | null = null;
    let centsTotal: number | null = null;
    if (budget && Number.isFinite(budget)) {
      if (kind === 'hours/monthly') hoursMonthly = budget;
      else if (kind === 'billable/monthly') centsMonthly = Math.round(budget * 100);
      else if (kind === 'billable/total') centsTotal = Math.round(budget * 100);
      else notes.push(`${clientName} / ${projectName}: a ${kind} budget isn't supported yet, so it wasn't brought in.`);
    }
    stmts.push(
      db
        .prepare(
          `UPDATE engagements SET
             po_code = COALESCE(NULLIF(?, ''), po_code),
             bill_rate_cents = COALESCE(?, bill_rate_cents),
             budget_hours = COALESCE(?, budget_hours),
             budget_cents = COALESCE(?, budget_cents),
             budget_total_cents = COALESCE(?, budget_total_cents),
             billable = ?,
             active = ?
           WHERE id = ?`,
        )
        .bind(
          (r['Project Billing Reference'] ?? '').trim(),
          csvCents(r['Project Billing Rate']),
          hoursMonthly,
          centsMonthly,
          centsTotal,
          csvBool(r['Project Billable?']) ? 1 : 0,
          (r['Project Archived?'] ?? '').trim().toLowerCase() === 'true' ? 0 : 1,
          engagementId,
        ),
    );
    counts.engagements++;
    for (const [person, cents] of personRates(r, 'Project Billing Rate:')) rate(person, clientId, engagementId, cents);
  }

  for (const r of b.tasks ?? []) {
    const name = (r['Task Name'] ?? '').trim();
    if (!name) continue;
    // Imported tasks carry MinuteDock's name; multi-tag entries became "A + B" and stay billable.
    stmts.push(db.prepare('UPDATE tasks SET billable = ? WHERE name = ? COLLATE NOCASE').bind(csvBool(r['Task Billable?']) ? 1 : 0, name));
    counts.tasks++;
  }

  for (let i = 0; i < stmts.length; i += 100) await db.batch(stmts.slice(i, i + 100));
  await seedBillingDomains(c.env);
  if (unknownPeople.size) notes.push(`No one in People is named ${[...unknownPeople].join(', ')}, so their rates were skipped.`);
  await audit(db, actor.id, 'import', 'minutedock-settings', null, null, { counts, notes });
  return c.json({ counts, notes });
});
