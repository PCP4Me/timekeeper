/**
 * QuickBooks Online Accounting API client (OAuth 2.0).
 * Tokens live in the qbo_connection table because Intuit rotates refresh tokens.
 */
import type { Env } from '../types';

const AUTHORIZE_URL = 'https://appcenter.intuit.com/connect/oauth2';
const TOKEN_URL = 'https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer';
const MINOR_VERSION = '75';

export interface QboConnection {
  realm_id: string;
  access_token: string;
  access_expires_at: string;
  refresh_token: string;
  refresh_expires_at: string;
  company_name: string | null;
  connected_at: string;
}

export function qboConfigured(env: Env): boolean {
  return !!(env.QBO_CLIENT_ID && env.QBO_CLIENT_SECRET);
}

function apiBase(env: Env): string {
  return env.QBO_ENVIRONMENT === 'production'
    ? 'https://quickbooks.api.intuit.com'
    : 'https://sandbox-quickbooks.api.intuit.com';
}

export function redirectUri(env: Env): string {
  return `${env.APP_URL.replace(/\/$/, '')}/api/qbo/callback`;
}

export function authorizeUrl(env: Env, state: string): string {
  const params = new URLSearchParams({
    client_id: env.QBO_CLIENT_ID!,
    response_type: 'code',
    scope: 'com.intuit.quickbooks.accounting',
    redirect_uri: redirectUri(env),
    state,
  });
  return `${AUTHORIZE_URL}?${params}`;
}

async function tokenRequest(env: Env, body: Record<string, string>) {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: {
      authorization: 'Basic ' + btoa(`${env.QBO_CLIENT_ID}:${env.QBO_CLIENT_SECRET}`),
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
    },
    body: new URLSearchParams(body),
  });
  if (!res.ok) {
    const tid = res.headers.get('intuit_tid');
    console.error('[qbo] token', res.status, 'intuit_tid', tid);
    throw new Error(`QuickBooks token request failed (${res.status}): ${await res.text()}${tid ? ` (intuit_tid ${tid})` : ''}`);
  }
  return (await res.json()) as {
    access_token: string;
    refresh_token: string;
    expires_in: number;
    x_refresh_token_expires_in: number;
  };
}

function expiry(seconds: number): string {
  return new Date(Date.now() + seconds * 1000).toISOString();
}

