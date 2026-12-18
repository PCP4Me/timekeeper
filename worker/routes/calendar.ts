/**
 * Calendar to timesheet: the signed-in person's Outlook meetings for one day, read through
 * Microsoft Graph with the app-only Calendars.ReadBasic permission. Each meeting comes back
 * with the entry already logged from it (if any) and a remembered client/task suggestion.
 */
import { Hono } from 'hono';
import type { AppEnv, Env } from '../types';
import { getSettings } from '../lib/settings';
import { GraphSetupError, graphConfigured, graphToken } from '../lib/graph';
import { DATE_RE, fail } from '../lib/http';
import { addDays, localToday, zonedParts } from '../lib/time';
import { clientsForDomains, externalDomains, ownDomains, seedBillingDomains } from '../lib/domains';

export const calendarRoutes = new Hono<AppEnv>();

export interface GraphEvent {
  id: string;
  subject: string | null;
  start: { dateTime: string; timeZone: string };
  end: { dateTime: string; timeZone: string };
  isAllDay: boolean;
  isCancelled: boolean;
  showAs: string;
  type: string; // singleInstance, occurrence, exception, seriesMaster
  seriesMasterId: string | null;
  organizer?: { emailAddress?: { name?: string; address?: string } };
  attendees?: { emailAddress?: { name?: string; address?: string } }[];
}

export interface CalendarEvent {
  id: string;
  series_id: string | null;
  subject: string;
  organizer: string | null;
  date: string;
  start_time: string;
  end_time: string;
  minutes: number;
  show_as: string;
  logged: { entry_id: number; minutes: number } | null;
  suggestion: {
    engagement_id: number; work_type_id: number; task_id: number; client_id: number;
    client_name: string; engagement_name: string; work_type_name: string; task_name: string;
    matched_by: 'series' | 'subject';
  } | null;
  /** Outside email domains in the meeting (organizer and attendees). */
  domains: string[];
  /** When nothing is remembered: the client those domains point to, e.g. queens.org. */
  client_hint: { client_id: number; client_name: string; engagement_id: number | null; domain: string } | null;
}

/** Normalized meeting title used to remember one-off meetings that repeat by name. */
export function subjectKey(subject: string | null | undefined): string | null {
  const s = (subject ?? '').toLowerCase().replace(/^\s*((re|fw|fwd):\s*)+/i, '').replace(/\s+/g, ' ').trim().slice(0, 200);
  return s ? `subject:${s}` : null;
}
export const seriesKey = (seriesId: string | null | undefined) => (seriesId ? `series:${seriesId.slice(0, 500)}` : null);

const graphBase = (env: Env) => env.GRAPH_API_BASE || 'https://graph.microsoft.com/v1.0';

/** Graph returns UTC wall time without an offset when no Prefer: outlook.timezone is sent. */
function parseGraphUtc(value: string): Date {
  return new Date(value.replace(/(\.\d{3})\d*$/, '$1').replace(/Z?$/, 'Z'));
}

/** Calendar events starting on local dates from..to (inclusive), all-day and cancelled ones left out. */
export async function fetchEvents(env: Env, mailbox: string, from: string, to: string, timeZone: string): Promise<GraphEvent[]> {
  const token = await graphToken(env);
  // Ask for a generous UTC window, then keep the events that start in range locally.
  const params = new URLSearchParams({
    startDateTime: `${addDays(from, -1)}T12:00:00Z`,
    endDateTime: `${addDays(to, 1)}T12:00:00Z`,
    $select: 'id,subject,start,end,isAllDay,isCancelled,showAs,type,seriesMasterId,organizer,attendees',
    $orderby: 'start/dateTime',
    $top: '100',
  });
  let url: string | null = `${graphBase(env)}/users/${encodeURIComponent(mailbox)}/calendarView?${params}`;
  const events: GraphEvent[] = [];
  for (let page = 0; url && page < 10; page++) {
    const res: Response = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
    if (!res.ok) {
      const text = await res.text();
      if (res.status === 403 || res.status === 401) {
        throw new CalendarError('Timekeeper is not allowed to read calendars yet. An admin needs to grant the Calendars.ReadBasic permission in Microsoft Entra.');
      }
      if (res.status === 404) throw new CalendarError(`No Outlook mailbox was found for ${mailbox}.`);
      throw new CalendarError(`Outlook calendar could not be read (${res.status}). ${text.slice(0, 200)}`);
    }
    const body = (await res.json()) as { value: GraphEvent[]; '@odata.nextLink'?: string };
    events.push(...body.value);
    url = body['@odata.nextLink'] ?? null;
  }
  return events.filter((e) => {
    if (e.isAllDay || e.isCancelled) return false;
    const d = zonedParts(parseGraphUtc(e.start.dateTime), timeZone).date;
    return d >= from && d <= to;
  });
}

/**
 * A real meeting: shown as busy (not free) and with someone other than the mailbox owner on it,
 * so focus blocks, flights and personal reminders don't count.
 */
export function isMeeting(e: GraphEvent, mailbox: string): boolean {
  if (e.showAs === 'free') return false;
  const me = mailbox.toLowerCase();
  const others = [e.organizer?.emailAddress?.address, ...(e.attendees ?? []).map((a) => a.emailAddress?.address)]
    .filter((a): a is string => !!a && a.toLowerCase() !== me);
  return others.length > 0;
}

export function eventMinutes(e: GraphEvent): number {
  return Math.max(0, Math.round((parseGraphUtc(e.end.dateTime).getTime() - parseGraphUtc(e.start.dateTime).getTime()) / 60_000));
}

const fetchDay = (env: Env, mailbox: string, date: string, timeZone: string) => fetchEvents(env, mailbox, date, date, timeZone);

