/**
 * Timekeeper Worker entry point.
 * - /api/*      JSON API (Hono), every route behind Cloudflare Access + the users table
 * - everything else is the React app, served from ./dist by the assets binding
 * - scheduled() runs reminders, alerts, month close and backups
 */
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { AppEnv, Env } from './types';
import { requireAdmin, requireUser } from './auth';
import { adminRoutes } from './routes/admin';
import { catalogRoutes } from './routes/catalog';
import { timeRoutes } from './routes/time';
import { expenseRoutes } from './routes/expenses';
import { reportRoutes } from './routes/reports';
import { monthEndRoutes } from './routes/monthend';
import { billRoutes } from './routes/bills';
import { importRoutes } from './routes/import';
import { minuteDockApiRoutes } from './routes/minutedockApi';
import { calendarRoutes } from './routes/calendar';
import { runScheduled, sendTestReminder } from './cron';
import { ensureMigrated } from './lib/migrate';

const app = new Hono<AppEnv>().basePath('/api');

// Bring the database up to date before anything reads it (see lib/migrate.ts).
app.use('*', async (c, next) => {
  // A failed migration is logged and retried on the next request, but never takes the app
  // down: the app keeps running on the schema it has.
  try {
    await ensureMigrated(c.env.DB);
  } catch (err) {
    console.error('[migrate]', (err as Error).message);
  }
  return next();
});

app.get('/health', (c) => c.json({ ok: true }));

app.use('*', async (c, next) => {
  if (c.req.path === '/api/health') return next();
  return requireUser(c, next);
});

// Basic hardening for API responses.
app.use('*', async (c, next) => {
  await next();
  c.header('x-content-type-options', 'nosniff');
  c.header('cache-control', c.res.headers.get('cache-control') ?? 'no-store');
});

app.route('/', adminRoutes);
app.route('/', catalogRoutes);
app.route('/', timeRoutes);
app.route('/', expenseRoutes);
app.route('/', reportRoutes);
app.route('/', monthEndRoutes);
app.route('/', billRoutes);
app.route('/', importRoutes);
app.route('/', minuteDockApiRoutes);
app.route('/', calendarRoutes);

/** Admins can run the scheduled jobs on demand (useful right after setup). */
app.post('/admin/run-jobs', requireAdmin, async (c) => {
  await runScheduled(c.env);
  return c.json({ ok: true });
});

/** Send the signed-in admin a sample of the weekly reminder, with their own calendar numbers. */
app.post('/admin/test-reminder', requireAdmin, async (c) => {
  // Admins can send the sample to themselves, or to one team member (?user=ID) to see it as they would.
  let u: { id: number; email: string; name: string } = c.get('user');
  const target = Number(c.req.query('user') ?? 0);
  if (target) {
    const row = await c.env.DB.prepare('SELECT id, email, name FROM users WHERE id = ? AND active = 1').bind(target).first<{ id: number; email: string; name: string }>();
    if (!row) return c.json({ error: 'That person is not active' }, 404);
    u = row;
  }
  try {
    return c.json({ ok: true, to: u.email, ...(await sendTestReminder(c.env, u)) });
  } catch (err) {
    return c.json({ error: `The test email did not send: ${(err as Error).message}` }, 502);
  }
});

app.notFound((c) => c.json({ error: 'Not found' }, 404));

app.onError((err, c) => {
  if (err instanceof HTTPException) return c.json({ error: err.message }, err.status);
  if (err instanceof SyntaxError) return c.json({ error: 'The request body was not valid JSON' }, 400);
  console.error(err);
  return c.json({ error: 'Something went wrong on our side. Try again, and tell Marc if it keeps happening.' }, 500);
});

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) return app.fetch(request, env, ctx);
    return env.ASSETS.fetch(request);
  },
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(ensureMigrated(env.DB).catch((err) => console.error('[migrate]', (err as Error).message)).then(() => runScheduled(env)));
  },
} satisfies ExportedHandler<Env>;