export async function exchangeCode(env: Env, code: string, realmId: string, userId: number): Promise<void> {
  const t = await tokenRequest(env, { grant_type: 'authorization_code', code, redirect_uri: redirectUri(env) });
  await env.DB
    .prepare(
      `INSERT INTO qbo_connection (id, realm_id, access_token, access_expires_at, refresh_token, refresh_expires_at, connected_by)
       VALUES (1, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET realm_id = excluded.realm_id, access_token = excluded.access_token,
         access_expires_at = excluded.access_expires_at, refresh_token = excluded.refresh_token,
         refresh_expires_at = excluded.refresh_expires_at, connected_by = excluded.connected_by,
         connected_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
    )
    .bind(realmId, t.access_token, expiry(t.expires_in), t.refresh_token, expiry(t.x_refresh_token_expires_in), userId)
    .run();
  const info = await qboGet<{ CompanyInfo: { CompanyName: string } }>(env, `/companyinfo/${realmId}`);
  await env.DB.prepare('UPDATE qbo_connection SET company_name = ? WHERE id = 1').bind(info.CompanyInfo.CompanyName).run();
}

export async function getConnection(env: Env): Promise<QboConnection | null> {
  return env.DB.prepare('SELECT * FROM qbo_connection WHERE id = 1').first<QboConnection>();
}

async function accessToken(env: Env): Promise<{ token: string; realm: string }> {
  const conn = await getConnection(env);
  if (!conn) throw new Error('QuickBooks is not connected. Connect it under Admin > Settings.');
  if (Date.parse(conn.access_expires_at) > Date.now() + 120_000) return { token: conn.access_token, realm: conn.realm_id };
  if (Date.parse(conn.refresh_expires_at) < Date.now()) throw new Error('The QuickBooks connection expired. Reconnect it under Admin > Settings.');
  const t = await tokenRequest(env, { grant_type: 'refresh_token', refresh_token: conn.refresh_token });
  await env.DB
    .prepare('UPDATE qbo_connection SET access_token = ?, access_expires_at = ?, refresh_token = ?, refresh_expires_at = ? WHERE id = 1')
    .bind(t.access_token, expiry(t.expires_in), t.refresh_token, expiry(t.x_refresh_token_expires_in))
    .run();
  return { token: t.access_token, realm: conn.realm_id };
}

async function qboFetch<T>(env: Env, path: string, init: RequestInit = {}): Promise<T> {
  const { token, realm } = await accessToken(env);
  const sep = path.includes('?') ? '&' : '?';
  const res = await fetch(`${apiBase(env)}/v3/company/${realm}${path}${sep}minorversion=${MINOR_VERSION}`, {
    ...init,
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/json',
      ...(init.body ? { 'content-type': 'application/json' } : {}),
    },
  });
  const text = await res.text();
  if (!res.ok) {
    let message = text;
    try {
      const err = JSON.parse(text) as { Fault?: { Error?: { Message: string; Detail: string }[] } };
      message = err.Fault?.Error?.map((e) => `${e.Message}: ${e.Detail}`).join('; ') ?? text;
    } catch {
      // keep raw text
    }
    const tid = res.headers.get('intuit_tid');
    console.error('[qbo]', res.status, path, 'intuit_tid', tid);
    throw new Error(`QuickBooks error (${res.status}): ${message}${tid ? ` (intuit_tid ${tid})` : ''}`);
  }
  return JSON.parse(text) as T;
}

export function qboGet<T>(env: Env, path: string): Promise<T> {
  return qboFetch<T>(env, path);
}

export async function qboQuery<T>(env: Env, entity: string, where = ''): Promise<T[]> {
  const out: T[] = [];
  for (let start = 1; ; start += 1000) {
    const q = `select * from ${entity}${where ? ' where ' + where : ''} startposition ${start} maxresults 1000`;
    const res = await qboFetch<{ QueryResponse: Record<string, T[] | undefined> }>(env, `/query?query=${encodeURIComponent(q)}`);
    const page = res.QueryResponse[entity] ?? [];
    out.push(...page);
    if (page.length < 1000) return out;
  }
}

/**
 * Sevenya's QuickBooks has "custom transaction numbers" on, so invoices created through the
 * API get no number unless we send one. Continue from the highest plain-number invoice among
 * the most recent ones (MinuteDock's run ended at 16060).
 */
export async function nextInvoiceNumber(env: Env): Promise<number> {
  const q = 'select DocNumber from Invoice orderby MetaData.CreateTime desc maxresults 200';
  const res = await qboFetch<{ QueryResponse: { Invoice?: { DocNumber?: string }[] } }>(env, `/query?query=${encodeURIComponent(q)}`);
  let max = 0;
  for (const inv of res.QueryResponse.Invoice ?? []) {
    if (inv.DocNumber && /^\d{1,9}$/.test(inv.DocNumber)) max = Math.max(max, Number(inv.DocNumber));
  }
  return max + 1;
}

export interface QboInvoiceLine {
  DetailType: 'SalesItemLineDetail' | 'DescriptionOnly';
  Description?: string;
  Amount?: number;
  SalesItemLineDetail?: {
    ItemRef: { value: string };
    Qty?: number;
    UnitPrice?: number;
    ServiceDate?: string;
  };
  DescriptionLineDetail?: { ServiceDate?: string };
}

export async function createInvoice(
  env: Env,
  customerId: string,
  txnDate: string,
  lines: QboInvoiceLine[],
  memo: string,
  customerMemo = '',
  docNumber?: string,
): Promise<{ Id: string; DocNumber?: string; TotalAmt: number }> {
  const res = await qboFetch<{ Invoice: { Id: string; DocNumber?: string; TotalAmt: number } }>(env, '/invoice', {
    method: 'POST',
    body: JSON.stringify({
      CustomerRef: { value: customerId },
      ...(docNumber ? { DocNumber: docNumber } : {}),
      TxnDate: txnDate,
      Line: lines,
      PrivateNote: memo,
      ...(customerMemo ? { CustomerMemo: { value: customerMemo.slice(0, 1000) } } : {}),
      // Leave the invoice unsent so Marc reviews and releases it in QuickBooks.
      EmailStatus: 'NotSet',
    }),
  });
  return res.Invoice;
}

/** Find a customer by exact display name, creating it if missing. Used only for the test invoice. */
/**
 * Link clients that have no QuickBooks customer yet to the customer with the same display name
 * (case-insensitive). MinuteDock's client names match QuickBooks', so this covers the import.
 * Returns how many clients were linked. Ambiguous or missing names are left for an admin.
 */
export async function linkCustomersByName(env: Env): Promise<number> {
  const db = env.DB;
  const { results: unlinked } = await db.prepare('SELECT id, name FROM clients WHERE qbo_customer_id IS NULL').all<{ id: number; name: string }>();
  if (!unlinked.length) return 0;
  const customers = await qboQuery<{ Id: string; DisplayName: string }>(env, 'Customer');
  const byName = new Map<string, { Id: string; DisplayName: string }[]>();
  for (const cu of customers) {
    const k = cu.DisplayName.trim().toLowerCase();
    byName.set(k, [...(byName.get(k) ?? []), cu]);
  }
  const stmts = unlinked
    .map((cl) => ({ cl, hits: byName.get(cl.name.trim().toLowerCase()) ?? [] }))
    .filter((x) => x.hits.length === 1)
    .map(({ cl, hits }) => db.prepare('UPDATE clients SET qbo_customer_id = ?, qbo_customer_name = ? WHERE id = ? AND qbo_customer_id IS NULL').bind(hits[0].Id, hits[0].DisplayName, cl.id));
  if (stmts.length) await db.batch(stmts);
  return stmts.length;
}

export async function ensureCustomer(env: Env, displayName: string): Promise<string> {
  const found = await qboQuery<{ Id: string }>(env, 'Customer', `DisplayName = '${displayName.replace(/'/g, "\\'")}'`);
  if (found[0]) return found[0].Id;
  const res = await qboFetch<{ Customer: { Id: string } }>(env, '/customer', {
    method: 'POST',
    body: JSON.stringify({ DisplayName: displayName, Notes: 'Created by Timekeeper for a test invoice. Safe to make inactive.' }),
  });
  return res.Customer.Id;
}

