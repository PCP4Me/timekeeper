/**
 * Email through Microsoft Graph (app-only, client credentials), sending from MAIL_FROM.
 * Requires an Entra app registration with the Mail.Send application permission, ideally
 * limited to the sending mailbox with an application access policy.
 */
import type { Env } from '../types';

let cachedToken: { token: string; expires: number } | null = null;

export function emailConfigured(env: Env): boolean {
  return !!(env.GRAPH_TENANT_ID && env.GRAPH_CLIENT_ID && env.GRAPH_CLIENT_SECRET && env.MAIL_FROM);
}

async function graphToken(env: Env): Promise<string> {
  if (cachedToken && cachedToken.expires > Date.now() + 60_000) return cachedToken.token;
  const res = await fetch(`https://login.microsoftonline.com/${env.GRAPH_TENANT_ID}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env.GRAPH_CLIENT_ID!,
      client_secret: env.GRAPH_CLIENT_SECRET!,
      scope: 'https://graph.microsoft.com/.default',
      grant_type: 'client_credentials',
    }),
  });
  if (!res.ok) throw new Error(`Graph token request failed: ${res.status} ${await res.text()}`);
  const body = (await res.json()) as { access_token: string; expires_in: number };
  cachedToken = { token: body.access_token, expires: Date.now() + body.expires_in * 1000 };
  return body.access_token;
}

export async function sendEmail(env: Env, to: string[], subject: string, html: string): Promise<void> {
  const token = await graphToken(env);
  const res = await fetch(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(env.MAIL_FROM)}/sendMail`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      message: {
        subject,
        body: { contentType: 'HTML', content: html },
        toRecipients: to.map((address) => ({ emailAddress: { address } })),
      },
      saveToSentItems: true,
    }),
  });
  if (!res.ok) throw new Error(`Graph sendMail failed: ${res.status} ${await res.text()}`);
}

/**
 * Send an email at most once per dedupe key. Records the attempt in `notifications`
 * so the 15-minute cron never repeats itself. Returns true when this call claimed the key.
 */
export async function sendOnce(
  env: Env,
  kind: string,
  dedupeKey: string,
  to: string[],
  subject: string,
  html: string,
): Promise<boolean> {
  const recipients = [...new Set(to.map((t) => t.toLowerCase()).filter(Boolean))];
  if (!recipients.length) return false;
  const claim = await env.DB
    .prepare("INSERT OR IGNORE INTO notifications (kind, dedupe_key, recipients, subject, status) VALUES (?, ?, ?, ?, 'pending')")
    .bind(kind, dedupeKey, recipients.join(', '), subject)
    .run();
  if (!claim.meta.changes) return false;

  let status = 'sent';
  let detail: string | null = null;
  if (!emailConfigured(env)) {
    status = 'skipped';
    detail = 'Email is not configured (GRAPH_* secrets or MAIL_FROM missing)';
    console.log(`[email skipped] ${subject} -> ${recipients.join(', ')}`);
  } else {
    try {
      await sendEmail(env, recipients, subject, html);
    } catch (err) {
      status = 'failed';
      detail = err instanceof Error ? err.message.slice(0, 1000) : String(err);
      console.error('[email failed]', detail);
    }
  }
  await env.DB.prepare('UPDATE notifications SET status = ?, detail = ? WHERE dedupe_key = ?').bind(status, detail, dedupeKey).run();
  return true;
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

/** Simple branded wrapper so every email looks the same. */
export function emailLayout(title: string, bodyHtml: string, appUrl: string): string {
  return `<div style="font-family:Segoe UI,Arial,sans-serif;font-size:14px;color:#1f2937;max-width:560px">
  <h2 style="font-size:18px;margin:0 0 12px">${escapeHtml(title)}</h2>
  ${bodyHtml}
  <p style="margin-top:20px"><a href="${escapeHtml(appUrl)}" style="background:#0f766e;color:#fff;padding:8px 14px;border-radius:6px;text-decoration:none">Open Timekeeper</a></p>
</div>`;
}
