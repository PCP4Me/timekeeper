/**
 * Scheduled jobs. The cron trigger fires every 15 minutes (UTC); each job checks the
 * company-local time and uses the notifications table so it acts once per day/month.
 */
import type { Env } from './types';
import { getSettings, type Settings } from './lib/settings';
import { emailConfigured, emailLayout, escapeHtml, sendEmail, sendOnce } from './lib/email';
import { engagementStats, totalBudgets } from './lib/billing';
import { dollars } from './lib/money';
import { addDays, isWeekday, monthOf, previousMonth, zonedParts } from './lib/time';
import { graphConfigured } from './lib/graph';
import { eventMinutes, fetchEvents, isMeeting, type GraphEvent } from './routes/calendar';
import { auditStmt } from './lib/audit';
import { payRateSql } from './lib/rates';

/**
 * Entries that still have no pay rate (e.g. imported before the rate was set) pick it up from
 * People, in any month: pay is a cost figure only, so history gets accurate cost and margin.
 * Bill amounts and invoices are never touched.
 */
async function fillMissingPay(env: Env): Promise<void> {
  await env.DB
    .prepare(
      `UPDATE time_entries SET pay_rate_cents = ${payRateSql('time_entries.user_id', 'time_entries.engagement_id', 'time_entries.work_date')}
        WHERE COALESCE(pay_rate_cents, 0) = 0
          AND ${payRateSql('time_entries.user_id', 'time_entries.engagement_id', 'time_entries.work_date')} > 0`,
    )
    .run();
}

export async function runScheduled(env: Env, at = new Date()): Promise<void> {
  const settings = await getSettings(env.DB);
  const local = zonedParts(at, settings.timezone);
  const jobs: [string, () => Promise<void>][] = [
    ['fill-missing-pay', () => fillMissingPay(env)],
    ['month-close', () => closePreviousMonth(env, settings, local.date)],
    ['daily-reminders', () => dailyReminders(env, settings, local)],
    ['long-timers', () => longTimers(env, settings)],
    ['margin-alerts', () => marginAlerts(env, settings, local.date)],
    ['total-budget-alerts', () => totalBudgetAlerts(env, settings)],
    ['backup', () => nightlyBackup(env, local)],
  ];
  // Run each job independently so one failure never blocks the others.
  for (const [name, job] of jobs) {
    try {
      await job();
    } catch (err) {
      console.error(`[cron:${name}]`, err instanceof Error ? err.stack : err);
    }
  }
}

async function adminRecipients(env: Env, settings: Settings): Promise<string[]> {
  if (settings.alert_recipients.length) return settings.alert_recipients;
  const { results } = await env.DB.prepare("SELECT email FROM users WHERE role = 'admin' AND active = 1").all<{ email: string }>();
  return results.map((r) => r.email);
}

/** Lock last month once the company-local date has moved into a new month. */
async function closePreviousMonth(env: Env, settings: Settings, today: string): Promise<void> {
  if (!settings.auto_close_months) return;
  const prev = previousMonth(monthOf(today));
  // A row means the month was already closed, or an admin reopened it on purpose: leave it alone.
  const res = await env.DB
    .prepare("INSERT OR IGNORE INTO periods (month, status, closed_at) VALUES (?, 'closed', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))")
    .bind(prev)
    .run();
  if (!res.meta.changes) return;
  await auditStmt(env.DB, null, 'close', 'period', prev, null, { status: 'closed' }, 'Automatic month-end close').run();
  const to = await adminRecipients(env, settings);
  await sendOnce(env, 'month_closed', `month_closed:${prev}`, to, `Timekeeper: ${prev} is closed and ready for review`,
    emailLayout(`${prev} is closed`, `<p>Time and expenses for ${prev} are locked. The month-end review screen is ready.</p>`, `${env.APP_URL}/#/monthend?month=${prev}`));
}

/** Fill {first_name}, {date} and {window_days} in admin-written reminder text. */
export function fillTemplate(text: string, vars: Record<string, string>): string {
  return text.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? vars[k] : m));
}

/** Plain text with blank-line paragraphs to safe HTML. */
export function textToHtml(text: string): string {
  return text
    .split(/\n\s*\n/)
    .map((p) => `<p>${escapeHtml(p.trim()).replace(/\n/g, '<br>')}</p>`)
    .join('');
}

/**
 * "No time logged today" email. Admins set the time, days and wording; each person can have
 * their own time and days, or be switched off.
 */