/**
 * Attach a file (e.g. an expense receipt from R2) to a QuickBooks transaction. Uses the
 * multipart /upload endpoint, which creates an Attachable linked to the entity.
 */
export async function attachFile(
  env: Env,
  entity: { type: 'Invoice' | 'Bill' | 'Purchase'; id: string },
  fileName: string,
  contentType: string,
  bytes: ArrayBuffer,
  includeOnSend = true,
): Promise<string> {
  const { token, realm } = await accessToken(env);
  const form = new FormData();
  form.append('file_metadata_0', new Blob([JSON.stringify({
    AttachableRef: [{ EntityRef: { type: entity.type, value: entity.id }, IncludeOnSend: includeOnSend }],
    FileName: fileName,
    ContentType: contentType,
  })], { type: 'application/json' }), 'metadata.json');
  form.append('file_content_0', new Blob([bytes], { type: contentType }), fileName);
  const res = await fetch(`${apiBase(env)}/v3/company/${realm}/upload?minorversion=${MINOR_VERSION}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
    body: form,
  });
  const text = await res.text();
  if (!res.ok) {
    const tid = res.headers.get('intuit_tid');
    console.error('[qbo] upload', res.status, 'intuit_tid', tid);
    throw new Error(`QuickBooks attachment error (${res.status}): ${text.slice(0, 300)}${tid ? ` (intuit_tid ${tid})` : ''}`);
  }
  const out = JSON.parse(text) as { AttachableResponse?: { Attachable?: { Id: string }; Fault?: { Error?: { Message: string }[] } }[] };
  const first = out.AttachableResponse?.[0];
  if (first?.Fault) throw new Error(`QuickBooks attachment error: ${first.Fault.Error?.map((e) => e.Message).join('; ')}`);
  return first?.Attachable?.Id ?? '';
}
