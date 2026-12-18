/** Shared types for the Worker. */

export interface Env {
  DB: D1Database;
  FILES: R2Bucket;
  ASSETS: Fetcher;
  ENVIRONMENT: string;
  ACCESS_TEAM_DOMAIN: string;
  ACCESS_AUD: string;
  BOOTSTRAP_ADMIN_EMAILS: string;
  APP_URL: string;
  MAIL_FROM: string;
  QBO_ENVIRONMENT: string;
  DEV_USER_EMAIL?: string;
  GRAPH_TENANT_ID?: string;
  GRAPH_CLIENT_ID?: string;
  GRAPH_CLIENT_SECRET?: string;
  /** Development only: point Graph calls at a local stand-in. */
  GRAPH_API_BASE?: string;
  GRAPH_LOGIN_BASE?: string;
  /** Development only: point MinuteDock calls at a local stand-in. */
  MINUTEDOCK_API_BASE?: string;
  QBO_CLIENT_ID?: string;
  QBO_CLIENT_SECRET?: string;
}

export interface AppUser {
  id: number;
  email: string;
  name: string;
  role: 'admin' | 'contractor';
  active: number;
  reminders_enabled: number;
}

export type AppEnv = {
  Bindings: Env;
  Variables: { user: AppUser; viewer?: AppUser };
};