/**
 * Reminders (Marc, 2026-12-18): Monday 8 AM ET by default. Each person's Outlook calendar for
 * the past 7 days is checked. Nobody with no meetings gets a nag (dormant 1099s), and nobody
 * who already logged at least as many hours as their meetings took. Needs the Graph setup;
 * without it no reminders go out.
 */
const shortDate = (d: string) => new Date(d + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

async function dailyReminders(env: Env, settings: Settings, local: ReturnType<typeof zonedParts>): Promise<void> {
  if (!settings.reminders_enabled || !graphConfigured(env)) return;
  if (settings.reminders_paused_until && local.date < settings.reminders_paused_until) return;
  const isoDay = ((new Date(local.date + 'T00:00:00Z').getUTCDay() + 6) % 7) + 1;
  const nowMin = local.hour * 60 + local.minute;
  const from = addDays(local.date, -7);
  const to = addDays(local.date, -1);
  const { results } = await env.DB
    .prepare(
      `SELECT u.id, u.email, u.name, u.reminder_time, u.reminder_days,
              (SELECT COALESCE(SUM(te.minutes), 0) FROM time_entries te WHERE te.user_id = u.id AND te.work_date BETWEEN ? AND ?) AS logged_min
         FROM users u
        WHERE u.active = 1 AND u.reminders_enabled = 1 AND u.email NOT LIKE '%@minutedock-import.local'`,
    )
    .bind(from, to)
    .all<{ id: number; email: string; name: string; reminder_time: string | null; reminder_days: string | null; logged_min: number }>();
  for (const u of results) {
    let days = settings.reminder_days;
    if (u.reminder_days) {
      try { days = JSON.parse(u.reminder_days) as number[]; } catch { /* keep the company days */ }
    }
    if (!days.includes(isoDay)) continue;
    const [rh, rm] = (u.reminder_time ?? settings.reminder_time).split(':').map(Number);
    // Send in the 3 hours after the reminder time, so a missed cron run still catches up.
    if (nowMin < rh * 60 + rm || nowMin > rh * 60 + rm + 180) continue;
    const key = `daily_reminder:${u.id}:${local.date}`;
    const sent = await env.DB.prepare('SELECT 1 FROM notifications WHERE dedupe_key = ?').bind(key).first();
    if (sent) continue;
    let meetings: GraphEvent[];
    try {
      meetings = (await fetchEvents(env, u.email, from, to, settings.timezone)).filter((e) => isMeeting(e, u.email));
    } catch (err) {
      console.error('[reminders] calendar', u.email, (err as Error).message);
      continue;
    }
    if (!meetings.length) continue;
    const meetingMin = meetings.reduce((n, e) => n + eventMinutes(e), 0);
    if (u.logged_min >= meetingMin) continue;
    const vars = {
      first_name: u.name.split(' ')[0],
      date: local.date,
      week: `${shortDate(from)} to ${shortDate(to)}`,
      meetings: String(meetings.length),
      meeting_hours: (Math.round(meetingMin / 6) / 10).toFixed(1),
      logged_hours: (Math.round(u.logged_min / 6) / 10).toFixed(1),
      window_days: String(settings.entry_window_days),
    };
    const subject = fillTemplate(settings.reminder_subject, vars);
    await sendOnce(env, 'daily_reminder', key, [u.email], subject,
      emailLayout(subject, textToHtml(fillTemplate(settings.reminder_body, vars)), env.APP_URL));
  }
}

/**
 * A sample reminder sent to one admin with their own last-7-days numbers, sent whether or not
 * they would get one for real, so the wording and the Mail.Send setup can be checked.
 */
export async function sendTestReminder(env: Env, user: { id: number; email: string; name: string }): Promise<{ meetings: number; meeting_hours: string; logged_hours: string; would_send: boolean }> {
  if (!emailConfigured(env)) throw new Error('Email is not set up (GRAPH_* secrets or MAIL_FROM missing)');
  const settings = await getSettings(env.DB);
  const local = zonedParts(new Date(), settings.timezone);
  const from = addDays(local.date, -7);
  const to = addDays(local.date, -1);
  const logged = await env.DB.prepare('SELECT COALESCE(SUM(minutes), 0) AS m FROM time_entries WHERE user_id = ? AND work_date BETWEEN ? AND ?')
    .bind(user.id, from, to).first<{ m: number }>();
  const loggedMin = logged?.m ?? 0;
  const meetings = (await fetchEvents(env, user.email, from, to, settings.timezone)).filter((e) => isMeeting(e, user.email));
  const meetingMin = meetings.reduce((n, e) => n + eventMinutes(e), 0);
  const vars = {
    first_name: user.name.split(' ')[0],
    date: local.date,
    week: `${shortDate(from)} to ${shortDate(to)}`,
    meetings: String(meetings.length),
    meeting_hours: (Math.round(meetingMin / 6) / 10).toFixed(1),
    logged_hours: (Math.round(loggedMin / 6) / 10).toFixed(1),
    window_days: String(settings.entry_window_days),
  };
  const wouldSend = meetings.length > 0 && loggedMin < meetingMin;
  const subject = `[Test] ${fillTemplate(settings.reminder_subject, vars)}`;
  const note = `<p style="background:#fef3c7;padding:8px 12px;border-radius:6px;font-size:13px">Test copy for ${escapeHtml(user.name)}, with your own numbers. ${wouldSend
    ? 'With these numbers you would get this reminder on Monday.'
    : meetings.length ? 'You logged at least as many hours as your meetings, so you would not get this reminder for real.' : 'You had no meetings with others last week, so you would not get this reminder for real.'}</p>`;
  await sendEmail(env, [user.email], subject, emailLayout(subject.replace('[Test] ', ''), note + textToHtml(fillTemplate(settings.reminder_body, vars)), env.APP_URL));
  return { meetings: meetings.length, meeting_hours: vars.meeting_hours, logged_hours: vars.logged_hours, would_send: wouldSend };
}

/** Email the person (and admins) when a timer has run past the limit. */
async function longTimers(env: Env, settings: Settings): Promise<void> {
  const cutoff = new Date(Date.now() - settings.long_timer_hours * 3_600_000).toISOString();
  const { results } = await env.DB
    .prepare(
      `SELECT tm.user_id, tm.started_at, u.email, u.name, c.name AS client, e.name AS engagement
         FROM timers tm JOIN users u ON u.id = tm.user_id JOIN engagements e ON e.id = tm.engagement_id JOIN clients c ON c.id = e.client_id
        WHERE tm.long_alert_sent = 0 AND tm.started_at < ?`,
    )
    .bind(cutoff)
    .all<{ user_id: number; started_at: string; email: string; name: string; client: string; engagement: string }>();
  for (const t of results) {
    const started = zonedParts(new Date(t.started_at), settings.timezone);
    await sendOnce(env, 'long_timer', `long_timer:${t.user_id}:${t.started_at}`, [t.email], `Timekeeper: your timer has run over ${settings.long_timer_hours} hours`,
      emailLayout('Is your timer still running on purpose?',
        `<p>Your timer for <b>${escapeHtml(t.client)} / ${escapeHtml(t.engagement)}</b> started ${started.date} at ${started.time} and is still running. If you forgot to stop it, open Timekeeper, stop it, and fix the hours.</p>`, env.APP_URL));
    await env.DB.prepare('UPDATE timers SET long_alert_sent = 1 WHERE user_id = ?').bind(t.user_id).run();
  }
}

/** Threshold and pace alerts for fixed-fee ceilings and hourly budgets. */
async function marginAlerts(env: Env, settings: Settings, today: string): Promise<void> {
  const month = monthOf(today);
  const stats = await engagementStats(env.DB, month, settings);
  const to = await adminRecipients(env, settings);
  const day = Number(today.slice(8, 10));
  for (const s of stats) {
    if (s.pct_of_limit === null) continue;
    const label = `${s.client_name} / ${s.engagement_name}`;
    const isFixed = s.billing_model === 'fixed_fee';
    const usage = isFixed
      ? `<p>Contractor cost this month is <b>${dollars(s.cost_cents)}</b> against a ceiling of <b>${dollars(s.ceiling_cents ?? 0)}</b> (fee ${dollars(s.monthly_fee_cents ?? 0)} less ${s.target_margin_pct ?? 0}% target margin). That is ${s.pct_of_limit}% of the ceiling, ${s.hours} hours logged${s.shadow_hours_available ? ` of about ${s.shadow_hours_available} hours at the ${dollars(s.shadow_rate_cents ?? 0)} shadow rate` : ''}.</p>`
      : `<p>This month: ${s.hours} hours, ${dollars(s.billed_cents)} billed. That is ${s.pct_of_limit}% of the monthly budget (${s.budget_cents ? dollars(s.budget_cents) : `${s.budget_hours} hours`}).</p>`;
    const missing = s.missing_pay_rate_minutes
      ? `<p style="color:#b45309">${Math.round(s.missing_pay_rate_minutes / 6) / 10} hours have no pay rate set, so cost is understated.</p>`
      : '';

    for (const t of settings.alert_thresholds) {
      if (s.pct_of_limit >= t) {
        await sendOnce(env, 'margin_threshold', `margin:${s.engagement_id}:${month}:${t}`, to,
          `Timekeeper: ${label} at ${s.pct_of_limit}% of its ${isFixed ? 'cost ceiling' : 'budget'}`,
          emailLayout(`${label} passed ${t}%`, usage + missing, `${env.APP_URL}/#/dashboard`));
      }
    }
    // Pace: projected to pass 100% by month end. Wait until day 5 so one early entry doesn't trigger it.
    if (settings.pace_alerts_enabled && day >= 5 && s.pct_of_limit < 100 && (s.projected_pct ?? 0) > 100) {
      await sendOnce(env, 'margin_pace', `pace:${s.engagement_id}:${month}`, to,
        `Timekeeper: ${label} is on pace to pass its ${isFixed ? 'ceiling' : 'budget'}`,
        emailLayout(`${label} is on pace to run over`,
          usage + `<p>At the current pace it reaches about <b>${s.projected_pct}%</b> by month end${isFixed && s.projected_cents !== null ? ` (${dollars(s.projected_cents)} in contractor cost)` : ''}.</p>` + missing,
          `${env.APP_URL}/#/dashboard`));
    }
  }
}

/** Lifetime budgets: one email per threshold, ever, per client or engagement. */
async function totalBudgetAlerts(env: Env, settings: Settings): Promise<void> {
  const to = await adminRecipients(env, settings);
  for (const b of await totalBudgets(env.DB)) {
    const label = b.engagement_name ? `${b.client_name} / ${b.engagement_name}` : b.client_name;
    // Only the highest threshold passed, so a budget found already over doesn't send three emails.
    const t = [...settings.alert_thresholds].reverse().find((x) => b.pct >= x);
    if (t !== undefined) {
      await sendOnce(env, 'margin_threshold', `total:${b.scope}:${b.id}:${b.budget_cents}:${t}`, to,
        `Timekeeper: ${label} at ${b.pct}% of its total budget`,
        emailLayout(`${escapeHtml(label)} passed ${t}% of its total budget`,
          `<p>Billed so far: <b>${dollars(b.used_cents)}</b> of a total budget of <b>${dollars(b.budget_cents)}</b> (${b.pct}%).</p>`,
          `${env.APP_URL}/#/admin/clients`));
    }
  }
}

const BACKUP_TABLES = ['users', 'clients', 'engagements', 'work_types', 'tasks', 'engagement_work_types', 'pay_rates', 'time_entries',
  'expenses', 'periods', 'unlocks', 'invoices', 'contractor_approvals', 'contractor_bills', 'settings', 'audit_log', 'import_task_map',
  'bill_rates', 'calendar_mappings', 'invoice_memos', 'default_pay_rates', 'roles', 'user_roles', 'role_rates'];

/** Nightly JSON export of every table to R2 at about 2 AM local time. Keeps 90 days. */
async function nightlyBackup(env: Env, local: ReturnType<typeof zonedParts>): Promise<void> {
  if (local.hour !== 2) return;
  const claim = await env.DB
    .prepare("INSERT OR IGNORE INTO notifications (kind, dedupe_key, recipients, subject, status) VALUES ('backup', ?, '', 'Nightly backup', 'sent')")
    .bind(`backup:${local.date}`)
    .run();
  if (!claim.meta.changes) return;
  const dump: Record<string, unknown[]> = {};
  for (const t of BACKUP_TABLES) dump[t] = (await env.DB.prepare(`SELECT * FROM ${t}`).all()).results;
  await env.FILES.put(`backups/${local.date}.json`, JSON.stringify({ created_at: new Date().toISOString(), tables: dump }), {
    httpMetadata: { contentType: 'application/json' },
  });
  const cutoff = new Date(Date.now() - 90 * 86_400_000).toISOString().slice(0, 10);
  const listed = await env.FILES.list({ prefix: 'backups/' });
  const old = listed.objects.filter((o) => o.key.slice(8, 18) < cutoff).map((o) => o.key);
  if (old.length) await env.FILES.delete(old);
}
