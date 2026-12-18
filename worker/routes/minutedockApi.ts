/**
 * MinuteDock import straight from its API (https://developers.minutedock.com).
 *
 * The admin pastes a MinuteDock personal access token. It is sent with each request and
 * never stored. The browser drives three steps so no single request runs long:
 *   1. /setup    people, contacts (clients), projects (engagements) and tasks
 *   2. /entries  one page of up to 1,000 time entries for one person; the browser converts them and
 *                posts them to /import/minutedock, the same path the CSV upload uses
 *   3. /rates    bill rates per person per client, read from the imported entries
 */
import { Hono } from 'hono';
import type { AppEnv } from '../types';
import { requireAdmin } from '../auth';
import { audit } from '../lib/audit';
import { DATE_RE, fail, reqStr } from '../lib/http';

export const minuteDockApiRoutes = new Hono<AppEnv>();
minuteDockApiRoutes.use('/import/minutedock-api/*', requireAdmin);


interface MdUser { user_account_id: string | number; email?: string; first_name?: string; last_name?: string; archived?: boolean }
interface MdContact { id: string | number; name: string; active?: boolean }
interface MdProject { id: string | number; name: string; contact_id: string | number | null; active?: boolean }
interface MdTask { id: string | number; name: string }
interface MdEntry {
  id: string | number;
  user_account_id?: string | number;
  user_id?: string | number;
  contact_id?: string | number | null;
  project_id?: string | number | null;
  task_ids?: (string | number)[];
  description?: string | null;
  duration?: number;
  date?: string | null;
  billing_rate?: string | null;
  rate?: string | null;
  timer_active?: boolean;
}

