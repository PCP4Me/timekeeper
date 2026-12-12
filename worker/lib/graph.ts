/**
 * Microsoft Graph app-only access (client credentials). One Entra app registration serves
 * both email (Mail.Send) and the calendar panel (Calendars.ReadBasic), each an Application
 * permission with admin consent.
 */
import type { Env } from '../types';

let cachedToken: { token: string; expires: number; key: string } | null = null;

export function graphConfigured(env: Env): boolean {
  return !!(env.GRAPH_TENANT_ID && env.GRAPH_CLIENT_ID && env.GRAPH_CLIENT_SECRET);
}

export async function graphToken(env: Env): Promise<string> {
  const key = `${env.GRAPH_TENANT_ID}:${env.GRAPH_CLIENT_ID}`;
  if (cachedToken && cachedToken.key === key && cachedToken.expires > Date.now() + 60_000) return cachedToken.token;
  const res = await fetch(`${env.GRAPH_LOGIN_BASE || 'https://login.microsoftonline.com'}/${env.GRAPH_TENANT_ID}/oauth2/v2.0/token`, {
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
  cachedToken = { token: body.access_token, expires: Date.now() + body.expires_in * 1000, key };
  return body.access_token;
}
