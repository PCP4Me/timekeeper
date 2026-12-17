/**
 * Microsoft Graph app-only access (client credentials). One Entra app registration serves
 * both email (Mail.Send) and the calendar panel (Calendars.ReadBasic), each an Application
 * permission with admin consent.
 */
import type { Env } from '../types';

/** Microsoft refused to sign Timekeeper in. The message says which setting to fix. */
export class GraphSetupError extends Error {}

/** Turns Microsoft's AADSTS error codes into the setting that's wrong. */
export function explainTokenError(body: string): string {
  const code = /AADSTS(\d+)/.exec(body)?.[1];
  switch (code) {
    case '7000215':
      return 'Microsoft rejected GRAPH_CLIENT_SECRET. Paste the secret\'s Value (not its Secret ID) from Entra > App registrations > Timekeeper > Certificates & secrets.';
    case '7000222':
      return 'The GRAPH_CLIENT_SECRET has expired. Create a new client secret in Entra and paste its Value.';
    case '700016':
      return 'Microsoft has no app with that GRAPH_CLIENT_ID in this tenant. Use the Application (client) ID from the app\'s Overview page, and check GRAPH_TENANT_ID.';
    case '90002':
    case '900023':
      return 'GRAPH_TENANT_ID is not a valid tenant. Use the Directory (tenant) ID from the app\'s Overview page in Entra.';
    case '50126':
    case '7000218':
      return 'Microsoft did not accept the client secret. Paste the secret\'s Value into GRAPH_CLIENT_SECRET.';
    default:
      return `Microsoft refused Timekeeper's sign-in${code ? ` (AADSTS${code})` : ''}. Check GRAPH_TENANT_ID, GRAPH_CLIENT_ID and GRAPH_CLIENT_SECRET.`;
  }
}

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
  if (!res.ok) {
    const text = await res.text();
    console.error('[graph] token request failed', res.status, text.slice(0, 500));
    throw new GraphSetupError(explainTokenError(text));
  }
  const body = (await res.json()) as { access_token: string; expires_in: number };
  cachedToken = { token: body.access_token, expires: Date.now() + body.expires_in * 1000, key };
  return body.access_token;
}