async function md<T>(base: string, token: string, path: string): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${base}${path}`, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
    });
    if (res.ok) return (await res.json()) as T;
    if (res.status === 429 && attempt < 3) {
      await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
      continue;
    }
    if (res.status === 401 || res.status === 403) {
      fail(422, 'MinuteDock did not accept that access token. In MinuteDock open your profile, then Manage Access Tokens, create a new token and paste it here.');
    }
    fail(502, `MinuteDock returned an error (${res.status}) for ${path.split('?')[0]}. Try again in a minute.`);
  }
}

/** Lists ignore archived records unless asked, so fetch active and inactive and merge. */
async function both<T extends object>(base: string, token: string, path: string, key: (x: T) => string): Promise<T[]> {
  const [a, b] = await Promise.all([md<T[]>(base, token, `${path}?active=true`), md<T[]>(base, token, `${path}?active=false`)]);
  const out = new Map<string, T>();
  for (const x of [...a, ...b]) out.set(key(x), x);
  return [...out.values()];
}

/** MINUTEDOCK_API_BASE exists only so local development can point at a stand-in. */
const mdBase = (env: { MINUTEDOCK_API_BASE?: string }) => env.MINUTEDOCK_API_BASE || 'https://minutedock.com/api/v1';

function token(b: Record<string, unknown>): string {
  return reqStr(b.token, 'MinuteDock access token', 500);
}

const userName = (u: MdUser) => [u.first_name, u.last_name].filter(Boolean).join(' ').trim() || u.email || `MinuteDock user ${u.user_account_id}`;

minuteDockApiRoutes.post('/import/minutedock-api/setup', async (c) => {
  const actor = c.get('user');
  const t = token(await c.req.json<Record<string, unknown>>());
  const db = c.env.DB;
  const base = mdBase(c.env);
  const [users, contacts, projects, tasks] = await Promise.all([
    both<MdUser>(base, t, '/users', (u) => String(u.user_account_id)),
    both<MdContact>(base, t, '/contacts', (x) => String(x.id)),
    both<MdProject>(base, t, '/projects', (x) => String(x.id)),
    md<MdTask[]>(base, t, '/tasks'),
  ]);

  const created = { users: 0, clients: 0, engagements: 0 };
  const stmts: D1PreparedStatement[] = [];

  // People: match on email; anyone new arrives inactive so nobody gets in by accident.
  const existingEmails = new Set(
    (await db.prepare('SELECT lower(email) AS e FROM users').all<{ e: string }>()).results.map((r) => r.e),
  );
  for (const u of users) {
    const email = (u.email ?? '').trim().toLowerCase();
    if (!email || existingEmails.has(email)) continue;
    existingEmails.add(email);
    stmts.push(
      db.prepare("INSERT OR IGNORE INTO users (email, name, role, active, reminders_enabled) VALUES (?, ?, 'contractor', 0, 0)").bind(email, userName(u)),
    );
    created.users++;
  }

  // Clients keep MinuteDock's exact hours (no rounding) and its active/archived status.
  const existingClients = new Set(
    (await db.prepare('SELECT lower(name) AS n FROM clients').all<{ n: string }>()).results.map((r) => r.n),
  );
  for (const x of contacts) {
    const name = x.name.trim();
    if (!name || existingClients.has(name.toLowerCase())) continue;
    existingClients.add(name.toLowerCase());
    stmts.push(db.prepare('INSERT OR IGNORE INTO clients (name, rounding_minutes, active) VALUES (?, 1, ?)').bind(name, x.active === false ? 0 : 1));
    created.clients++;
  }
  if (stmts.length) await db.batch(stmts);

  const clientIds = new Map(
    (await db.prepare('SELECT id, lower(name) AS n FROM clients').all<{ id: number; n: string }>()).results.map((r) => [r.n, r.id]),
  );
  const contactName = new Map(contacts.map((x) => [String(x.id), x.name.trim()]));
  const engStmts: D1PreparedStatement[] = [];
  for (const p of projects) {
    const cname = contactName.get(String(p.contact_id ?? ''));
    const clientId = cname ? clientIds.get(cname.toLowerCase()) : undefined;
    if (!clientId || !p.name.trim()) continue;
    engStmts.push(
      db
        .prepare("INSERT OR IGNORE INTO engagements (client_id, name, billing_model, active) VALUES (?, ?, 'hourly', ?)")
        .bind(clientId, p.name.trim(), p.active === false ? 0 : 1),
    );
  }
  if (engStmts.length) {
    const res = await db.batch(engStmts);
    created.engagements = res.reduce((n, r) => n + (r.meta.changes ?? 0), 0);
  }

  await audit(db, actor.id, 'import', 'minutedock-api', null, null, { step: 'setup', created });
  return c.json({
    created,
    users: users.map((u) => ({ id: String(u.user_account_id), email: (u.email ?? '').trim().toLowerCase(), name: userName(u) })),
    contacts: contacts.map((x) => ({ id: String(x.id), name: x.name.trim() })),
    projects: projects.map((p) => ({ id: String(p.id), name: p.name.trim(), contact_id: p.contact_id == null ? null : String(p.contact_id) })),
    tasks: tasks.map((x) => ({ id: String(x.id), name: x.name.trim() })),
  });
});

const PAGE = 1000;

minuteDockApiRoutes.post('/import/minutedock-api/entries', async (c) => {
  const b = await c.req.json<Record<string, unknown>>();
  const t = token(b);
  const offset = Math.max(0, Math.floor(Number(b.offset) || 0));
  const from = typeof b.from === 'string' && DATE_RE.test(b.from) ? b.from : '2005-01-01';
  const to = typeof b.to === 'string' && DATE_RE.test(b.to) ? b.to : fail(422, 'Choose the last date to import');
  // Without a user filter MinuteDock returns only the token owner's entries, so the
  // browser asks for one person at a time.
  const userAccount = reqStr(b.user_account, 'MinuteDock user', 50);
  const params = new URLSearchParams({ user_accounts: userAccount, from, to, limit: String(PAGE), offset: String(offset) });
  const page = await md<MdEntry[]>(mdBase(c.env), t, `/entries?${params}`);
  const entries = page
    .filter((e) => !e.timer_active && e.date)
    .map((e) => ({
      id: String(e.id),
      user_id: String(e.user_account_id ?? e.user_id ?? ''),
      contact_id: e.contact_id == null ? null : String(e.contact_id),
      project_id: e.project_id == null ? null : String(e.project_id),
      task_ids: (e.task_ids ?? []).map(String),
      notes: e.description ?? '',
      minutes: Math.round((e.duration ?? 0) / 60),
      date: e.date!,
      rate: e.billing_rate ?? e.rate ?? '0.00',
    }));
  return c.json({ entries, received: page.length, done: page.length < PAGE });
});

/**
 * Bill rates from history: each person's most recent rate on each engagement. Where all of
 * a person's engagements for a client share one rate it becomes a client-level rate,
 * otherwise one rate per engagement. Rates someone already entered are never changed.
 */
minuteDockApiRoutes.post('/import/minutedock-api/rates', async (c) => {
  const actor = c.get('user');
  const db = c.env.DB;
  const { results } = await db
    .prepare(
      `WITH ranked AS (
         SELECT te.user_id, e.client_id, te.engagement_id, te.bill_rate_cents,
                ROW_NUMBER() OVER (PARTITION BY te.user_id, te.engagement_id ORDER BY te.work_date DESC, te.id DESC) AS rn
           FROM time_entries te JOIN engagements e ON e.id = te.engagement_id
          WHERE te.source = 'minutedock' AND te.bill_rate_cents > 0)
       SELECT user_id, client_id, engagement_id, bill_rate_cents FROM ranked WHERE rn = 1`,
    )
    .all<{ user_id: number; client_id: number; engagement_id: number; bill_rate_cents: number }>();

  const byClient = new Map<string, typeof results>();
  for (const r of results) {
    const k = `${r.user_id}|${r.client_id}`;
    byClient.set(k, [...(byClient.get(k) ?? []), r]);
  }
  const stmts: D1PreparedStatement[] = [];
  for (const rows of byClient.values()) {
    const rates = new Set(rows.map((r) => r.bill_rate_cents));
    if (rates.size === 1) {
      const r = rows[0];
      stmts.push(
        db
          .prepare(
            `INSERT INTO bill_rates (user_id, client_id, engagement_id, rate_cents)
             SELECT ?, ?, NULL, ? WHERE NOT EXISTS (SELECT 1 FROM bill_rates WHERE user_id = ? AND client_id = ?)`,
          )
          .bind(r.user_id, r.client_id, r.bill_rate_cents, r.user_id, r.client_id),
      );
    } else {
      for (const r of rows) {
        stmts.push(
          db
            .prepare(
              `INSERT INTO bill_rates (user_id, client_id, engagement_id, rate_cents)
               SELECT ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM bill_rates WHERE user_id = ? AND client_id = ? AND engagement_id = ?)`,
            )
            .bind(r.user_id, r.client_id, r.engagement_id, r.bill_rate_cents, r.user_id, r.client_id, r.engagement_id),
        );
      }
    }
  }
  let added = 0;
  for (let i = 0; i < stmts.length; i += 100) {
    const res = await db.batch(stmts.slice(i, i + 100));
    added += res.reduce((n, r) => n + (r.meta.changes ?? 0), 0);
  }
  await audit(db, actor.id, 'import', 'minutedock-api', null, null, { step: 'rates', added });
  return c.json({ added });
});
