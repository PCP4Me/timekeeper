/** Typed access to the settings table, with defaults for anything not yet saved. */

export interface Settings {
  timezone: string;
  entry_window_days: number;
  late_after_days: number;
  reminder_time: string;          // HH:MM, company time zone
  reminders_enabled: boolean;
  long_timer_hours: number;
  alert_thresholds: number[];     // percent of ceiling or budget
  alert_recipients: string[];     // emails for margin, pace and budget alerts
  pace_alerts_enabled: boolean;
  auto_close_months: boolean;
  mileage_rate_cents: number;     // per mile
  owner_time_counts_as_cost: boolean;
  qbo_default_item_id: string | null;
  qbo_default_item_name: string | null;
  qbo_expense_item_id: string | null;
  qbo_expense_item_name: string | null;
}

export const DEFAULT_SETTINGS: Settings = {
  timezone: 'America/New_York',
  entry_window_days: 7,
  late_after_days: 3,
  reminder_time: '16:30',
  reminders_enabled: true,
  long_timer_hours: 10,
  alert_thresholds: [75, 90, 100],
  alert_recipients: [],
  pace_alerts_enabled: true,
  auto_close_months: true,
  mileage_rate_cents: 72.5, // IRS 2026 business rate
  owner_time_counts_as_cost: true,
  qbo_default_item_id: null,
  qbo_default_item_name: null,
  qbo_expense_item_id: null,
  qbo_expense_item_name: null,
};

export async function getSettings(db: D1Database): Promise<Settings> {
  const { results } = await db.prepare('SELECT key, value FROM settings').all<{ key: string; value: string }>();
  const merged: Record<string, unknown> = { ...DEFAULT_SETTINGS };
  for (const row of results) {
    if (row.key in DEFAULT_SETTINGS) {
      try {
        merged[row.key] = JSON.parse(row.value);
      } catch {
        // A malformed value falls back to the default rather than breaking every request.
      }
    }
  }
  return merged as unknown as Settings;
}

/** Validate a partial update and return the cleaned values. Throws Error with a message on bad input. */
export function validateSettings(input: Record<string, unknown>): Partial<Settings> {
  const out: Partial<Settings> = {};
  for (const [key, raw] of Object.entries(input)) {
    if (!(key in DEFAULT_SETTINGS)) continue;
    switch (key) {
      case 'timezone': {
        const tz = String(raw);
        try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); } catch { throw new Error('Unknown time zone'); }
        out.timezone = tz;
        break;
      }
      case 'entry_window_days':
      case 'late_after_days':
      case 'long_timer_hours': {
        const n = Number(raw);
        if (!Number.isInteger(n) || n < 0 || n > 366) throw new Error(`${key} must be a whole number of days or hours`);
        (out as Record<string, unknown>)[key] = n;
        break;
      }
      case 'mileage_rate_cents': {
        const n = Number(raw);
        if (!Number.isFinite(n) || n < 0 || n > 500) throw new Error('Mileage rate must be in cents per mile');
        out.mileage_rate_cents = n;
        break;
      }
      case 'reminder_time': {
        const s = String(raw);
        if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(s)) throw new Error('Reminder time must be HH:MM');
        out.reminder_time = s;
        break;
      }
      case 'reminders_enabled':
      case 'pace_alerts_enabled':
      case 'auto_close_months':
      case 'owner_time_counts_as_cost':
        (out as Record<string, unknown>)[key] = raw === true || raw === 'true' || raw === 1;
        break;
      case 'alert_thresholds': {
        const arr = (Array.isArray(raw) ? raw : String(raw).split(',')).map((v) => Number(String(v).trim()));
        if (arr.some((n) => !Number.isFinite(n) || n <= 0 || n > 200)) throw new Error('Thresholds must be percents between 1 and 200');
        out.alert_thresholds = [...new Set(arr)].sort((a, b) => a - b);
        break;
      }
      case 'alert_recipients': {
        const arr = (Array.isArray(raw) ? raw : String(raw).split(/[,;\s]+/)).map((v) => String(v).trim().toLowerCase()).filter(Boolean);
        if (arr.some((e) => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e))) throw new Error('Every alert recipient must be an email address');
        out.alert_recipients = [...new Set(arr)];
        break;
      }
      default:
        (out as Record<string, unknown>)[key] = raw === '' || raw === undefined ? null : String(raw);
    }
  }
  return out;
}

export async function saveSettings(db: D1Database, values: Partial<Settings>): Promise<void> {
  const stmts = Object.entries(values).map(([k, v]) =>
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(k, JSON.stringify(v)),
  );
  if (stmts.length) await db.batch(stmts);
}
