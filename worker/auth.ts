/**
 * Authentication. Cloudflare Access sits in front of the app and signs every request
 * with a JWT (Cf-Access-Jwt-Assertion). We verify that token on every API call, then
 * look the email up in our own users table, so Access decides "is this a company account"
 * and the app decides "is this person allowed in, and as what role".
 */
import { createMiddleware } from 'hono/factory';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import type { AppEnv, AppUser, Env } from './types';
import { fail } from './lib/http';
import { audit } from './lib/audit';

const jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

function jwks(teamDomain: string) {
  let set = jwksCache.get(teamDomain);
  if (!set) {
    set = createRemoteJWKSet(new URL(`https://${teamDomain}/cdn-cgi/access/certs`));
    jwksCache.set(teamDomain, set);
  }
  return set;
}

async function emailFromRequest(req: Request, env: Env): Promise<string> {
  if (env.ENVIRONMENT === 'development') {
    if (!env.DEV_USER_EMAIL) fail(401, 'Set DEV_USER_EMAIL in .dev.vars for local development');
    // Lets you test as someone else locally: send X-Dev-User: email
    return (req.headers.get('x-dev-user') || env.DEV_USER_EMAIL).toLowerCase();
  }
  const token = req.headers.get('cf-access-jwt-assertion');
  if (!token) fail(401, 'Not signed in through Cloudflare Access');
  try {
    const { payload } = await jwtVerify(token, jwks(env.ACCESS_TEAM_DOMAIN), {
      issuer: `https://${env.ACCESS_TEAM_DOMAIN}`,
      audience: env.ACCESS_AUD,
    });
    const email = typeof payload.email === 'string' ? payload.email : '';
    if (!email) fail(401, 'Your sign-in did not include an email address');
    return email.toLowerCase();
  } catch (err) {
    if (err instanceof Error && 'status' in err) throw err;
    fail(401, 'Your sign-in could not be verified. Reload the page to sign in again.');
  }
}

export const requireUser = createMiddleware<AppEnv>(async (c, next) => {
  const email = await emailFromRequest(c.req.raw, c.env);
  let user = await c.env.DB.prepare('SELECT * FROM users WHERE email = ?').bind(email).first<AppUser>();

  // First sign-in by a bootstrap admin creates their account.
  if (!user) {
    const bootstrap = c.env.BOOTSTRAP_ADMIN_EMAILS.split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);
    if (bootstrap.includes(email)) {
      const name = email.split('@')[0].replace(/[._-]+/g, ' ').replace(/\b\w/g, (ch) => ch.toUpperCase());
      user = await c.env.DB
        .prepare("INSERT INTO users (email, name, role) VALUES (?, ?, 'admin') RETURNING *")
        .bind(email, name)
        .first<AppUser>();
      await audit(c.env.DB, user!.id, 'create', 'user', user!.id, null, user, 'Bootstrap admin on first sign-in');
    }
  }
  if (!user) fail(403, `${email} is not set up in Timekeeper yet. Ask Marc or Erin to add you.`);
  if (!user.active) fail(403, 'Your Timekeeper account is turned off. Ask Marc or Erin if this is a mistake.');
  // Admins can look at the app as someone else ("View as"), read-only.
  const viewAs = c.req.header('x-view-as');
  if (viewAs && user.role === 'admin' && Number(viewAs) !== user.id) {
    const target = await c.env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(Number(viewAs)).first<AppUser>();
    if (!target) fail(404, 'That person no longer exists. Exit View as.');
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') fail(403, `You're viewing as ${target.name}, which is read-only. Exit View as to make changes.`);
    c.set('viewer', user);
    c.set('user', target);
  } else {
    c.set('user', user);
  }
  await next();
});

export const requireAdmin = createMiddleware<AppEnv>(async (c, next) => {
  if (c.get('user').role !== 'admin') fail(403, 'Only admins can do that');
  await next();
});

export function isAdmin(user: AppUser): boolean {
  return user.role === 'admin';
}