class CalendarError extends Error {}

calendarRoutes.get('/calendar', async (c) => {
  const user = c.get('user');
  const settings = await getSettings(c.env.DB);
  const date = c.req.query('date') ?? localToday(settings.timezone);
  if (!DATE_RE.test(date)) fail(422, 'Date must be YYYY-MM-DD');
  if (!graphConfigured(c.env)) return c.json({ configured: false, date, events: [] });

  let raw: GraphEvent[];
  try {
    raw = await fetchDay(c.env, user.email, date, settings.timezone);
  } catch (err) {
    const known = err instanceof CalendarError || err instanceof GraphSetupError;
    const message = known ? (err as Error).message : 'Outlook calendar could not be read right now.';
    if (!known) console.error('[calendar]', err);
    return c.json({ configured: true, date, events: [], error: message });
  }

  // What has already been logged from these meetings, and what each one is remembered as.
  const ids = raw.map((e) => e.id);
  const logged = new Map<string, { entry_id: number; minutes: number }>();
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    const { results } = await c.env.DB
      .prepare(`SELECT id, minutes, calendar_event_id FROM time_entries WHERE user_id = ? AND calendar_event_id IN (${chunk.map(() => '?').join(',')})`)
      .bind(user.id, ...chunk)
      .all<{ id: number; minutes: number; calendar_event_id: string }>();
    for (const r of results) logged.set(r.calendar_event_id, { entry_id: r.id, minutes: r.minutes });
  }
  const keys = [...new Set(raw.flatMap((e) => [seriesKey(e.seriesMasterId), subjectKey(e.subject)]).filter((k): k is string => !!k))];
  const mappings = new Map<string, NonNullable<CalendarEvent['suggestion']>>();
  for (let i = 0; i < keys.length; i += 50) {
    const chunk = keys.slice(i, i + 50);
    const { results } = await c.env.DB
      .prepare(
        `SELECT m.match_key, m.engagement_id, m.work_type_id, m.task_id, c.id AS client_id, c.name AS client_name,
                e.name AS engagement_name, w.name AS work_type_name, t.name AS task_name
           FROM calendar_mappings m
           JOIN engagements e ON e.id = m.engagement_id AND e.active = 1
           JOIN clients c ON c.id = e.client_id AND c.active = 1
           JOIN work_types w ON w.id = m.work_type_id AND w.active = 1
           JOIN tasks t ON t.id = m.task_id AND t.active = 1 AND t.work_type_id = w.id
          WHERE m.user_id = ? AND m.match_key IN (${chunk.map(() => '?').join(',')})`,
      )
      .bind(user.id, ...chunk)
      .all<Record<string, unknown>>();
    for (const r of results) {
      const key = r.match_key as string;
      mappings.set(key, {
        engagement_id: r.engagement_id as number, work_type_id: r.work_type_id as number, task_id: r.task_id as number,
        client_id: r.client_id as number, client_name: r.client_name as string, engagement_name: r.engagement_name as string,
        work_type_name: r.work_type_name as string, task_name: r.task_name as string,
        matched_by: key.startsWith('series:') ? 'series' : 'subject',
      });
    }
  }

  // Outside domains in each meeting, and the client each domain points to.
  if (!(await c.env.DB.prepare('SELECT 1 FROM client_domains LIMIT 1').first())) await seedBillingDomains(c.env);
  const own = await ownDomains(c.env);
  const domainsOf = new Map(raw.map((e) => [e.id, externalDomains([e.organizer?.emailAddress?.address, ...(e.attendees ?? []).map((a) => a.emailAddress?.address)], own)]));
  const hints = await clientsForDomains(c.env.DB, [...new Set([...domainsOf.values()].flat())].slice(0, 90));
  const onlyEngagement = new Map(
    (await c.env.DB
      .prepare('SELECT client_id, MIN(id) AS id FROM engagements WHERE active = 1 GROUP BY client_id HAVING COUNT(*) = 1')
      .all<{ client_id: number; id: number }>()).results.map((r) => [r.client_id, r.id]),
  );
  const hintFor = (domains: string[]): CalendarEvent['client_hint'] => {
    // The organizer's domain comes first, so it wins over a guest's.
    for (const d of domains) {
      const h = hints.get(d);
      if (h) return { ...h, engagement_id: onlyEngagement.get(h.client_id) ?? null, domain: d };
    }
    return null;
  };

  const events: CalendarEvent[] = raw.map((e) => {
    const start = zonedParts(parseGraphUtc(e.start.dateTime), settings.timezone);
    const endAt = parseGraphUtc(e.end.dateTime);
    const end = zonedParts(endAt, settings.timezone);
    const endTime = end.date === date ? end.time : '23:59';
    const [sh, sm] = start.time.split(':').map(Number);
    const [eh, em] = endTime.split(':').map(Number);
    const sk = seriesKey(e.seriesMasterId);
    const tk = subjectKey(e.subject);
    return {
      id: e.id,
      series_id: e.seriesMasterId,
      subject: e.subject?.trim() || '(No title)',
      organizer: e.organizer?.emailAddress?.name ?? null,
      date,
      start_time: start.time,
      end_time: endTime,
      minutes: Math.max(0, eh * 60 + em - (sh * 60 + sm)),
      show_as: e.showAs,
      logged: logged.get(e.id) ?? null,
      suggestion: (sk && mappings.get(sk)) || (tk && mappings.get(tk)) || null,
      domains: domainsOf.get(e.id) ?? [],
      client_hint: hintFor(domainsOf.get(e.id) ?? []),
    };
  });
  return c.json({ configured: true, date, events });
});
