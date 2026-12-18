/**
 * Email domain -> client hints for Outlook meetings ("queens.org" means Queen's Health System).
 */
import type { Env } from '../types';

/** Personal mail providers say nothing about the client. */
const FREEMAIL = new Set([
  'gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'yahoo.com', 'icloud.com', 'me.com',
  'mac.com', 'aol.com', 'comcast.net', 'att.net', 'verizon.net', 'proton.me', 'protonmail.com',
]);

export function domainOf(email: string | null | undefined): string | null {
  const m = /@([a-z0-9.-]+\.[a-z]{2,})\s*$/i.exec((email ?? '').trim());
  return m ? m[1].toLowerCase() : null;
}

export function cleanDomain(raw: string): string | null {
  const d = raw.trim().toLowerCase().replace(/^.*@/, '').replace(/^www\./, '');
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d) && d.length <= 200 ? d : null;
}

/** Our own domains (everyone in People, and the sending mailbox) never point to a client. */
export async function ownDomains(env: Env): Promise<Set<string>> {
  const { results } = await env.DB.prepare('SELECT DISTINCT email FROM users').all<{ email: string }>();
  const out = new Set<string>();
  for (const r of results) {
    const d = domainOf(r.email);
    if (d && !d.endsWith('minutedock-import.local')) out.add(d);
  }
  const mail = domainOf(env.MAIL_FROM);
  if (mail) out.add(mail);
  return out;
}

export function externalDomains(emails: (string | null | undefined)[], own: Set<string>): string[] {
  const out = new Set<string>();
  for (const e of emails) {
    const d = domainOf(e);
    if (d && !own.has(d) && !FREEMAIL.has(d)) out.add(d);
  }
  return [...out];
}

/** Billing emails seed the list once per client (e.g. "ap@chs-corp.com, x@chs-corp.com"). */
export async function seedBillingDomains(env: Env): Promise<void> {
  const own = await ownDomains(env);
  const { results } = await env.DB.prepare("SELECT id, billing_email FROM clients WHERE COALESCE(billing_email, '') <> ''").all<{ id: number; billing_email: string }>();
  const stmts: D1PreparedStatement[] = [];
  for (const c of results) {
    for (const d of externalDomains(c.billing_email.split(/[,;\s]+/), own)) {
      stmts.push(env.DB.prepare("INSERT OR IGNORE INTO client_domains (domain, client_id, source, hits) VALUES (?, ?, 'billing', 5)").bind(d, c.id));
    }
  }
  for (let i = 0; i < stmts.length; i += 100) await env.DB.batch(stmts.slice(i, i + 100));
}

/** Best client for each domain: most hits, active clients only. */
export async function clientsForDomains(db: D1Database, domains: string[]): Promise<Map<string, { client_id: number; client_name: string }>> {
  const out = new Map<string, { client_id: number; client_name: string }>();
  if (!domains.length) return out;
  const { results } = await db
    .prepare(
      `SELECT d.domain, d.client_id, c.name AS client_name, d.hits FROM client_domains d JOIN clients c ON c.id = d.client_id AND c.active = 1
        WHERE d.domain IN (${domains.map(() => '?').join(',')}) ORDER BY d.hits DESC, d.updated_at DESC`,
    )
    .bind(...domains)
    .all<{ domain: string; client_id: number; client_name: string }>();
  for (const r of results) if (!out.has(r.domain.toLowerCase())) out.set(r.domain.toLowerCase(), { client_id: r.client_id, client_name: r.client_name });
  return out;
}

/** A meeting logged to a client teaches the app that its outside domains belong to that client. */
export function learnDomainsStmts(db: D1Database, clientId: number, domains: string[]): D1PreparedStatement[] {
  return domains.slice(0, 20).map((d) =>
    db
      .prepare(
        `INSERT INTO client_domains (domain, client_id, source, hits) VALUES (?, ?, 'learned', 1)
         ON CONFLICT (domain, client_id) DO UPDATE SET hits = hits + 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
      )
      .bind(d, clientId),
  );
}
