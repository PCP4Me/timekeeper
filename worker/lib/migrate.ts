/**
 * The Worker brings its own database up to date.
 *
 * Deploys come from GitHub through Cloudflare Workers Builds, and the token that build
 * uses can't touch D1. So instead of `wrangler d1 migrations apply` in the deploy step,
 * the first request (or cron run) after a deploy applies any migration in /migrations
 * that the database hasn't seen. It records them in the same d1_migrations table that
 * wrangler uses, so `npm run db:migrate:*` still works and never runs one twice.
 *
 * Adding a migration: put the file in /migrations and add it to MIGRATIONS below.
 * `npm run check:migrations` (part of the build) fails if you forget.
 */
import m0001 from '../../migrations/0001_initial.sql';
import m0002 from '../../migrations/0002_calendar.sql';
import m0003 from '../../migrations/0003_rates_reminders_invoices.sql';
import m0004 from '../../migrations/0004_minutedock_settings.sql';
import m0005 from '../../migrations/0005_work_types.sql';
import m0006 from '../../migrations/0006_client_domains.sql';
import m0007 from '../../migrations/0007_rate_dates_and_roles.sql';
import m0008 from '../../migrations/0008_open_unbilled_imports.sql';
import m0009 from '../../migrations/0009_fill_missing_pay.sql';
import m0010 from '../../migrations/0010_tidy_imported_tasks.sql';
import m0011 from '../../migrations/0011_collapse_duplicate_rates.sql';
import m0012 from '../../migrations/0012_ashley_pay_rates.sql';
import m0013 from '../../migrations/0013_weekly_calendar_reminders.sql';
import m0014 from '../../migrations/0014_fill_missing_pay_history.sql';
import m0015 from '../../migrations/0015_qbo_pay_history.sql';
import m0016 from '../../migrations/0016_contractor_bills.sql';
import m0017 from '../../migrations/0017_pay_follows_rates.sql';
import m0018 from '../../migrations/0018_restore_erin_crystal_pay.sql';
import m0019 from '../../migrations/0019_pause_reminders.sql';
import m0020 from '../../migrations/0020_vicki_test_user.sql';
import m0021 from '../../migrations/0021_reminders_on_for_team.sql';
import m0022 from '../../migrations/0022_sevenya_internal.sql';
import m0023 from '../../migrations/0023_bd_nonbillable_task.sql';
import m0024 from '../../migrations/0024_reminders_pause_jan11.sql';

export const MIGRATIONS: { name: string; sql: string }[] = [
  { name: '0001_initial.sql', sql: m0001 },
  { name: '0002_calendar.sql', sql: m0002 },
  { name: '0003_rates_reminders_invoices.sql', sql: m0003 },
  { name: '0004_minutedock_settings.sql', sql: m0004 },
  { name: '0005_work_types.sql', sql: m0005 },
  { name: '0006_client_domains.sql', sql: m0006 },
  { name: '0007_rate_dates_and_roles.sql', sql: m0007 },
  { name: '0008_open_unbilled_imports.sql', sql: m0008 },
  { name: '0009_fill_missing_pay.sql', sql: m0009 },
  { name: '0010_tidy_imported_tasks.sql', sql: m0010 },
  { name: '0011_collapse_duplicate_rates.sql', sql: m0011 },
  { name: '0012_ashley_pay_rates.sql', sql: m0012 },
  { name: '0013_weekly_calendar_reminders.sql', sql: m0013 },
  { name: '0014_fill_missing_pay_history.sql', sql: m0014 },
  { name: '0015_qbo_pay_history.sql', sql: m0015 },
  { name: '0016_contractor_bills.sql', sql: m0016 },
  { name: '0017_pay_follows_rates.sql', sql: m0017 },
  { name: '0018_restore_erin_crystal_pay.sql', sql: m0018 },
  { name: '0019_pause_reminders.sql', sql: m0019 },
  { name: '0020_vicki_test_user.sql', sql: m0020 },
  { name: '0021_reminders_on_for_team.sql', sql: m0021 },
  { name: '0022_sevenya_internal.sql', sql: m0022 },
  { name: '0023_bd_nonbillable_task.sql', sql: m0023 },
  { name: '0024_reminders_pause_jan11.sql', sql: m0024 },
];

const TABLE = 'd1_migrations';

/** Splits a migration into statements: drops -- comments, splits on ; outside quotes. */
export function splitSql(sql: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: string | null = null;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (quote) {
      cur += ch;
      if (ch === quote) {
        if (sql[i + 1] === quote) cur += sql[++i];
        else quote = null;
      }
    } else if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      cur += ch;
    } else if (ch === '-' && sql[i + 1] === '-') {
      while (i < sql.length && sql[i] !== '\n') i++;
      cur += '\n';
    } else if (ch === ';') {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

async function appliedNames(db: D1Database): Promise<Set<string>> {
  const { results } = await db.prepare(`SELECT name FROM ${TABLE}`).all<{ name: string }>();
  return new Set(results.map((r) => r.name));
}

async function applyPending(db: D1Database): Promise<void> {
  let applied: Set<string>;
  try {
    applied = await appliedNames(db);
  } catch {
    await db
      .prepare(
        `CREATE TABLE IF NOT EXISTS ${TABLE}(
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT UNIQUE,
          applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)`,
      )
      .run();
    applied = await appliedNames(db);
  }
  for (const m of MIGRATIONS) {
    if (applied.has(m.name)) continue;
    // PRAGMA lines can't run inside D1's batch transaction; D1 enforces foreign keys anyway.
    const statements = splitSql(m.sql).filter((s) => !/^PRAGMA\s/i.test(s));
    try {
      // One batch is one transaction: the migration and its record land together or not at all.
      await db.batch([
        ...statements.map((s) => db.prepare(s)),
        db.prepare(`INSERT INTO ${TABLE} (name) VALUES (?)`).bind(m.name),
      ]);
      console.log(`Applied migration ${m.name}`);
    } catch (err) {
      // Another request may have applied it a moment ago. Only fail if it's still missing.
      const done = await db.prepare(`SELECT 1 FROM ${TABLE} WHERE name = ?`).bind(m.name).first();
      if (!done) throw new Error(`Migration ${m.name} failed: ${(err as Error).message}`);
    }
  }
}

let ready: Promise<void> | null = null;

/** Runs once per Worker instance; retried on the next request if it failed. */
export function ensureMigrated(db: D1Database): Promise<void> {
  if (!ready) {
    ready = applyPending(db).catch((err) => {
      ready = null;
      throw err;
    });
  }
  return ready;
}
